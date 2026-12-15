import { afterEach, expect, it } from 'vitest';
import { WebGLRenderer } from '../../src/core/renderers/webglRenderer.ts';
import { createCanvasElement, readWebGLPixels } from '../../src/testing/environment.ts';
import type { PostEffects } from '../../src/core/renderers/baseRenderer.ts';

/** One frame does not spoil the next. */

const W = 96, H = 72;
const cleanup: Array<() => void> = [];
afterEach(() => { for (const undo of cleanup.splice(0)) undo(); });

it.each<[string, PostEffects | null, string | null]>([
  ['post effects', { vignette: { strength: 0.2 } }, null],
  ['lighting', null, '#ffffff'],
  ['neither', null, null]
])('a solid shape draws on every frame, after a frame with %s', (_, post, ambient) => {
  const renderer = new WebGLRenderer();
  const canvas = createCanvasElement(W, H);
  renderer.init(canvas, { width: W, height: H });
  cleanup.push(() => renderer.destroy());
  const gl = renderer.gl!;
  const frame = () => {
    renderer.setAmbientLight(ambient);
    renderer.setPostEffects(post);
    renderer.clear('#000');
    renderer.beginFrame();
    renderer.drawRect({ x: 40, y: 28, width: 16, height: 16, fillStyle: '#ff0000' });
    renderer.endFrame();
    renderer.beginScreenFrame();
    renderer.endScreenFrame();
    const { data } = readWebGLPixels(canvas);
    return { red: data.filter((_, i) => i % 4 === 0 && data[i]! > 128).length, error: gl.getError() };
  };
  // The composite reads the scene; the next frame draws into it.
  const first = frame();
  expect(first.red).toBeGreaterThan(200);
  for (let i = 0; i < 3; i++) expect(frame()).toEqual({ red: first.red, error: gl.NO_ERROR });
});
