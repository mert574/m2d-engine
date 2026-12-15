import { describe, it, expect, beforeAll } from 'vitest';
import { WebGPURenderer } from '../../src/core/renderers/webgpuRenderer.ts';
import { initWebGPU } from '../../src/core/renderers/webgpu/device.ts';
import { Camera3D } from '../../src/core/camera3d.ts';
import { box } from '../../src/core/renderers/geometry/primitives.ts';
import { createCanvasElement } from '../../src/testing/environment.ts';
import { makeRedBlueBitmap } from '../helpers/fixtures.ts';

// A floor or a wall is mapped from the world, so neighbouring pieces tile as
// one surface. A body that moves is mapped in its own frame, or it would
// slide under a texture that stands still.
//
// The box wears a tile a metre wide, red on one half and blue on the other.
// It is drawn twice, half a tile apart, with the camera moved along with it,
// and the same point of its face is read.
describe('planar texturing', () => {
  beforeAll(() => initWebGPU());

  async function tileHalfSeen(planarFrame: 'own' | 'world', boxX: number) {
    const W = 96, H = 96;
    const canvas = createCanvasElement(W, H);
    canvas.style.width = `${W}px`; canvas.style.height = `${H}px`;
    document.body.appendChild(canvas);
    const r = new WebGPURenderer();
    r.effects = { taa: false, ao: false, dof: false, motionBlur: false, autoExposure: false, bloom: false, film: false, msaa: true };
    r.init(canvas, { width: W, height: H });

    const material = {
      name: 'tile', baseColor: [1, 1, 1, 1], baseColorTexture: await makeRedBlueBitmap(),
      normalTexture: null, metallicRoughnessTexture: null, occlusionTexture: null,
      metallic: 0, roughness: 1, normalScale: 1, occlusionStrength: 1, emissive: [0, 0, 0],
      worldScale: 1, planarFrame
    };

    const camera = new Camera3D(W, H, { mode: 'free', position: { x: boxX, y: 0.5, z: 3 }, lookAt: { x: boxX, y: 0.5, z: 0 } });
    camera.update(0);
    const f = r.createFrame();
    f.setCamera(camera);
    f.sun = { direction: [0, 0, -1], color: [1, 1, 1], intensity: 3 };
    f.ambient = { sky: [1, 1, 1], ground: [1, 1, 1], intensity: 0.6 };
    f.add(box(), { position: { x: boxX, y: 0.5, z: 0 }, scale: { x: 1, y: 1, z: 1 }, color: [1, 1, 1], material });
    r.render(f);
    const image = await r.readPixels();
    const middleOfHalfATile = boxX + 0.25;
    const p = camera.worldToScreen(middleOfHalfATile, 0.5, 0.5);
    const i = (Math.round(p.y) * image.width + Math.round(p.x)) * 4;
    r.destroy?.();
    canvas.remove();
    return redOrBlue(image.data[i]!, image.data[i + 2]!);
  }

  function redOrBlue(red: number, blue: number) {
    if (Math.abs(red - blue) < 40) return `neither (red ${red}, blue ${blue})`;
    return red > blue ? 'red' : 'blue';
  }

  it('rides with a body that moves', async () => {
    const before = await tileHalfSeen('own', 0);
    expect(before).toMatch(/^(red|blue)$/);
    expect(await tileHalfSeen('own', 0.5)).toBe(before);
  });

  it('stands still on a surface mapped from the world', async () => {
    const halves = [await tileHalfSeen('world', 0), await tileHalfSeen('world', 0.5)];
    expect(halves.sort()).toEqual(['blue', 'red']);
  });
});
