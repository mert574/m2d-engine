import { describe, expect, it } from 'vitest';
import { featureName, featuresKey, shaderFeatures, withoutFeatures } from '../src/core/renderers/shaderFeatures.ts';
import { COMPOSITE_FRAGMENT_SHADER } from '../src/core/renderers/webgl/shaders.ts';
import { MESH_SHADER, MESH_SKINNED_SHADER } from '../src/core/renderers/webgpu/shaders/mesh.ts';
import { RESOLVE_SHADER } from '../src/core/renderers/webgpu/shaders/post/resolve.ts';
import { COMPOSITE_SHADER } from '../src/core/renderers/webgpu/shaders/post/composite.ts';

/** Shader source with a feature cut out, for the switches inside a shader. */

const SOURCE = ['a', '//#if one', 'b', '  //#if two', '  c', '  //#else', '  d', '  //#endif', '//#else', 'e', '//#endif', 'f'].join('\n');

describe('withoutFeatures', () => {
  it('keeps every feature, without its markers, when none is cut', () => {
    expect(withoutFeatures(SOURCE, [])).toBe(['a', 'b', '  c', 'f'].join('\n'));
  });

  it('takes the else branch of a feature cut, nested ones included', () => {
    expect(withoutFeatures(SOURCE, ['two'])).toBe(['a', 'b', '  d', 'f'].join('\n'));
    expect(withoutFeatures(SOURCE, ['one'])).toBe(['a', 'e', 'f'].join('\n'));
    expect(withoutFeatures(SOURCE, ['one', 'two'])).toBe(['a', 'e', 'f'].join('\n'));
  });

  it('refuses unbalanced markers', () => {
    expect(() => withoutFeatures('//#if one\na', [])).toThrow(/never closed/);
    expect(() => withoutFeatures('//#endif', [])).toThrow(/without \/\/#if/);
    expect(() => withoutFeatures('//#if\n//#endif', [])).toThrow(/without a name/);
  });

  it('names the features a source marks, and keys a set in any order alike', () => {
    expect(shaderFeatures(SOURCE)).toEqual(['one', 'two']);
    expect(featuresKey(['two', 'one', 'two'])).toBe(featuresKey(['one', 'two']));
    expect(featureName('chromatic aberration')).toBe('chromatic_aberration');
  });
});

/** For each feature, code that only it has: gone from the shader without it, and only from that. */
const SHADERS: Array<[shader: string, source: string, features: Record<string, string>]> = [
  ['2D composite', COMPOSITE_FRAGMENT_SHADER, {
    bloom: 'texture(u_bloom', distortion: 'u_distortion * r2', glitch: 'u_glitch > 0.0', chromatic_aberration: 'u_chromatic > 0.0',
    grade: 'u_gradeAmount > 0.0', scanlines: 'u_scanlines > 0.0', grain: 'u_grain > 0.0', vignette: 'u_vignette *', flash: 'u_flashColor, u_flashStrength'
  }],
  ['3D mesh', MESH_SHADER, { alpha_test: 'covered < material.factors.w', dither: 'levelFade(in.fade', normal_maps: 'textureSampleBias(normalTexture', reflections: 'textureSampleLevel(prefilteredMap' }],
  ['3D skinned mesh', MESH_SKINNED_SHADER, { alpha_test: 'covered < material.factors.w', dither: 'levelFade(in.fade', normal_maps: 'textureSampleBias(normalTexture', reflections: 'textureSampleLevel(prefilteredMap' }],
  ['3D resolve', RESOLVE_SHADER, { fog: 'exp(-frame.fog.w * distance)' }],
  ['3D composite', COMPOSITE_SHADER, { film: 'frame.post[2].y' }]
];

describe.each(SHADERS)('the %s shader', (_, source, features) => {
  it('marks exactly its switchable features', () => {
    expect(shaderFeatures(source).sort()).toEqual(Object.keys(features).sort());
  });

  it.each(Object.entries(features))('without %s has none of its code and all of the rest', (feature, code) => {
    expect(source).toContain(code);
    const cut = withoutFeatures(source, [feature]);
    expect(cut).not.toContain(code);
    for (const [other, otherCode] of Object.entries(features)) if (other !== feature) expect(cut).toContain(otherCode);
  });
});
