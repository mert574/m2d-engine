import { afterEach, describe, expect, it } from 'vitest';
import { WebGLRenderer } from '../../src/core/renderers/webglRenderer.ts';
import { createCanvasElement } from '../../src/testing/environment.ts';
import type { PostEffects, TextOptions } from '../../src/core/renderers/baseRenderer.ts';

/** The cheap ways to blur draw what the exact ones do. */

const W = 240, H = 120;
const cleanup: Array<() => void> = [];
afterEach(() => { for (const undo of cleanup.splice(0)) undo(); });

/** Draws one frame with the world at `resolution` pixels a unit, and reads the screen. */
function drawn(draw: (renderer: WebGLRenderer) => void, { resolution = 1, post = null }: { resolution?: number; post?: PostEffects | null } = {}): Uint8Array {
  const renderer = new WebGLRenderer({ contextAttributes: { preserveDrawingBuffer: true } });
  renderer.init(createCanvasElement(W, H), {
    viewport: {
      backingWidth: W, backingHeight: H, pixelRatio: 1, viewWidth: W, viewHeight: H,
      worldWidth: W * resolution, worldHeight: H * resolution, worldScale: resolution, nativeScale: 1,
      contentX: 0, contentY: 0, contentWidth: W, contentHeight: H, uiWidth: W, uiHeight: H, uiScale: 1
    }
  });
  cleanup.push(() => renderer.destroy());
  renderer.setPostEffects(post);
  renderer.beginFrame();
  renderer.drawRect({ x: 0, y: 0, width: W, height: H, fillStyle: '#202020' });
  draw(renderer);
  renderer.endFrame();
  const gl = renderer.gl!;
  const pixels = new Uint8Array(W * H * 4);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  return pixels;
}

function largestDifference(a: Uint8Array, b: Uint8Array): number {
  return a.reduce((largest, value, i) => Math.max(largest, Math.abs(value - b[i]!)), 0);
}

describe('a wide blur, drawn on a smaller target', () => {
  // At one pixel a unit this blur is too narrow to shrink, so it is the exact one.
  const lamps = (renderer: WebGLRenderer) => {
    renderer.drawRect({ x: 101, y: 47, width: 33, height: 25, fillStyle: '#ffd080' });
    // Finer than a pixel of the smallest target.
    for (let x = 160; x < 200; x += 5) renderer.drawRect({ x, y: 30, width: 1, height: 60, fillStyle: '#fff' });
  };

  it.each<[string, PostEffects]>([
    ['bloom', { bloom: { threshold: 0.4, strength: 0.9, blur: 15 } }],
    ['the defocused world', { blur: { strength: 15 } }]
  ])('looks the same: %s', (_, post) => {
    const exact = drawn(lamps, { post });
    expect(largestDifference(exact, drawn(lamps))).toBeGreaterThan(40);
    for (const resolution of [2, 3, 5]) {
      expect(largestDifference(exact, drawn(lamps, { post, resolution })), `${resolution} pixels a unit`).toBeLessThanOrEqual(4);
    }
  });
});

describe('a label\'s own shadow', () => {
  const label: TextOptions = {
    text: 'LAP 2', x: -40, y: -15, fontSize: 30, fillStyle: '#fff', globalAlpha: 0.8,
    shadow: { color: 'rgba(255, 60, 0, 0.9)', blur: 8, offsetX: 6, offsetY: 10 }
  };
  /** A scale too small to see sends the shadow through the offscreen blur. */
  const draw = (scale: number, rotation: number) => (renderer: WebGLRenderer) => {
    renderer.pushTransform({ x: 110, y: 50, rotation, scaleX: scale, scaleY: scale });
    renderer.drawText(label);
    renderer.popTransform();
  };

  it.each([['upright', 0], ['turned', 0.5]])('looks like the offscreen one, %s', (_, rotation) => {
    const own = drawn(draw(1, rotation));
    const without = drawn((renderer) => {
      renderer.pushTransform({ x: 110, y: 50, rotation });
      renderer.drawText({ ...label, shadow: undefined });
      renderer.popTransform();
    });
    expect(largestDifference(own, without)).toBeGreaterThan(40);
    expect(largestDifference(own, drawn(draw(1.0005, rotation)))).toBeLessThanOrEqual(12);
  });
});
