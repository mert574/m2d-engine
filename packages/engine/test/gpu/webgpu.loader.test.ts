import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { WebGPURenderer } from '../../src/core/renderers/webgpuRenderer.ts';
import { initWebGPU } from '../../src/core/renderers/webgpu/device.ts';
import { loadModel, destroyModelLoader } from '../../src/core/modelLoader.ts';
import { Camera3D } from '../../src/core/camera3d.ts';
import { createCanvasElement } from '../../src/testing/environment.ts';

// Streaming loads models mid-game, and a parse plus a KTX2 transcode on
// the main thread is a dropped frame per model. `modelLoader` does it in a
// worker and transfers the result back; this checks the model draws and a
// missing file is reported. Node has no Web Worker, so here the loader
// parses on the main thread; `browser/modelLoader.worker.test.ts` checks
// the worker path a browser gets against a main-thread parse.
describe('the model loader', () => {
  beforeAll(() => initWebGPU());
  afterAll(() => destroyModelLoader());

  it('brings an image texture across as a bitmap, and the model draws', async () => {
    const url = new URL('../fixtures/models/BoxTextured.glb', import.meta.url).href;
    const model = await loadModel(url, { transcodeTarget: 'rgba8' });
    expect(model.parts[0]!.material.baseColorTexture).toBeInstanceOf(ImageBitmap);

    const W = 64, H = 64;
    const canvas = createCanvasElement(W, H);
    canvas.style.width = `${W}px`; canvas.style.height = `${H}px`;
    document.body.appendChild(canvas);
    const r = new WebGPURenderer();
    r.effects = { taa: false, ao: false, dof: false, motionBlur: false, autoExposure: false, bloom: false, film: false, msaa: true };
    r.init(canvas, { width: W, height: H });
    const camera = new Camera3D(W, H, { mode: 'free', position: { x: 0, y: 1, z: 3 }, lookAt: { x: 0, y: 0, z: 0 } });
    camera.update(0);
    const f = r.createFrame();
    f.setCamera(camera);
    f.sun = { direction: [0.3, -1, 0.2], color: [1, 1, 1], intensity: 3 };
    f.fog.density = 0; f.bloom.intensity = 0; f.shadow.enabled = false;
    for (const part of model.parts) f.add(part.geometry, { model: part.matrix, material: part.material });
    r.render(f);
    const img = await r.readPixels();
    let lit = 0;
    for (let i = 0; i < img.data.length; i += 4) if (img.data[i]! > 40) lit++;
    expect(lit, 'the worker-loaded box is on screen').toBeGreaterThan(50);
    r.destroy();
  });

  it('reports a missing file as the error it is', async () => {
    const url = new URL('../fixtures/models/NoSuchModel.glb', import.meta.url).href;
    await expect(loadModel(url, { transcodeTarget: 'rgba8' })).rejects.toThrow(/404/);
  });
});
