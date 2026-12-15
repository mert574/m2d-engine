/**
 * The renderer's single program. Vertices arrive in pixel space (already
 * transformed on the CPU); the paint mode is a per-batch uniform.
 */

export const ATTRIBUTES = {
  a_position: 0,
  a_uv: 1,
  a_color: 2,
  a_uvBounds: 3
};

/** Floats per vertex: position(2) uv(2) color(4) uvBounds(4). */
export const VERTEX_FLOATS = 12;

export const MODE_SOLID = 0;
export const MODE_TEXTURE = 1;
export const MODE_GRADIENT = 2;
export const MODE_SHADOW = 3;

export const VERTEX_SHADER = `#version 300 es
precision highp float;
layout(location = 0) in vec2 a_position;
layout(location = 1) in vec2 a_uv;
layout(location = 2) in vec4 a_color;
layout(location = 3) in vec4 a_uvBounds;

uniform vec2 u_resolution;
uniform float u_flipY;

out vec2 v_uv;
out vec4 v_color;
out vec4 v_uvBounds;

void main() {
  v_uv = a_uv;
  v_color = a_color;
  v_uvBounds = a_uvBounds;
  vec2 clip = a_position / u_resolution * 2.0 - 1.0;
  gl_Position = vec4(clip.x, clip.y * u_flipY, 0.0, 1.0);
}
`;

export const FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 v_uv;
in vec4 v_color;
in vec4 v_uvBounds;

uniform int u_mode;            // 0 solid, 1 texture, 2 gradient, 3 shadow tint
uniform sampler2D u_texture;
uniform int u_gradientType;    // 0 linear, 1 radial (concentric)
uniform vec4 u_gradient;       // linear: x0 y0 x1 y1   radial: x y r0 r1
uniform vec4 u_shadowColor;    // premultiplied

out vec4 fragColor;

void main() {
  if (u_mode == 0) {
    fragColor = v_color;
  } else if (u_mode == 1) {
    // Clamp into the sub-rectangle (inset half a texel by the CPU) so linear
    // filtering never bleeds neighbouring atlas tiles in.
    vec2 uv = clamp(v_uv, v_uvBounds.xy, v_uvBounds.zw);
    fragColor = texture(u_texture, uv) * v_color;
  } else if (u_mode == 2) {
    float t;
    if (u_gradientType == 0) {
      vec2 d = u_gradient.zw - u_gradient.xy;
      float len2 = dot(d, d);
      t = len2 > 0.0 ? dot(v_uv - u_gradient.xy, d) / len2 : 0.0;
    } else {
      float dist = distance(v_uv, u_gradient.xy);
      float span = u_gradient.w - u_gradient.z;
      t = span > 0.0 ? (dist - u_gradient.z) / span : 1.0;
    }
    fragColor = texture(u_texture, vec2(clamp(t, 0.0, 1.0), 0.5)) * v_color;
  } else {
    fragColor = u_shadowColor * texture(u_texture, v_uv).a * v_color.a;
  }
}
`;

/** Separable Gaussian blur used by the shadow pass. */
export const BLUR_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 v_uv;
in vec4 v_color;
in vec4 v_uvBounds;

uniform sampler2D u_texture;
uniform vec2 u_direction;   // (1/w, 0) or (0, 1/h)
uniform float u_sigma;
uniform int u_radius;

out vec4 fragColor;

void main() {
  if (u_radius <= 0) {
    fragColor = texture(u_texture, v_uv);
    return;
  }
  float twoSigma2 = 2.0 * u_sigma * u_sigma;
  vec4 sum = texture(u_texture, v_uv);
  float weightSum = 1.0;
  for (int i = 1; i <= 128; i++) {
    if (i > u_radius) break;
    float w = exp(-float(i * i) / twoSigma2);
    vec2 offset = u_direction * float(i);
    sum += (texture(u_texture, v_uv + offset) + texture(u_texture, v_uv - offset)) * w;
    weightSum += 2.0 * w;
  }
  fragColor = sum / weightSum;
}
`;

/**
 * Light map accumulation. The quad's local uv runs -1..1, so the falloff is
 * just the distance from its centre; `v_color.rgb` is the light's colour
 * times its intensity. Drawn additively over an ambient clear.
 */
export const LIGHT_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 v_uv;
in vec4 v_color;

out vec4 fragColor;

void main() {
  float d = length(v_uv);
  float falloff = clamp(1.0 - d, 0.0, 1.0);
  falloff *= falloff;
  // Spot lights carry cos(half-cone) in the colour's alpha; point lights a
  // sentinel of 2.0 (no cosine reaches it). The quad is rotated so local +x
  // is the beam, making the cone test a dot against (1, 0).
  if (v_color.a < 1.5) {
    float along = v_uv.x / max(d, 1e-4);
    float edge = mix(v_color.a, 1.0, 0.55);
    falloff *= smoothstep(v_color.a, edge, along);
  }
  fragColor = vec4(v_color.rgb * falloff, 1.0);
}
`;

/** The mean of the `u_shrink` x `u_shrink` pixels under a texel of a smaller target, each through `sampleAt`. */
const shrinkShader = (uniforms: string, sampleAt: string) => `#version 300 es
precision highp float;

in vec2 v_uv;

uniform int u_shrink;
uniform vec2 u_step;        // one source pixel, in uv
${uniforms}
out vec4 fragColor;

vec3 sampleAt(vec2 uv) {
${sampleAt}
}

void main() {
  vec3 sum = vec3(0.0);
  for (int y = 0; y < u_shrink; y++) {
    for (int x = 0; x < u_shrink; x++) {
      sum += sampleAt(v_uv + (vec2(x, y) + 0.5 - 0.5 * float(u_shrink)) * u_step);
    }
  }
  fragColor = vec4(sum / float(u_shrink * u_shrink), 1.0);
}
`;

export const SHRINK_FRAGMENT_SHADER = shrinkShader(`uniform sampler2D u_scene;
`, '  return texture(u_scene, uv).rgb;');

/** Bright-pass over the lit scene, feeding the bloom blur. The threshold is applied to whole pixels, before the mean. */
export const BRIGHT_FRAGMENT_SHADER = shrinkShader(`uniform sampler2D u_scene;
uniform sampler2D u_light;
uniform float u_threshold;
`, `  vec3 lit = texture(u_scene, uv).rgb * texture(u_light, uv).rgb;
  float luma = max(max(lit.r, lit.g), lit.b);
  // Keep the colour, scale by how far past the threshold it is, so a bright
  // amber lamp blooms amber rather than white.
  float keep = max(0.0, luma - u_threshold) / max(luma, 0.0001);
  return lit * keep;`);

/** Final composite: scene x light, plus bloom, then vignette. */
/**
 * Straight blit of the scene target, for the common case: a world rendered at
 * a resolution of its own but with no lighting and no post effects. Going
 * through COMPOSITE would mean clearing and sampling a white light map and a
 * black bloom map to compute `scene * 1 + 0`, so this exists to keep the
 * no-effects path at one draw call and two texture-free state changes.
 */
export const PRESENT_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 v_uv;

uniform sampler2D u_scene;

out vec4 fragColor;

void main() {
  fragColor = vec4(texture(u_scene, v_uv).rgb, 1.0);
}
`;

export const COMPOSITE_FRAGMENT_SHADER = `#version 300 es
precision highp float;

in vec2 v_uv;

uniform sampler2D u_scene;
uniform sampler2D u_light;
uniform sampler2D u_bloom;
uniform vec2 u_resolution;
uniform float u_time;
uniform float u_bloomStrength;
uniform float u_vignette;
uniform float u_vignetteStart;
// Lens: barrel (positive) or pincushion (negative) distortion, and the
// radial colour fringing a real lens adds at the edges.
uniform float u_distortion;
uniform float u_chromatic;
// Grade: split-toning by luminance, then saturation and contrast.
uniform vec3 u_gradeShadows;
uniform vec3 u_gradeHighlights;
uniform float u_gradeAmount;
uniform float u_saturation;
uniform float u_contrast;
// Surface: film grain, scanlines, and the signal breaking up.
uniform float u_grain;
uniform float u_scanlines;
uniform float u_scanDensity;
uniform float u_glitch;
uniform vec3 u_flashColor;
uniform float u_flashStrength;

out vec4 fragColor;

float hash(vec2 p) {
  return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453);
}

vec3 lit(vec2 uv) {
  return texture(u_scene, uv).rgb * texture(u_light, uv).rgb;
}

void main() {
  vec2 centred = v_uv - 0.5;
  float r2 = dot(centred, centred);

  // Lens distortion bends the sample position; the frame edge is clamped by
  // the texture, which is what a cropped lens does too.
//#if distortion
  vec2 uv = 0.5 + centred * (1.0 + u_distortion * r2);
//#else
  vec2 uv = v_uv;
//#endif

  // Glitch: horizontal bands tear sideways, a few at a time, re-rolled
  // several times a second so it reads as a failing signal, not a pattern.
//#if glitch
  if (u_glitch > 0.0) {
    float band = floor(uv.y * 28.0);
    float roll = floor(u_time * 11.0);
    float pick = hash(vec2(band, roll));
    if (pick > 1.0 - min(u_glitch, 1.0) * 0.6) {
      uv.x += (hash(vec2(roll, band)) - 0.5) * 0.16 * u_glitch;
      uv.y += (hash(vec2(roll + 7.0, band)) - 0.5) * 0.02 * u_glitch;
    }
  }
//#endif

  // Chromatic aberration: red and blue sampled a little further out and in
  // along the radius, growing toward the edges like a real lens.
  vec3 color;
//#if chromatic_aberration
  if (u_chromatic > 0.0) {
    vec2 fringe = centred * u_chromatic * (0.35 + r2 * 2.5);
    color = vec3(lit(uv + fringe).r, lit(uv).g, lit(uv - fringe).b);
  } else {
    color = lit(uv);
  }
//#else
  color = lit(uv);
//#endif
//#if bloom
  color += texture(u_bloom, uv).rgb * u_bloomStrength;
//#endif

//#if grade
  if (u_gradeAmount > 0.0) {
    float luma = dot(color, vec3(0.299, 0.587, 0.114));
    vec3 toned = color * mix(u_gradeShadows, u_gradeHighlights, smoothstep(0.0, 1.0, luma));
    toned = mix(vec3(dot(toned, vec3(0.299, 0.587, 0.114))), toned, u_saturation);
    toned = (toned - 0.5) * u_contrast + 0.5;
    color = mix(color, toned, u_gradeAmount);
  }
//#endif

  // Scanlines ride the output pixels, not the world, so they stay crisp at
  // any render resolution.
//#if scanlines
  if (u_scanlines > 0.0) {
    float line = 0.5 + 0.5 * sin(gl_FragCoord.y * u_scanDensity);
    color *= 1.0 - u_scanlines * line;
  }
//#endif

//#if grain
  if (u_grain > 0.0) {
    float noise = hash(gl_FragCoord.xy + fract(u_time) * 1024.0) - 0.5;
    color += noise * u_grain;
  }
//#endif

//#if vignette
  float r = length(centred) * 1.41421356;
  color *= 1.0 - u_vignette * smoothstep(u_vignetteStart, 1.0, r);
//#endif

//#if flash
  color = mix(color, u_flashColor, u_flashStrength);
//#endif

  fragColor = vec4(color, 1.0);
}
`;
