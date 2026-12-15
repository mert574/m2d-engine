import { readFileSync } from 'node:fs';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Entity } from '../../../src/core/entity.ts';
import { M2D } from '../../../src/core/m2d.ts';
import { Camera3D } from '../../../src/core/camera3d.ts';
import { initPhysics } from '../../../src/core/physics/index.ts';
import { Profiler } from '../../../src/core/profiler/profiler.ts';
import { WebGLRenderer } from '../../../src/core/renderers/webglRenderer.ts';
import { WebGPURenderer } from '../../../src/core/renderers/webgpuRenderer.ts';
import { box, plane } from '../../../src/core/renderers/geometry/primitives.ts';
import { initWebGPU } from '../../../src/core/renderers/webgpu/device.ts';
import { SCENE_VERSION } from '../../../src/core/sceneLoader.ts';
import { createCanvasElement, displayCanvas, installWindowStub, stubDocumentListeners } from '../../../src/testing/environment.ts';
import { makeSolidImage } from '../../helpers/fixtures.ts';
import type { BaseRenderer } from '../../../src/core/renderers/baseRenderer.ts';
import type { Camera3DOptions } from '../../../src/core/camera3d.ts';
import type { Frame3D } from '../../../src/core/renderers/frame3d.ts';

/** Each counter is provoked by the one thing it counts. */

const W = 96, H = 72;
const cleanup: Array<() => void> = [];
afterEach(() => { for (const undo of cleanup.splice(0).reverse()) undo(); });

function profiled<R extends BaseRenderer>(renderer: R): { renderer: R; frame(draw: () => void): Record<string, number> } {
  const profiler = new Profiler({ frames: 4 });
  renderer.attachProfiler(profiler);
  renderer.init(createCanvasElement(W, H), { width: W, height: H });
  cleanup.push(() => renderer.destroy());
  profiler.level = 1;
  return {
    renderer,
    frame(draw) {
      profiler.beginFrame();
      draw();
      profiler.endFrame();
      return profiler.snapshot().frames.at(-1)!.counters;
    }
  };
}

/** The counters under `prefix` that moved, without it. */
function under(prefix: string, counters: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(counters)
    .filter(([name, value]) => name.startsWith(prefix) && value > 0)
    .map(([name, value]) => [name.slice(prefix.length), value]));
}

const sum = (counters: Record<string, number>) => Object.values(counters).reduce((total, value) => total + value, 0);

describe('a 2D frame counts', () => {
  function canvas2D() {
    const { renderer, frame } = profiled(new WebGLRenderer());
    return {
      renderer,
      frame: (draw: () => void) => frame(() => {
        renderer.beginFrame();
        draw();
        renderer.endFrame();
      })
    };
  }
  type Draw = (renderer: WebGLRenderer) => void;

  const square = { x: 10, y: 10, width: 20, height: 20, fillStyle: '#f00' };
  const ramp = (color: string) => ({
    type: 'linear' as const, x0: 0, y0: 0, x1: 20, y1: 0,
    stops: [{ offset: 0, color }, { offset: 1, color: '#000' }]
  });
  const red = makeSolidImage(8, 8, '#f00');
  const blue = makeSolidImage(8, 8, '#00f');
  const sprite = (image: HTMLCanvasElement) => ({ image, x: 0, y: 0, width: 8, height: 8 });
  const softShadow = { color: '#000', blur: 4, offsetX: 2, offsetY: 2 };

  const BREAKS: Array<[cause: string, draw: Draw, expected: Record<string, number>]> = [
    ['nothing but the end of the pass', (r) => { r.drawRect(square); r.drawRect(square); }, { 'end of pass': 1 }],
    ['another blend', (r) => { r.drawRect(square); r.drawRect({ ...square, blend: 'additive' }); }, { blend: 1, 'end of pass': 1 }],
    ['another texture', (r) => { r.drawImage(sprite(red)); r.drawImage(sprite(blue)); }, { texture: 1, 'end of pass': 1 }],
    ['a texture after plain colour', (r) => { r.drawRect(square); r.drawImage(sprite(red)); }, { texture: 1, 'end of pass': 1 }],
    ['another gradient', (r) => { r.drawRect({ ...square, fillStyle: ramp('#f00') }); r.drawRect({ ...square, fillStyle: ramp('#0f0') }); }, { gradient: 1, 'end of pass': 1 }],
    ['a gradient after plain colour', (r) => { r.drawRect(square); r.drawRect({ ...square, fillStyle: ramp('#f00') }); }, { gradient: 1, 'end of pass': 1 }],
    // What came before it, its outline in the stencil, what it holds, its outline again.
    ['a clip', (r) => { r.drawRect(square); r.pushClip(square); r.drawRect(square); r.popClip(); }, { clip: 4 }],
    // What came before it, the silhouette, and the shadow itself.
    ['a drop shadow', (r) => { r.drawRect(square); r.drawRect({ ...square, shadow: softShadow }); }, { 'drop shadow': 3, 'end of pass': 1 }],
    ['a full buffer', (r) => { for (let i = 0; i < 4097; i++) r.drawRect(square); }, { 'buffer full': 1, 'end of pass': 1 }]
  ];

  it.each(BREAKS)('a batch ended by %s', (_, draw, expected) => {
    const { renderer, frame } = canvas2D();
    expect(under('batches ended: ', frame(() => draw(renderer)))).toEqual(expected);
  });

  it('a reason for every batch it drew', () => {
    const { renderer, frame } = canvas2D();
    const drawn = vi.spyOn(renderer.gl!, 'drawElements');
    const counters = frame(() => { for (const [, draw] of BREAKS) draw(renderer); });
    expect(drawn.mock.calls.length).toBeGreaterThan(15);
    expect(sum(under('batches ended: ', counters))).toBe(drawn.mock.calls.length);
  });

  it('drop shadows', () => {
    const { renderer, frame } = canvas2D();
    const draw = () => {
      renderer.drawRect({ ...square, shadow: softShadow });
      renderer.drawRect({ ...square, shadow: softShadow });
      renderer.drawRect(square);
    };
    expect(frame(draw)['drop shadows']).toBe(2);
  });

  it('a label once, when it is rasterized', () => {
    const { renderer, frame } = canvas2D();
    const draw = () => renderer.drawText({ text: 'score', x: 0, y: 0, fillStyle: '#fff' });
    expect(frame(draw)['labels rasterized']).toBe(1);
    expect(frame(draw)['labels rasterized']).toBe(0);
  });

  it('the lights that cast shadows and the casters each one reaches', () => {
    const { renderer, frame } = canvas2D();
    renderer.setAmbientLight('#222');
    const wall = (x: number) => ({ x, y: 30, width: 5, height: 10 });
    const light = { x: 30, y: 20, radius: 20, color: '#fff' };
    const { 'shadowed lights': lights, 'light casters': casters } = frame(() => {
      renderer.drawLight(light);
      renderer.drawLight({ ...light, shadows: true });
      renderer.drawLight({ ...light, x: 32, shadows: true });
      renderer.drawShadowCaster(wall(25));
      renderer.drawShadowCaster(wall(35));
      renderer.drawShadowCaster(wall(88));
    });
    expect({ lights, casters }).toEqual({ lights: 2, casters: 4 });
  });

  it('every byte it uploads', () => {
    const { renderer, frame } = canvas2D();
    const gl = renderer.gl!;
    const written = vi.spyOn(gl, 'bufferSubData');
    const replaced = vi.spyOn(gl, 'bufferData');
    const images = vi.spyOn(gl, 'texImage2D');
    renderer.setAmbientLight('#222');
    const counters = frame(() => {
      for (const [, draw] of BREAKS) draw(renderer);
      renderer.drawText({ text: 'score', x: 0, y: 0, fillStyle: '#fff' });
      renderer.drawLight({ x: 30, y: 20, radius: 20, color: '#fff', shadows: true });
      renderer.drawShadowCaster({ x: 25, y: 30, width: 5, height: 10 });
    });
    const replacements = (replaced.mock.calls as unknown[][]).filter(([, data]) => ArrayBuffer.isView(data));
    const bufferBytes = [
      ...(written.mock.calls as unknown[][]).map(([, , data, , length]) => ({ data, length })),
      ...replacements.map(([, data, , , length]) => ({ data, length }))
    ].map(({ data, length }) => ((length as number | undefined) ?? (data as Float32Array).length) * (data as Float32Array).BYTES_PER_ELEMENT);
    const imageBytes = (images.mock.calls as unknown[][]).map((call) => {
      const source = call.at(-1) as HTMLCanvasElement | Uint8Array | null;
      if (!source) return 0;
      return 'byteLength' in source ? source.byteLength : source.width * source.height * 4;
    });
    const total = (bytes: number[]) => bytes.reduce((a, b) => a + b, 0);
    expect(total(bufferBytes)).toBeGreaterThan(0);
    expect(total(imageBytes)).toBeGreaterThan(0);
    expect(counters['bytes uploaded']).toBe(total(bufferBytes) + total(imageBytes));
  });

  it('a batch by what it holds, in storage no earlier draw is reading', () => {
    const { renderer, frame } = canvas2D();
    const gl = renderer.gl!;
    const overwritten = vi.spyOn(gl, 'bufferSubData');
    const counters = frame(() => {
      renderer.drawRect(square);
      renderer.drawImage(sprite(red));
      renderer.drawRect(square);
    });
    expect(counters['bytes uploaded']).toBeGreaterThan(0);
    expect(overwritten).not.toHaveBeenCalled();
  });
});

describe('a 3D frame counts', () => {
  beforeAll(() => initWebGPU());

  const ground = plane(), cube = box();

  function yard() {
    const { renderer, frame } = profiled(new WebGPURenderer());
    const look = (options: Partial<Camera3DOptions> = {}) => {
      const camera = new Camera3D(W, H, { mode: 'free', position: { x: 0, y: 3, z: 8 }, lookAt: { x: 0, y: 0, z: 0 }, ...options });
      camera.update(0);
      return camera;
    };
    const draw = (change: (frame: Frame3D) => void = () => {}, camera = look()) => frame(() => {
      const next = renderer.createFrame();
      next.setCamera(camera);
      next.shadow.distance = 30;
      next.add(ground, { position: { x: 0, y: 0, z: 0 }, scale: { x: 20, y: 1, z: 20 } });
      next.add(cube, { position: { x: 0, y: 0.5, z: 0 } });
      change(next);
      renderer.render(next);
    });
    return { renderer, draw, look };
  }

  const recorded = (counters: Record<string, number>) => under('draw lists recorded: ', counters);
  const lamp = { type: 'point' as const, position: { x: 1, y: 2, z: 1 }, range: 6, intensity: 10, color: [1, 1, 1] as const };

  it('a pass\'s draw list the first time it is recorded, and no more while nothing changes', () => {
    const { draw } = yard();
    const first = recorded(draw());
    expect(Object.keys(first)).toEqual(['new pass']);
    expect(recorded(draw())).toEqual({});
  });

  it('every draw list again when the groups change', () => {
    const { draw } = yard();
    const passes = recorded(draw())['new pass'];
    expect(recorded(draw((frame) => frame.add(box(), { position: { x: 2, y: 0.5, z: 0 } })))).toEqual({ 'groups changed': passes });
  });

  it('the draw lists of the passes whose bindings change', () => {
    const { renderer, draw } = yard();
    draw();
    renderer.setShadowQuality('low');
    expect(recorded(draw())).toEqual({ 'bindings changed': 1 });
  });

  it('a draw list again when another group comes within the light\'s reach', () => {
    const { renderer, draw } = yard();
    // Otherwise the camera's own passes see the crate come into view as well.
    renderer.switches.find(({ name }) => name === 'draw skipping')!.on = false;
    const far = box();
    const crateAt = (x: number) => (frame: Frame3D) => {
      frame.add(far, { position: { x, y: 0.5, z: 0 } });
      frame.addLight({ ...lamp, type: 'spot', direction: { x: 0, y: -1, z: 0 } });
    };
    draw(crateAt(9));
    expect(recorded(draw(crateAt(9)))).toEqual({});
    expect(recorded(draw(crateAt(2)))).toEqual({ 'skipped groups changed': 1 });
  });

  it('every draw list again when the GPU refuses a frame', async () => {
    const { renderer, draw } = yard();
    const passes = recorded(draw())['new pass'];
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    draw(() => {
      vi.spyOn(renderer.device!.queue, 'submit').mockImplementationOnce(() => {
        renderer.device!.createBuffer({ size: 4, usage: 0 });
      });
    });
    await vi.waitFor(() => expect(logged).toHaveBeenCalledWith(expect.stringContaining('discarded')));
    expect(recorded(draw())).toEqual({ 'frame discarded': passes });
    vi.restoreAllMocks();
  });

  it('every byte it uploads', () => {
    const { renderer, draw } = yard();
    const device = renderer.device!;
    const writes = vi.spyOn(device.queue, 'writeBuffer');
    const images = vi.spyOn(device.queue, 'copyExternalImageToTexture');
    const buffers = vi.spyOn(device, 'createBuffer');
    const counters = draw((frame) => {
      frame.add(box(), { position: { x: 2, y: 1, z: 0 }, material: { baseColorTexture: makeSolidImage(8, 8, '#f00') } });
      frame.addLight(lamp);
    });
    const total = (bytes: number[]) => bytes.reduce((a, b) => a + b, 0);
    const written = total((writes.mock.calls as unknown[][]).map((call) => {
      const data = call[2] as Float32Array;
      return ((call[4] as number | undefined) ?? data.length - ((call[3] as number | undefined) ?? 0)) * data.BYTES_PER_ELEMENT;
    }));
    const mapped = total(buffers.mock.calls.map(([{ size, mappedAtCreation }]) => mappedAtCreation ? size : 0));
    const copied = images.mock.calls.length * 8 * 8 * 4;
    vi.restoreAllMocks();
    expect(Math.min(written, mapped, copied)).toBeGreaterThan(0);
    expect(counters['bytes uploaded']).toBe(written + mapped + copied);
  });

  it('shadow passes by kind, and a lamp\'s faces only when they are redrawn', () => {
    const { draw } = yard();
    const passes = (counters: Record<string, number>) => Object.fromEntries(
      ['sun', 'spot', 'point'].map((kind) => [kind, counters[`${kind} shadow passes`]])
    );
    const { sun } = passes(draw());
    expect(sun).toBeGreaterThan(0);
    const lit = (frame: Frame3D) => {
      frame.addLight(lamp);
      frame.addLight({ ...lamp, type: 'spot', direction: { x: 0, y: -1, z: 0 } });
    };
    expect(passes(draw(lit))).toEqual({ sun, spot: 1, point: 6 });
    expect(passes(draw(lit))).toEqual({ sun, spot: 1, point: 0 });
  });

  it('an environment bake when the sky changes', () => {
    const { draw } = yard();
    expect(draw()['environment bakes']).toBe(1);
    expect(draw()['environment bakes']).toBe(0);
    expect(draw((frame) => { frame.sun.intensity = 9; })['environment bakes']).toBe(1);
  });

  it('no environment bake when the sun moves under a panorama, which is the whole sky', () => {
    const { draw } = yard();
    const image = { width: 2, height: 1, data: new Uint16Array(8) };
    const under = (sun: number, intensity = 1) => draw((frame) => {
      frame.sun.intensity = sun;
      frame.environment = { image, intensity };
    })['environment bakes'];
    expect([under(1), under(9), under(9, 2)]).toEqual([1, 0, 1]);
  });

  it('a whole environment bake as one pass', () => {
    const { renderer, draw } = yard();
    draw();
    const passes = vi.spyOn(renderer.environment!.sources.gpu, 'pass');
    draw((frame) => { frame.sun.intensity = 9; });
    expect(passes.mock.calls.filter(([name]) => name === 'environment bake')).toHaveLength(1);
  });
});

describe('a 3D game counts', () => {
  beforeAll(async () => {
    stubDocumentListeners();
    globalThis.requestAnimationFrame = () => 0;
    await initPhysics({ dimensions: 3 });
    await initWebGPU();
  });

  it('the models that stream in and out with the camera', async () => {
    installWindowStub();
    const model = readFileSync(new URL('../../fixtures/models/BoxTextured.glb', import.meta.url));
    vi.stubGlobal('fetch', async () => new Response(model, { status: 200 }));
    cleanup.push(() => vi.unstubAllGlobals());
    const game = new M2D(displayCanvas(W, H), { width: W, height: H, dimensions: 3, worldWidth: 20, worldHeight: 20, performanceStats: false });
    cleanup.push(() => game.destroy());
    game.registerActor('Actor', class extends Entity {});
    game.sceneManager.addScene('level', { fetch: async () => ({
      version: SCENE_VERSION, type: 'level', name: 'level',
      world: { dimensions: 3 },
      assets: { models: { statue: { url: 'statue.glb' } } },
      prefabs: { statue: { actor: 'Actor', mesh: { model: 'statue' } } },
      layers: [{ name: 'main', objects: [], props: [{ id: 'statue', prefab: 'statue', collider: 'none', instances: [[1000, 0, 0, 0, 1]] }] }]
    }) });
    await game.sceneManager.switchTo('level');
    const scene = game.sceneManager.getCurrentScene()!;
    game.profiler.level = 1;
    game.lastTime = 1000;

    const streamedAt = (x: number) => {
      Object.assign(game.camera, { mode: 'free', position: { x, y: 2, z: 8 }, lookAt: { x, y: 0, z: 0 } });
      let streamed = { in: 0, out: 0 };
      for (let i = 0; i < 20; i++) {
        game.update(game.lastTime + 1000 / 60);
        const { counters } = game.profiler.snapshot().frames.at(-1)!;
        streamed = { in: streamed.in + counters['models streamed in']!, out: streamed.out + counters['models streamed out']! };
      }
      return streamed;
    };
    expect(streamedAt(0)).toEqual({ in: 0, out: 0 });
    streamedAt(1000);
    await vi.waitFor(() => expect(scene.models.has('statue')).toBe(true));
    expect(streamedAt(1000)).toEqual({ in: 1, out: 0 });
    expect(streamedAt(0)).toEqual({ in: 0, out: 1 });
  });
});
