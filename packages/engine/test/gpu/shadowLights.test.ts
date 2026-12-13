import { describe, it, expect } from 'vitest';
import { WebGLRenderer } from '../../src/core/renderers/webglRenderer.ts';
import { createCanvasElement, readWebGLPixels } from '../../src/testing/environment.ts';
import type { LightOptions, ShadowCasterOptions } from '../../src/core/renderers/baseRenderer.ts';
import type { CanvasPixels } from '../../src/testing/environment.ts';

/**
 * 2D lights that cast shadows (`drawLight({ shadows: true })` over
 * `drawShadowCaster` boxes): what they light, and what they leave dark.
 *
 * The shadow volumes are extruded away from the light, which makes one
 * case special — a light *inside* a caster. Every edge then extrudes
 * outward, the volumes cover everything except the caster itself, and the
 * world goes black but for a lit rectangle. A torch carried past a tree in
 * Hollow Grove did exactly that.
 */

const W = 200;
const H = 200;

/** A white ground, some casters and one shadow-casting light. */
function render(casters: ShadowCasterOptions[], light: LightOptions) {
  const target = createCanvasElement(W, H);
  const renderer = new WebGLRenderer({ contextAttributes: { preserveDrawingBuffer: true } });
  renderer.init(target, { width: W, height: H });
  renderer.setAmbientLight('#202020');
  renderer.beginFrame();
  renderer.applyCamera({ x: W / 2, y: H / 2, width: W, height: H, zoom: 1, rotation: 0 });
  renderer.drawRect({ x: 0, y: 0, width: W, height: H, fillStyle: '#ffffff' });
  for (const caster of casters) renderer.drawShadowCaster(caster);
  renderer.drawLight({ shadows: true, color: '#ffffff', intensity: 1, ...light });
  renderer.endFrame();
  const pixels = readWebGLPixels(target);
  renderer.destroy?.();
  return pixels;
}

/** The red channel at a point: how lit it is. */
const at = (image: CanvasPixels, x: number, y: number) => image.data[(y * image.width + x) * 4]!;
const AMBIENT = 32;

describe('2D shadow-casting lights', () => {
  it('lights what it reaches and leaves what a caster hides', () => {
    const image = render([{ x: 60, y: 60, width: 20, height: 20 }], { x: 100, y: 100, radius: 70 });
    expect(at(image, 100, 100), 'at the light').toBeGreaterThan(200);
    expect(at(image, 75, 100), 'beside it, in reach').toBeGreaterThan(AMBIENT + 20);
    expect(at(image, 40, 40), 'behind the caster').toBeLessThanOrEqual(AMBIENT + 2);
    expect(at(image, 190, 190), 'past its radius').toBeLessThanOrEqual(AMBIENT + 2);
  });

  it('is not shadowed by the caster it stands inside', () => {
    const inside = render([{ x: 100, y: 100, width: 40, height: 40 }], { x: 100, y: 100, radius: 70 });
    const alone = render([], { x: 100, y: 100, radius: 70 });
    for (const [x, y] of [[130, 100], [100, 130], [70, 100], [100, 70]] as const) {
      expect(at(inside, x, y), `inside a caster, lit at ${x},${y} as it would be without one`)
        .toBeCloseTo(at(alone, x, y), -1);
    }
  });
});

/** An isometric block: a 2:1 diamond of a foot, as wide as two `half`s. */
const block = (x: number, y: number, half = 20, rise = 20): ShadowCasterOptions => ({
  points: [{ x: x - half, y }, { x, y: y - half / 2 }, { x: x + half, y }, { x, y: y + half / 2 }],
  rise
});

describe('2D lights and walls that stand', () => {
  // A run of blocks down to the right, showing its south-west faces.
  const run = [block(60, 80), block(80, 90), block(100, 100), block(120, 110)];
  // Hung on the third one's face, just clear of it.
  const torch: LightOptions = { x: 88, y: 106, rise: 14, squash: 0.5, radius: 80 };

  it('lights the whole face of a run from a torch on it', () => {
    const image = render(run, torch);
    for (const [x, y] of [[50, 76], [70, 86], [90, 96], [110, 106]] as const) {
      expect(at(image, x, y), `the face at ${x},${y}`).toBeGreaterThan(AMBIENT + 20);
    }
  });

  it('leaves the tops and the ground behind the run dark', () => {
    const image = render(run, torch);
    for (const [x, y] of [[60, 60], [80, 70], [100, 80], [120, 90], [130, 70]] as const) {
      expect(at(image, x, y), `dark at ${x},${y}`).toBeLessThanOrEqual(AMBIENT + 2);
    }
  });

  it('lights a top from above it', () => {
    const image = render(run, { ...torch, rise: 40 });
    expect(at(image, 100, 80)).toBeGreaterThan(AMBIENT + 20);
  });

  it('leaves a face dark where another wall is in between', () => {
    const far = block(100, 60);
    const between = block(70, 85);
    const light: LightOptions = { x: 55, y: 100, rise: 5, squash: 1, radius: 150 };
    expect(at(render([far], light), 88, 56), 'alone').toBeGreaterThan(AMBIENT + 20);
    expect(at(render([between, far], light), 88, 56), 'behind another').toBeLessThanOrEqual(AMBIENT + 2);
  });

  it('draws a near wall over the lit face of a far one', () => {
    const near = block(88, 122, 20, 30);
    expect(at(render(run, torch), 88, 98)).toBeGreaterThan(AMBIENT + 20);
    // The near block's top covers the same pixels, and the torch hangs below it.
    expect(at(render([near, ...run], { ...torch, y: 104 }), 88, 96)).toBeLessThanOrEqual(AMBIENT + 2);
  });

  it('follows a zoomed camera', () => {
    const target = createCanvasElement(W, H);
    const renderer = new WebGLRenderer({ contextAttributes: { preserveDrawingBuffer: true } });
    renderer.init(target, { width: W, height: H });
    renderer.setAmbientLight('#202020');
    renderer.beginFrame();
    renderer.applyCamera({ x: 100, y: 100, width: W, height: H, zoom: 2, rotation: 0 });
    renderer.drawRect({ x: 0, y: 0, width: W, height: H, fillStyle: '#ffffff' });
    for (const caster of run) renderer.drawShadowCaster(caster);
    renderer.drawLight({ shadows: true, color: '#ffffff', intensity: 1, ...torch });
    renderer.endFrame();
    const image = readWebGLPixels(target);
    renderer.destroy?.();
    expect(at(image, 80, 92), 'the face at 90,96').toBeGreaterThan(AMBIENT + 20);
    expect(at(image, 100, 60), 'the top at 100,80').toBeLessThanOrEqual(AMBIENT + 2);
  });
});
