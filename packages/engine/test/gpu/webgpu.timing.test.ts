import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Camera3D } from '../../src/core/camera3d.ts';
import { WebGPURenderer } from '../../src/core/renderers/webgpuRenderer.ts';
import { box, plane } from '../../src/core/renderers/geometry/primitives.ts';
import { initWebGPU } from '../../src/core/renderers/webgpu/device.ts';
import { createCanvasElement } from '../../src/testing/environment.ts';
import { makeSolidImage } from '../helpers/fixtures.ts';
import type { GpuFrame, GpuTimes } from '../../src/core/profiler/profiler.ts';

/** The WebGPU renderer's spans. What every backend answers is in the conformance suite. */

const W = 96, H = 72;
const SOFTWARE_GPU_COMPILES = 20_000;

describe('the 3D renderer\'s GPU spans', () => {
  let renderer: WebGPURenderer;
  let answers: GpuFrame[];
  const reader = { wantsGpuTimes: true, addGpuFrame(answer: GpuFrame) { answers.push(answer); } };

  beforeAll(() => initWebGPU());
  beforeEach(() => {
    answers = [];
    reader.wantsGpuTimes = true;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    renderer.destroy();
  });

  function make() {
    renderer = new WebGPURenderer();
    renderer.init(createCanvasElement(W, H), { width: W, height: H });
    renderer.gpuAskers.add(reader);
    const camera = new Camera3D(W, H, { mode: 'free', position: { x: 0, y: 3, z: 8 }, lookAt: { x: 0, y: 0, z: 0 } });
    camera.update(0);
    return camera;
  }

  /** Everything the renderer can draw: each shadow kind, each post stage and a picture to make mipmaps of. */
  function drawEverything(camera: Camera3D, number: number) {
    const frame = renderer.createFrame();
    frame.setCamera(camera);
    const lamp = { position: { x: 1, y: 2, z: 1 }, range: 6, intensity: 10, color: [1, 1, 1] };
    frame.add(plane(), { position: { x: 0, y: 0, z: 0 }, scale: { x: 20, y: 1, z: 20 } });
    frame.add(box(), { position: { x: 0, y: 0.5, z: 0 }, material: { baseColorTexture: makeSolidImage(8, 8, '#f00') } });
    frame.addLight({ ...lamp, type: 'point' });
    frame.addLight({ ...lamp, type: 'spot', direction: { x: 0, y: -1, z: 0 } });
    frame.bloom.intensity = 0.5;
    frame.post.ao.intensity = 1;
    frame.post.dof.focus = 5;
    frame.post.motionBlur.strength = 1;
    frame.post.autoExposure.enabled = true;
    renderer.effects = { ao: true, taa: true, dof: true, motionBlur: true, autoExposure: true, bloom: true, film: true, msaa: true };
    renderer.beginGpuFrame(number);
    renderer.render(frame);
    renderer.endGpuFrame();
  }

  async function worldTimes(frame: number): Promise<GpuTimes | 'unavailable'> {
    const answer = await vi.waitFor(() => {
      const found = answers.find((each) => each.frame === frame && each.clock === 'webgpu');
      if (!found) throw new Error(`no answer for frame ${frame}`);
      return found;
    }, { timeout: SOFTWARE_GPU_COMPILES });
    return answer.times;
  }

  it('cover every pass it encodes', async () => {
    const camera = make();
    renderer.createView(createCanvasElement(48, 36), camera);
    const passes = [vi.spyOn(GPUCommandEncoder.prototype, 'beginRenderPass'), vi.spyOn(GPUCommandEncoder.prototype, 'beginComputePass')];
    drawEverything(camera, 1);

    const stamped = passes.flatMap((spy) => spy.mock.calls.map(([descriptor]) => descriptor?.timestampWrites?.beginningOfPassWriteIndex));
    expect(stamped.length).toBeGreaterThan(30);
    expect([...stamped].sort((a, b) => a! - b!)).toEqual(stamped.map((_, i) => i * 2));

    const times = await worldTimes(1) as GpuTimes;
    expect(times.spans.map(({ name }) => name)).toEqual([
      'mipmaps', 'environment bake', 'cull', 'sun shadows', 'spot shadows', 'point shadows', 'main',
      'ambient occlusion', 'resolve', 'anti-aliasing', 'depth of field', 'motion blur', 'exposure', 'bloom', 'composite',
      'other views'
    ]);
    expect(times.totalMs).toBeGreaterThan(0);
    expect(times.totalMs).toBeLessThanOrEqual(times.spans.reduce((sum, { ms }) => sum + ms, 0) + 1e-6);
  });

  it('are measured only while someone asks, and nothing is kept after', async () => {
    const camera = make();
    reader.wantsGpuTimes = false;
    const querySets = vi.spyOn(renderer.device!, 'createQuerySet');
    const maps = vi.spyOn(GPUBuffer.prototype, 'mapAsync');
    const passes = vi.spyOn(GPUCommandEncoder.prototype, 'beginRenderPass');
    drawEverything(camera, 1);
    expect(querySets).not.toHaveBeenCalled();
    expect(maps).not.toHaveBeenCalled();
    expect(passes.mock.calls.every(([descriptor]) => !descriptor.timestampWrites)).toBe(true);
    expect(renderer.getStats()).toMatchObject({ drawn: null, casters: null, triangles: null });

    reader.wantsGpuTimes = true;
    drawEverything(camera, 2);
    await worldTimes(2);
    await renderer.flushStats();
    expect(renderer.getStats()).toMatchObject({ drawn: 2 });
    expect(querySets).toHaveBeenCalledTimes(1);

    const destroyed = vi.spyOn(querySets.mock.results[0]!.value as GPUQuerySet, 'destroy');
    reader.wantsGpuTimes = false;
    maps.mockClear();
    drawEverything(camera, 3);
    expect(destroyed).toHaveBeenCalledOnce();
    expect(maps).not.toHaveBeenCalled();
    expect(renderer.getStats()).toMatchObject({ drawn: null });
  });

  it('reuse one query set and a few buffers however long someone asks', async () => {
    const camera = make();
    const querySets = vi.spyOn(renderer.device!, 'createQuerySet');
    const buffers = vi.spyOn(renderer.device!, 'createBuffer');
    for (let frame = 0; frame < 8; frame++) {
      drawEverything(camera, frame);
      await worldTimes(frame);
    }
    expect(querySets).toHaveBeenCalledTimes(1);
    expect(buffers.mock.calls.filter(([{ label }]) => label === 'pass times staging')).toHaveLength(1);
  });

  it('are unavailable on an adapter without timestamps', async () => {
    const camera = make();
    const features = vi.spyOn(renderer.device!.features, 'has').mockImplementation((feature) => feature !== 'timestamp-query');
    drawEverything(camera, 1);
    features.mockRestore(); // the device is every test's
    expect(await worldTimes(1)).toBe('unavailable');
  });

  it('are none for a frame that drew no world', async () => {
    make();
    renderer.beginGpuFrame(1);
    renderer.endGpuFrame();
    expect(await worldTimes(1)).toEqual({ totalMs: 0, spans: [] });
  });
});
