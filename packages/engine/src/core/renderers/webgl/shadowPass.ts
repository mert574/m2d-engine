import {
  createProgram, createRenderTarget, created, deleteRenderTarget, resizeRenderTarget, bufferStorage, deleteBuffer,
  type RenderTarget
} from './device.ts';
import { ATTRIBUTES, VERTEX_FLOATS, VERTEX_SHADER, BLUR_FRAGMENT_SHADER } from './shaders.ts';
import type { ShadowStyle } from '../baseRenderer.ts';
import type { WebGLSources } from './sources.ts';

/** Bounds in whatever space the caller is working in. */
export interface Region {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/**
 * Silhouette shadows for the GPU backend.
 *
 * The contract defines a shadow as the primitive's whole silhouette, offset,
 * blurred (Gaussian, sigma = blur / 2) and tinted, drawn once beneath it.
 * This pass owns two canvas-sized render targets and the blur program:
 *
 *   1. the renderer draws the primitive into target A (silhouette)
 *   2. A → B horizontal blur, B → A vertical blur, over the bounding region
 *   3. the renderer composites A onto the frame in shadow-tint mode
 */
export class ShadowPass {
  gl: WebGL2RenderingContext;
  sources: WebGLSources;
  a: RenderTarget;
  b: RenderTarget;
  /**
   * Coordinate space of the pass this shadow belongs to: world units for the
   * world pass, UI units for the screen pass. Geometry and UVs use these.
   */
  width: number;
  height: number;
  /**
   * Pixel size of the targets. Separate from the coordinate space, so a
   * shadow rasterizes at the render resolution of the pass that casts it.
   */
  pixelWidth: number;
  pixelHeight: number;
  program: WebGLProgram;
  uniforms: Record<string, WebGLUniformLocation | null>;
  vao: WebGLVertexArrayObject;
  buffer: WebGLBuffer;
  quad: Float32Array;

  constructor(
    gl: WebGL2RenderingContext, sources: WebGLSources, width: number, height: number,
    pixelWidth = width, pixelHeight = height
  ) {
    this.gl = gl;
    this.sources = sources;
    this.a = createRenderTarget(gl, pixelWidth, pixelHeight, 'drop shadow');
    this.b = createRenderTarget(gl, pixelWidth, pixelHeight, 'drop shadow between');
    this.width = width;
    this.height = height;
    this.pixelWidth = pixelWidth;
    this.pixelHeight = pixelHeight;

    const { program, uniforms } = createProgram(gl, VERTEX_SHADER, BLUR_FRAGMENT_SHADER, ATTRIBUTES);
    this.program = program;
    this.uniforms = uniforms;

    // One quad for the blur passes.
    this.vao = created(gl.createVertexArray(), 'vertex array', gl);
    this.buffer = created(gl.createBuffer(), 'buffer', gl);
    this.quad = new Float32Array(4 * VERTEX_FLOATS);
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    bufferStorage(gl, gl.ARRAY_BUFFER, this.buffer, gl.DYNAMIC_DRAW, { kind: 'geometry', label: 'drop shadow quad' }, this.quad.byteLength);
    const stride = VERTEX_FLOATS * 4;
    gl.enableVertexAttribArray(ATTRIBUTES.a_position);
    gl.vertexAttribPointer(ATTRIBUTES.a_position, 2, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(ATTRIBUTES.a_uv);
    gl.vertexAttribPointer(ATTRIBUTES.a_uv, 2, gl.FLOAT, false, stride, 8);
    gl.bindVertexArray(null);
  }

  destroy(): void {
    const gl = this.gl;
    deleteRenderTarget(gl, this.a);
    deleteRenderTarget(gl, this.b);
    gl.deleteVertexArray(this.vao);
    deleteBuffer(gl, this.buffer);
    gl.deleteProgram(this.program);
  }

  /**
   * @param width - Coordinate-space width (world or UI units).
   * @param height - Coordinate-space height.
   * @param pixelWidth - Target width in pixels.
   * @param pixelHeight - Target height in pixels.
   */
  resize(width: number, height: number, pixelWidth = width, pixelHeight = height): void {
    resizeRenderTarget(this.gl, this.a, pixelWidth, pixelHeight);
    resizeRenderTarget(this.gl, this.b, pixelWidth, pixelHeight);
    this.width = width;
    this.height = height;
    this.pixelWidth = pixelWidth;
    this.pixelHeight = pixelHeight;
  }

  /** Coordinate units -> target pixels. */
  get #pixelScaleX(): number { return this.pixelWidth / this.width; }
  get #pixelScaleY(): number { return this.pixelHeight / this.height; }

  /** Convert coordinate-space bounds to the integer pixel rect for scissoring. */
  #pixelRect(r: Region): Region {
    const sx = this.#pixelScaleX;
    const sy = this.#pixelScaleY;
    return {
      minX: Math.max(0, Math.floor(r.minX * sx)),
      minY: Math.max(0, Math.floor(r.minY * sy)),
      maxX: Math.min(this.pixelWidth, Math.ceil(r.maxX * sx)),
      maxY: Math.min(this.pixelHeight, Math.ceil(r.maxY * sy))
    };
  }

  /** Blur radius in pixels for a shadow descriptor. */
  static radius(shadow: ShadowStyle): number {
    const sigma = (shadow.blur || 0) / 2;
    return sigma > 0 ? Math.min(128, Math.ceil(sigma * 3)) : 0;
  }

  /** Bind target A cleared to transparent, ready for the silhouette. */
  beginSilhouette(): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.a.framebuffer);
    gl.viewport(0, 0, this.pixelWidth, this.pixelHeight);
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.STENCIL_TEST);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /**
   * Blur the silhouette in A over `region` (pixel-space bounds already
   * expanded by the blur radius). Leaves the result in A.
   * @returns GPU draw calls issued.
   */
  blur(region: Region, shadow: ShadowStyle): number {
    const gl = this.gl;
    const radius = ShadowPass.radius(shadow);
    if (radius === 0) return 0;
    const sigma = (shadow.blur || 0) / 2;

    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    gl.uniform2f(this.uniforms.u_resolution!, this.width, this.height);
    gl.uniform1f(this.uniforms.u_flipY!, 1);
    gl.uniform1i(this.uniforms.u_texture!, 0);
    // The shader steps in texels, so a blur specified in coordinate units has
    // to be converted or it would shrink as the render resolution rises.
    const texelScale = this.#pixelScaleX;
    gl.uniform1f(this.uniforms.u_sigma!, sigma * texelScale);
    gl.uniform1i(this.uniforms.u_radius!, Math.min(128, Math.ceil(radius * texelScale)));
    gl.disable(gl.BLEND);
    gl.activeTexture(gl.TEXTURE0);

    // Rows the vertical pass will read must be clean in B.
    const tall = expand(region, 0, radius, this.width, this.height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.b.framebuffer);
    gl.enable(gl.SCISSOR_TEST);
    scissor(gl, this.#pixelRect(tall));
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    scissor(gl, this.#pixelRect(region));
    gl.bindTexture(gl.TEXTURE_2D, this.a.texture);
    // One step is one texel of the target, not one coordinate unit.
    gl.uniform2f(this.uniforms.u_direction!, 1 / this.pixelWidth, 0);
    this.#drawQuad(region);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.a.framebuffer);
    gl.bindTexture(gl.TEXTURE_2D, this.b.texture);
    gl.uniform2f(this.uniforms.u_direction!, 0, 1 / this.pixelHeight);
    this.#drawQuad(region);

    gl.disable(gl.SCISSOR_TEST);
    gl.enable(gl.BLEND);
    gl.bindVertexArray(null);
    return 2;
  }

  /** The blurred silhouette texture (target A). */
  get texture(): WebGLTexture {
    return this.a.texture;
  }

  #drawQuad(r: Region): void {
    const gl = this.gl;
    const q = this.quad;
    // Four corners, as pairs: the loop reads its own eight numbers.
    const corners = [r.minX, r.minY, r.maxX, r.minY, r.maxX, r.maxY, r.minX, r.maxY];
    for (let i = 0; i < 4; i++) {
      const o = i * VERTEX_FLOATS;
      const cx = corners[2 * i]!;
      const cy = corners[2 * i + 1]!;
      q[o] = cx;
      q[o + 1] = cy;
      q[o + 2] = cx / this.width;
      q[o + 3] = cy / this.height;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, q);
    this.sources.uploaded(q.byteLength);
    gl.drawArrays(gl.TRIANGLE_FAN, 0, 4);
  }
}

/** Expand pixel bounds, clamped to the surface. */
export function expand(r: Region, dx: number, dy: number, width: number, height: number): Region {
  return {
    minX: Math.max(0, Math.floor(r.minX - dx)),
    minY: Math.max(0, Math.floor(r.minY - dy)),
    maxX: Math.min(width, Math.ceil(r.maxX + dx)),
    maxY: Math.min(height, Math.ceil(r.maxY + dy))
  };
}

function scissor(gl: WebGL2RenderingContext, r: Region): void {
  // Offscreen targets are rendered un-flipped: pixel y maps straight to GL y.
  gl.scissor(r.minX, r.minY, Math.max(0, r.maxX - r.minX), Math.max(0, r.maxY - r.minY));
}
