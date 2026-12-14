import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { M2D } from '../../../src/core/m2d.ts';
import { Entity } from '../../../src/core/entity.ts';
import { initPhysics } from '../../../src/core/physics/index.ts';
import { initWebGPU } from '../../../src/core/renderers/webgpu/device.ts';
import { SCENE_VERSION } from '../../../src/core/sceneLoader.ts';
import { displayCanvas, installWindowStub, stubDocumentListeners } from '../../../src/testing/environment.ts';
import { makeTileSheet } from '../../helpers/fixtures.ts';
import { SpriteSheet } from '../../../src/core/spriteSheet.ts';
import type { M2DOptions } from '../../../src/core/m2d.ts';
import type { GpuTimes, ProfiledFrame } from '../../../src/core/profiler/profiler.ts';
import type { SceneHooks } from '../../../src/core/scene.ts';
import type { Frame3D } from '../../../src/core/renderers/frame3d.ts';
import type { WebGLRenderer } from '../../../src/core/renderers/webglRenderer.ts';
import type { WebGPURenderer } from '../../../src/core/renderers/webgpuRenderer.ts';

/** What the engine tells the profiler about a real frame, 2D and 3D. The clock moves only where a test moves it. */

const DELAY = 7;
let now = 0;
let games: M2D[] = [];

beforeAll(async () => {
  stubDocumentListeners();
  globalThis.requestAnimationFrame = () => 0;
  await initPhysics({ dimensions: 3 });
  await initWebGPU();
});
beforeEach(() => {
  installWindowStub();
  now = 0;
});
afterEach(() => {
  for (const game of games) game.destroy();
  games = [];
});

class Actor extends Entity {}

async function play(options: Partial<M2DOptions>, scene: object, hooks: Partial<SceneHooks> = {}) {
  const game = new M2D(displayCanvas(96, 72), { width: 96, height: 72, performanceStats: false, ...options });
  games.push(game);
  game.registerActor('Actor', Actor);
  game.sceneManager.addScene('level', { fetch: async () => scene, ...hooks });
  await game.sceneManager.switchTo('level');
  game.profiler.clock = () => now;
  game.profiler.level = 1;
  game.lastTime = 1000;
  return game;
}

const ONE_TICK = 1000 / 60;

function drawFrame(game: M2D, ms = ONE_TICK): ProfiledFrame {
  game.update(game.lastTime + ms);
  return game.profiler.snapshot().frames.at(-1)!;
}

/** The first call to `target[method]` takes `DELAY` milliseconds. */
function delay<T extends object>(target: T, method: keyof T & string): void {
  const original = target[method] as (...args: unknown[]) => unknown;
  let delayed = false;
  Object.defineProperty(target, method, {
    configurable: true, writable: true,
    value(this: unknown, ...args: unknown[]) {
      if (!delayed) now += DELAY;
      delayed = true;
      return original.apply(this, args);
    }
  });
}

/** The first read of `target[field]` takes `DELAY` milliseconds. */
function delayRead<T extends object>(target: T, field: keyof T & string): void {
  let value = target[field];
  let delayed = false;
  Object.defineProperty(target, field, {
    configurable: true,
    get() {
      if (!delayed) now += DELAY;
      delayed = true;
      return value;
    },
    set(next) { value = next; }
  });
}

function slowZones(frame: ProfiledFrame): string {
  return frame.zones.filter((zone) => zone.ms > 0).map((zone) => zone.name).join(' > ');
}

describe('a 2D frame', () => {
  const LEVEL = {
    version: SCENE_VERSION, type: 'level', name: 'level',
    world: { lighting: { ambient: '#808080' } },
    prefabs: { block: { actor: 'Actor', physics: { bodyType: 'static' } } },
    layers: [{ name: 'main', objects: [
      { id: 'a', prefab: 'block', x: 20, y: 20, width: 10, height: 10 },
      { id: 'b', prefab: 'block', x: 40, y: 20, width: 10, height: 10 }
    ] }]
  };

  async function play2D(hooks: Partial<SceneHooks> = {}) {
    const game = await play({}, LEVEL, hooks);
    Object.assign(game.camera, { x: 0, y: 0 });
    const sheet = new SpriteSheet(makeTileSheet(), 16, 16, game);
    sheet.define('tile', 0, 0);
    game.layers.addLayer('ground', game.layers.constructLayer(sheet, 4, 4, 16, { anim: 'tile' }), { zIndex: -1 });
    const scene = game.sceneManager.getCurrentScene()!;
    const entity = scene.entitiesById.get('a')!;
    entity.draw = () => game.renderer.drawRect({ x: 0, y: 0, width: 10, height: 10, fillStyle: '#ff0000' });
    return { game, scene, entity, sheet, gl: game.renderer as WebGLRenderer };
  }
  type Level = Awaited<ReturnType<typeof play2D>>;

  const drawsText = ({ game, entity }: Level) => {
    entity.draw = () => game.renderer.drawText({ text: 'hello', x: 0, y: 0, fillStyle: '#fff' });
  };

  const PLANTED: Array<[path: string, plant: (level: Level) => void]> = [
    ['resize', ({ game }) => { game.pendingResize = true; delay(game, 'resize'); }],
    ['input', ({ game }) => delay(game.input, 'beginFrame')],
    ['clear', ({ gl }) => delay(gl, 'clear')],
    ['GPU timers', ({ game }) => delay(game.renderer, 'endGpuFrame')],
    ['simulation', ({ game }) => { game.time.after(0, () => { now += DELAY; }); }],
    ['simulation > tick > tick input', ({ game }) => delay(game.input, 'sample')],
    ['simulation > tick > intents', ({ game }) => delay(game.players, 'applyIntents')],
    ['simulation > tick > navigation', ({ game }) => delay(game.nav, 'tick')],
    ['simulation > tick > tick entities', ({ entity }) => delay(entity, 'fixedUpdate')],
    ['simulation > tick > physics', ({ game }) => delay(game.physics, 'step')],
    ['events', ({ game }) => delay(game.events, 'dispatch')],
    ['camera', ({ game }) => delay(game.camera, 'update')],
    ['update entities', ({ entity }) => delay(entity, 'update')],
    ['update UI', ({ scene }) => delay(scene, 'updateUI')],
    ['update UI', ({ game }) => delay(game.motion, 'update')],
    ['draw world', ({ gl }) => delay(gl, 'applyCamera')],
    ['draw world > sort entities', ({ entity }) => delayRead(entity, 'zIndex')],
    ['draw world > layer ground', ({ sheet }) => delay(sheet, 'draw')],
    ['draw world > draw entities', ({ entity }) => delay(entity, 'draw')],
    ['draw world > draw entities > rasterize text', (level) => { drawsText(level); delay(level.gl.labels!.measureContext, 'measureText'); }],
    ['draw world > compose world', ({ gl }) => delay(gl.effectsPass!, 'composite')],
    ['draw UI', ({ scene }) => delay(scene, 'drawUI')],
    ['draw overlays', ({ game }) => delay(game, 'drawOverlays')]
  ];

  it.each(PLANTED)('a delay in "%s" shows there and nowhere else', async (path, plant) => {
    const level = await play2D();
    plant(level);
    const frame = drawFrame(level.game);
    expect(slowZones(frame)).toBe(path);
    expect(frame).toMatchObject({ cpuMs: DELAY, unaccountedMs: 0, truncated: false });
  });

  it('a delay in submitting a batch shows under whatever drew it', async () => {
    const { game, gl } = await play2D();
    delay(gl.gl!, 'drawElements');
    expect(slowZones(drawFrame(game))).toBe('draw world > draw entities > submit batch');
  });

  it.each([
    ['simulation > tick > tick hook', 'onFixedUpdate'],
    ['update entities > update hook', 'onUpdate'],
    ['draw world > draw hooks', 'onDrawBackground'],
    ['draw world > draw hooks', 'onDraw']
  ] as const)('a delay in "%s" is the scene\'s own %s', async (path, hook) => {
    const { game } = await play2D({ [hook]: () => { now += DELAY; } });
    expect(slowZones(drawFrame(game))).toBe(path);
  });

  it('a delay in the rules shows there', async () => {
    const { game, scene } = await play2D();
    scene.rules = { fixedUpdate: () => { now += DELAY; } } as typeof scene.rules;
    expect(slowZones(drawFrame(game))).toBe('simulation > tick > rules');
    scene.rules = null;
  });

  it('a delay in no zone is unaccounted for', async () => {
    const { game } = await play2D();
    delayRead(game.sceneManager, 'loading');
    const frame = drawFrame(game);
    expect(slowZones(frame)).toBe('');
    expect(frame).toMatchObject({ cpuMs: DELAY, unaccountedMs: DELAY });
  });

  it('shows the loading screen of a scene switch', async () => {
    const { game } = await play2D();
    game.sceneManager.loading = true;
    delay(game, 'drawLoading');
    expect(slowZones(drawFrame(game))).toBe('loading screen');
  });

  it('has a tick zone for every tick the frame ran', async () => {
    const { game } = await play2D();
    const ticks = (frame: ProfiledFrame) => frame.zones.filter((zone) => zone.name === 'tick').length;
    expect(ticks(drawFrame(game, 3 * ONE_TICK))).toBe(3);
    game.paused = true;
    expect(ticks(drawFrame(game))).toBe(0);
  });

  it('draws layers and entities in the order of their zIndex', async () => {
    const { game, scene, entity, sheet } = await play2D();
    const order: string[] = [];
    const other = scene.entitiesById.get('b')!;
    entity.draw = () => order.push('a');
    other.draw = () => order.push('b');
    other.zIndex = 5;
    game.layers.addLayer('canopy', game.layers.constructLayer(sheet, 1, 1, 16, { anim: 'tile' }), { zIndex: 5 });
    const drawOne = game.layers.drawOne;
    game.layers.drawOne = (layer) => { order.push(layer.name!); drawOne.call(game.layers, layer); };
    drawFrame(game);
    expect(order).toEqual(['ground', 'a', 'canopy', 'b']);
  });
});

describe('a 3D frame', () => {
  const YARD = {
    version: SCENE_VERSION, type: 'level', name: 'level',
    world: { dimensions: 3 },
    prefabs: { crate: { actor: 'Actor', physics: { bodyType: 'static' }, mesh: { color: '#ff0000' } } },
    layers: [{ name: 'main', objects: [{ id: 'crate', prefab: 'crate', x: 0, y: 0.5, z: 0, width: 1, height: 1, depth: 1 }] }]
  };

  async function play3D(onRender: (frame: Frame3D) => void = () => {}) {
    const game = await play({ dimensions: 3, worldWidth: 20, worldHeight: 20 }, YARD, { onRender });
    Object.assign(game.camera, { mode: 'free', position: { x: 0, y: 3, z: 8 }, lookAt: { x: 0, y: 0, z: 0 } });
    return { game, scene: game.sceneManager.getCurrentScene()!, gpu: game.renderer as WebGPURenderer };
  }
  type Yard = Awaited<ReturnType<typeof play3D>>;

  const PLANTED: Array<[path: string, plant: (yard: Yard) => void]> = [
    ['draw world > fill frame', ({ gpu }) => delay(gpu, 'createFrame')],
    ['draw world > fill frame > stream models', ({ game, scene }) => { game.time.frame = 9; delay(scene, 'streamModels'); }],
    ['draw world > encode', ({ gpu }) => delay(gpu.environment!, 'update')],
    ['draw world > submit', ({ gpu }) => delay(gpu.device!.queue, 'submit')],
    ['draw UI', ({ scene }) => delay(scene, 'drawUI')]
  ];

  it.each(PLANTED)('a delay in "%s" shows there and nowhere else', async (path, plant) => {
    const yard = await play3D();
    plant(yard);
    const { queue } = yard.gpu.device!;
    const frame = drawFrame(yard.game);
    delete (queue as Partial<GPUQueue>).submit; // the device outlives the game
    expect(slowZones(frame)).toBe(path);
    expect(frame).toMatchObject({ cpuMs: DELAY, unaccountedMs: 0 });
  });

  it.each([
    ['draw world > plan shadows', (frame: Frame3D) => delayRead(frame, 'lightInfo')],
    ['draw world > upload', (frame: Frame3D) => delayRead(frame, 'jointCount')],
    ['draw world > lay out instances', (frame: Frame3D) => delay(frame, 'entries')],
    ['draw world > fill frame > draw hooks', () => { now += DELAY; }]
  ] as const)('a delay in "%s" shows there and nowhere else', async (path, plant) => {
    const { game } = await play3D(plant);
    expect(slowZones(drawFrame(game))).toBe(path);
  });

  it('encodes and submits once for each view', async () => {
    const { game } = await play3D();
    game.addView(displayCanvas(48, 36));
    const { zones } = drawFrame(game);
    const count = (name: string) => zones.filter((zone) => zone.name === name).length;
    expect([count('encode'), count('submit')]).toEqual([2, 2]);
  });

  it('has the GPU times of the world and of its HUD, on two clocks', async () => {
    const { game, scene } = await play3D();
    scene.drawUI = () => game.uiRenderer.drawRect({ x: 0, y: 0, width: 9, height: 9, fillStyle: '#fff' });
    game.worldOverlay.draw = () => game.uiRenderer.drawRect({ x: 20, y: 0, width: 9, height: 9, fillStyle: '#fff' });
    game.ui.draw = () => {};
    Object.defineProperty(game.ui, 'isEmpty', { value: false });
    const { frame } = drawFrame(game);
    const gpu = await vi.waitFor(() => {
      drawFrame(game);
      const times = game.profiler.snapshot().frames.find((each) => each.frame === frame)!.gpu;
      expect(Object.keys(times).sort()).toEqual(['webgl2', 'webgpu']);
      return times as Record<string, GpuTimes>;
    });
    expect(gpu.webgl2!.spans.map(({ name }) => name)).toEqual(['UI', 'overlays']);
    expect(gpu.webgpu!.spans.map(({ name }) => name)).toContain('main');
  });

  it('puts the batches of its HUD under the zone that drew them', async () => {
    const { game, scene } = await play3D();
    scene.drawUI = () => game.uiRenderer.drawRect({ x: 0, y: 0, width: 9, height: 9, fillStyle: '#fff' });
    delay((game.renderer as WebGPURenderer).uiBackend!.gl!, 'drawElements');
    expect(slowZones(drawFrame(game))).toBe('draw UI > submit batch');
  });
});
