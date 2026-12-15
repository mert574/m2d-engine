import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { M2D } from '../../../src/core/m2d.ts';
import { Entity } from '../../../src/core/entity.ts';
import { initPhysics } from '../../../src/core/physics/index.ts';
import { initWebGPU } from '../../../src/core/renderers/webgpu/device.ts';
import { SCENE_VERSION } from '../../../src/core/sceneLoader.ts';
import { frameHint } from '../../../src/core/profiler/hint.ts';
import { displayCanvas, installWindowStub, stubDocumentListeners } from '../../../src/testing/environment.ts';
import type { M2DOptions } from '../../../src/core/m2d.ts';
import type { RoutedEvent } from '../../../src/core/input/router.ts';
import type { SceneHooks } from '../../../src/core/scene.ts';
import type { ServerProfile } from '../../../src/net/client.ts';

/** The profiler's overlay, its capture and export commands, and the F3 readout's frame times, on a real game. The clock moves only where a test moves it. */

const ONE_TICK = 1000 / 60;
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

const LEVEL_2D = {
  version: SCENE_VERSION, type: 'level', name: 'level',
  prefabs: { block: { actor: 'Actor', physics: { bodyType: 'static' } } },
  layers: [{ name: 'main', objects: [{ id: 'a', prefab: 'block', x: 20, y: 20, width: 10, height: 10 }] }]
};

const LEVEL_3D = {
  version: SCENE_VERSION, type: 'level', name: 'level',
  world: { dimensions: 3 },
  prefabs: { crate: { actor: 'Actor', physics: { bodyType: 'static' }, mesh: { color: '#ff0000' } } },
  layers: [{ name: 'main', objects: [{ id: 'crate', prefab: 'crate', x: 0, y: 0.5, z: 0, width: 1, height: 1, depth: 1 }] }]
};

async function play(options: Partial<M2DOptions>, scene: object, hooks: Partial<SceneHooks> = {}) {
  const game = new M2D(displayCanvas(320, 180), { width: 320, height: 180, devConsole: false, ...options });
  games.push(game);
  game.registerActor('Actor', Actor);
  game.sceneManager.addScene('level', { fetch: async () => scene, ...hooks });
  await game.sceneManager.switchTo('level');
  game.profiler.clock = () => now;
  game.lastTime = 1000;
  return game;
}

/** One frame that takes `ms` of the test's clock, `busyMs` of it inside the scene's update. */
function drawFrame(game: M2D, ms = ONE_TICK) {
  now += ms;
  game.update(game.lastTime + ms);
}

function key(game: M2D, code: string, shift = false) {
  game.input.push({ kind: 'keydown', code, key: code, time: now, modifiers: { shift, ctrl: false, alt: false, meta: false } });
  game.input.flush();
  game.input.push({ kind: 'keyup', code, key: code, time: now });
  game.input.flush();
}

async function openOverlay(game: M2D) {
  key(game, 'F3', true);
  await vi.waitFor(() => expect(game.profilerOverlay?.visible).toBe(true));
  return game.profilerOverlay!;
}

describe('the profiler overlay', () => {
  it('opens on Shift+F3, loaded on first use, and records while open', async () => {
    const game = await play({}, LEVEL_2D);
    expect(game.profilerOverlay).toBe(null);
    expect(game.profiler.level).toBe(0);

    const overlay = await openOverlay(game);
    expect(game.ui.debug.children).toContain(overlay);
    expect(game.cvars.get('prof_overlay')).toBe(true);
    expect(game.profiler.level).toBe(1);
    expect(game.stats!.expanded).toBe(false);

    key(game, 'F3', true);
    expect(overlay.visible).toBe(false);
    expect(game.profiler.level).toBe(0);
  });

  it('leaves a level it did not set', async () => {
    const game = await play({}, LEVEL_2D);
    game.profiler.level = 2;
    await openOverlay(game);
    game.cvars.set('prof_overlay', 'false');
    expect(game.profiler.level).toBe(2);
  });

  it.each([['2D', {}, LEVEL_2D], ['3D', { dimensions: 3 as const, worldWidth: 20, worldHeight: 20 }, LEVEL_3D]])(
    'reads a %s game\'s frames, and times itself in a zone of its own', async (_, options, level) => {
      const game = await play(options, level);
      const overlay = await openOverlay(game);
      for (let i = 0; i < 5; i++) drawFrame(game);
      overlay.refresh();

      expect(overlay.frames).toHaveLength(5);
      expect(overlay.frames.at(-1)!.zones.some((zone) => zone.name === 'profiler overlay')).toBe(true);
      expect(frameHint(overlay.frames)!.frameMs).toBeCloseTo(ONE_TICK);
    });

  it('is CPU-bound when the scene\'s update takes the frame', async () => {
    const game = await play({}, LEVEL_2D, { onUpdate: () => { now += 30; } });
    const overlay = await openOverlay(game);
    for (let i = 0; i < 6; i++) drawFrame(game, 0);
    overlay.refresh();
    expect(frameHint(overlay.frames)!.limit).toBe('cpu');
  });

  it('is catching up when slow ticks make a slow frame run more of them', async () => {
    const game = await play({}, LEVEL_2D, { onFixedUpdate: () => { now += 15; } });
    const overlay = await openOverlay(game);
    for (let i = 0; i < 6; i++) drawFrame(game, 3 * ONE_TICK);
    overlay.refresh();
    expect(frameHint(overlay.frames)).toMatchObject({ limit: 'ticks', ticksPerFrame: 3 });
  });

  it('steps through a frozen recording with the arrow keys, and a click on the graph picks a frame', async () => {
    const game = await play({}, LEVEL_2D);
    const overlay = await openOverlay(game);
    for (let i = 0; i < 6; i++) drawFrame(game, 10 + i);
    game.cvars.set('prof_freeze', 'true');
    overlay.refresh();
    const recorded = overlay.frames.length;

    key(game, 'ArrowLeft');
    expect(overlay.picked).toBe(recorded - 2);
    key(game, 'ArrowRight');
    key(game, 'ArrowRight');
    expect(overlay.picked).toBe(recorded - 1);

    game.cvars.set('prof_freeze', 'false');
    for (let i = 0; i < 3; i++) drawFrame(game);
    overlay.refresh();
    expect(overlay.picked).toBe(null);
    const frame = overlay.frame;
    const graphTop = frame.y + 8 + 3 * overlay.lineHeight + 4;
    overlay.onClick({ ui: { x: frame.x + 10 + 1, y: graphTop + 10 } } as RoutedEvent);
    expect(game.profiler.frozen).toBe('manual');
    expect(overlay.picked).toBe(0);
    expect(frameHint(overlay.frames.slice(0, 1))!.frameMs).toBe(overlay.frames[0]!.frameMs);

    // The picked frame clicked again records afresh.
    overlay.onClick({ ui: { x: frame.x + 10 + 1, y: graphTop + 10 } } as RoutedEvent);
    expect(game.profiler.frozen).toBe(null);
    expect(overlay.picked).toBe(null);
    expect(overlay.frames).toHaveLength(0);
    drawFrame(game);
    drawFrame(game);
    overlay.refresh();
    expect(overlay.frames.length).toBeGreaterThan(0);
  });

  it('collapses a section of the breakdown to its head, by a click on it, and keeps it collapsed as numbers change', async () => {
    const game = await play({}, LEVEL_2D, { onUpdate: () => { now += 1 + (now % 3) * 0.1; } });
    const overlay = await openOverlay(game);
    for (let i = 0; i < 4; i++) drawFrame(game);
    overlay.refresh();
    const cpu = () => overlay.breakdown.findIndex((line) => /^[-+] CPU /.test(line));
    const under = () => overlay.breakdown.slice(cpu() + 1).findIndex((line) => !line.startsWith(' '));
    expect(overlay.breakdown[cpu()]).toMatch(/^- CPU \d/);
    expect(under()).toBeGreaterThan(0);

    drawFrame(game);
    const frame = overlay.frame;
    overlay.onClick({ ui: { x: frame.x + 20, y: frame.y + 8 + 3 * overlay.lineHeight + overlay.graphHeight + 8 + overlay.lineHeight + cpu() * overlay.lineHeight + 2 } } as RoutedEvent);
    expect(overlay.collapsed).toEqual(new Set(['CPU']));
    expect(overlay.breakdown[cpu()]).toMatch(/^\+ CPU \d/);
    expect(under()).toBe(0);

    for (let i = 0; i < 3; i++) drawFrame(game, 20);
    overlay.refresh();
    expect(under()).toBe(0);
    overlay.toggleSection('CPU');
    expect(under()).toBeGreaterThan(0);
    expect(game.profiler.frozen).toBe(null);
  });

  describe('online', () => {
    /** A stand-in for the game's NetClient: what it was told of the server, and what the overlay asked of it. */
    function online(game: M2D, server: Partial<ServerProfile>) {
      const net = { tickRate: 60, server: { offered: true, watching: false, ticks: [], report: [], ...server }, watchServer: vi.fn() };
      (game as { net: unknown }).net = net;
      return net;
    }
    const tick = (ms: number) => ({ ms, late: 0.5, zones: { tick: ms - 0.25, replicate: 0.25 } });

    it('asks the server for its ticks while open, and stops when closed', async () => {
      const game = await play({}, LEVEL_2D);
      const net = online(game, {});
      const overlay = await openOverlay(game);
      drawFrame(game);
      expect(net.watchServer).toHaveBeenLastCalledWith(true);
      key(game, 'F3', true);
      expect(net.watchServer).toHaveBeenLastCalledWith(false);
      expect(overlay.visible).toBe(false);
    });

    it('shows the server\'s ticks as a section of their own, which folds like the others', async () => {
      const game = await play({}, LEVEL_2D);
      online(game, { ticks: [tick(2), tick(4)], report: ['CPU 3.00 ms a frame', '  tick: constraints', '    Sluggish 1.00 ms'] });
      const overlay = await openOverlay(game);
      drawFrame(game);
      overlay.refresh();
      const server = overlay.breakdown.findIndex((line) => line.startsWith('- Server'));
      expect(overlay.breakdown[server]).toBe('- Server 3.0 ms a tick, 0.5 ms late');
      expect(overlay.breakdown.slice(server + 1)).toEqual(['  CPU 3.00 ms a frame', '    tick: constraints', '      Sluggish 1.00 ms']);
      drawFrame(game);
      const open = overlay.height!;
      overlay.toggleSection('Server');
      expect(overlay.breakdown.at(-1)).toBe('+ Server 3.0 ms a tick, 0.5 ms late');
      drawFrame(game);
      // Three lines and the server's graph fold away.
      expect(open - overlay.height!).toBe(3 * overlay.lineHeight + overlay.serverGraphHeight + 8);
    });

    it('says when the server sends nothing', async () => {
      const game = await play({}, LEVEL_2D);
      online(game, { offered: false });
      const overlay = await openOverlay(game);
      drawFrame(game);
      overlay.refresh();
      expect(overlay.breakdown.at(-1)).toBe('Server: its debug is off, so it sends nothing');
    });
  });

  it('does not take the arrow keys while recording', async () => {
    const game = await play({}, LEVEL_2D);
    const overlay = await openOverlay(game);
    drawFrame(game);
    key(game, 'ArrowLeft');
    expect(game.profiler.frozen).toBe(null);
    expect(overlay.picked).toBe(null);
  });
});

describe('the F3 readout', () => {
  it('shows the frames\' true length, and one slow frame as the worst', async () => {
    const game = await play({}, LEVEL_2D);
    const stats = game.stats!;
    for (let i = 0; i < 10; i++) drawFrame(game, 10);
    drawFrame(game, 90);
    drawFrame(game, 10);

    const worst = stats.rows.find(([label]) => label === 'worst')!;
    expect(worst[1](game.renderer.getStats() as Parameters<typeof worst[1]>[0])).toBe('90.0 ms');
  });
});

describe('prof_capture and prof_export', () => {
  function io() {
    const lines: string[] = [];
    return { lines, io: { print: (text: string) => lines.push(text), warn: (text: string) => lines.push(text), error: (text: string) => lines.push(`error: ${text}`) } };
  }

  it('records the next frames from empty and freezes', async () => {
    const game = await play({}, LEVEL_2D);
    game.profiler.level = 2;
    for (let i = 0; i < 4; i++) drawFrame(game);
    const { lines, io: out } = io();
    game.commands.execute('prof_capture 5', out);
    expect(game.profiler.snapshot().frames).toHaveLength(0);
    for (let i = 0; i < 8; i++) {
      drawFrame(game);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await vi.waitFor(() => expect(game.profiler.frozen).toBe('manual'));
    const frames = game.profiler.snapshot().frames;
    expect(frames.length).toBe(5);
    expect(frames.every((frame) => frame.frameMs !== null)).toBe(true);
    expect(game.profiler.level).toBe(2);
    expect(lines.at(-1)).toMatch(/^captured \d+ frames/);
  });

  it('refuses a count the ring cannot hold', async () => {
    const game = await play({}, LEVEL_2D);
    const { lines, io: out } = io();
    game.commands.execute(`prof_capture ${game.profiler.capacity + 1}`, out);
    expect(lines).toEqual([`error: frames must be a whole number from 1 to ${game.profiler.capacity}`]);
    expect(game.profiler.level).toBe(0);
  });

  it('saves the recorded frames as a trace', async () => {
    const game = await play({}, LEVEL_2D);
    const { lines, io: out } = io();
    game.commands.execute('prof_export', out);
    expect(lines).toEqual(["error: nothing is recorded; type 'prof_capture' first"]);

    game.profiler.level = 1;
    for (let i = 0; i < 3; i++) drawFrame(game);
    const saved: Blob[] = [];
    const click = vi.fn();
    vi.stubGlobal('document', { ...globalThis.document, createElement: () => ({ click }) });
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => { saved.push(blob as Blob); return 'blob:trace'; });
    try {
      game.commands.execute('prof_export run.json', out);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    }
    expect(click).toHaveBeenCalled();
    expect(lines.at(-1)).toBe('saved 3 frames as run.json; open it at ui.perfetto.dev');
    const trace = JSON.parse(await saved[0]!.text());
    expect(trace.traceEvents.filter((event: { name: string }) => event.name.startsWith('frame '))).toHaveLength(3);
  });
});
