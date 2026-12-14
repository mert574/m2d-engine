import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { M2D } from '../../../src/core/m2d.ts';
import { Entity } from '../../../src/core/entity.ts';
import { Constraint } from '../../../src/core/constraint.ts';
import { Animator3D } from '../../../src/core/animator3d.ts';
import { initPhysics } from '../../../src/core/physics/index.ts';
import { initWebGPU } from '../../../src/core/renderers/webgpu/device.ts';
import { SCENE_VERSION } from '../../../src/core/sceneLoader.ts';
import { displayCanvas, installWindowStub, stubDocumentListeners } from '../../../src/testing/environment.ts';
import type { M2DOptions } from '../../../src/core/m2d.ts';
import type { Model } from '../../../src/core/gltf.ts';
import type { ProfiledRow, ProfilerLevel } from '../../../src/core/profiler/profiler.ts';

/** Which class `prof 2` charges. The clock moves only inside the hooks below, by a cost of its own for each. */

const ONE_TICK = 1000 / 60;
let now = 0;
let games: M2D[] = [];
const spend = (ms: number) => { now += ms; };

class Walker extends Entity {
  static override tool = { color: '#ffffff', label: 'walker' }; // without art, only a tool draws its constraints
  override fixedUpdate(dt: number) { spend(1); super.fixedUpdate(dt); spend(1); }
  override update(dt: number) { super.update(dt); spend(3); }
  override draw(dt: number) { super.draw(dt); spend(4); }
}
class Rock extends Entity {}
class Slow extends Constraint {
  static draws3D = true;
  override fixedUpdate() { spend(50); }
  override update() { spend(60); }
  override draw() { spend(70); }
}
class Quick extends Constraint {
  override fixedUpdate() { spend(5); }
}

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

async function play(options: Partial<M2DOptions>, scene: object, level: ProfilerLevel) {
  const game = new M2D(displayCanvas(96, 72), { width: 96, height: 72, performanceStats: false, ...options });
  games.push(game);
  game.registerActor('Walker', Walker);
  game.registerActor('Boulder', Rock);
  game.registerConstraint('Sluggish', Slow);
  game.sceneManager.addScene('level', { fetch: async () => scene });
  await game.sceneManager.switchTo('level');
  game.profiler.clock = () => now;
  game.profiler.level = level;
  game.lastTime = 1000;
  return { game, entity: (id: string) => game.sceneManager.getCurrentScene()!.entitiesById.get(id)! };
}

const BODY = { physics: { bodyType: 'static' } };

async function play2D(level: ProfilerLevel = 2) {
  const played = await play({}, {
    version: SCENE_VERSION, type: 'level', name: 'level', world: {},
    prefabs: { walker: { actor: 'Walker', ...BODY }, rock: { actor: 'Boulder', ...BODY } },
    layers: [{ name: 'main', objects: [
      { id: 'a', prefab: 'walker', x: 20, y: 20, width: 10, height: 10 },
      { id: 'b', prefab: 'walker', x: 40, y: 20, width: 10, height: 10 },
      { id: 'rock', prefab: 'rock', x: 60, y: 20, width: 10, height: 10 }
    ] }]
  }, level);
  Object.assign(played.game.camera, { x: 0, y: 0 });
  return played;
}

async function play3D() {
  const played = await play({ dimensions: 3, worldWidth: 20, worldHeight: 20 }, {
    version: SCENE_VERSION, type: 'level', name: 'level', world: { dimensions: 3 },
    prefabs: { crate: { actor: 'Boulder', ...BODY, mesh: { color: '#ff0000' } } },
    layers: [{ name: 'main', objects: [{ id: 'crate', prefab: 'crate', x: 0, y: 0.5, z: 0, width: 1, height: 1, depth: 1 }] }]
  }, 2);
  Object.assign(played.game.camera, { mode: 'free', position: { x: 0, y: 3, z: 8 }, lookAt: { x: 0, y: 0, z: 0 } });
  return played;
}

function drawFrame(game: M2D): Record<string, ProfiledRow[]> {
  game.update(game.lastTime + ONE_TICK);
  return game.profiler.snapshot().frames.at(-1)!.tables;
}

const byName = (rows: ProfiledRow[]) => Object.fromEntries(rows.map(({ name, count, value }) => [name, { count, value }]));

describe('a frame at level 2', () => {
  it('charges each class for its own time, under the name scenes use', async () => {
    const { game, entity } = await play2D();
    entity('a').addConstraint('slow', new Slow(entity('a')));
    entity('a').addConstraint('quick', new Quick(entity('a')));
    entity('b').addConstraint('quick', new Quick(entity('b')));
    const tables = drawFrame(game);

    expect(byName(tables['tick: actors']!)).toEqual({ Walker: { count: 2, value: 4 }, Boulder: { count: 1, value: 0 } });
    expect(byName(tables['tick: constraints']!)).toEqual({ Sluggish: { count: 1, value: 50 }, Quick: { count: 2, value: 10 } });
    expect(byName(tables['update: actors']!).Walker).toEqual({ count: 2, value: 6 });
    expect(byName(tables['update: constraints']!).Sluggish).toEqual({ count: 1, value: 60 });
    expect(byName(tables['draw: actors']!).Walker).toEqual({ count: 2, value: 8 });
    expect(byName(tables['draw: constraints']!).Sluggish).toEqual({ count: 1, value: 70 });
  });

  it('puts a planted slow constraint at the top', async () => {
    const { game, entity } = await play2D();
    entity('b').addConstraint('quick', new Quick(entity('b')));
    entity('b').addConstraint('slow', new Slow(entity('b')));
    const tables = drawFrame(game);
    for (const phase of ['tick', 'update', 'draw']) {
      const rows = [...tables[`${phase}: actors`]!, ...tables[`${phase}: constraints`]!];
      expect(rows.sort((a, b) => b.value - a.value)[0]!.name).toBe('Sluggish');
    }
  });

  it('leaves out a suspended constraint', async () => {
    const { game, entity } = await play2D();
    const slow = new Slow(entity('a'));
    entity('a').addConstraint('slow', slow);
    slow.suspended = true;
    expect(drawFrame(game)['tick: constraints']).toEqual([]);
  });

  it('says that the mode slows the frame', async () => {
    const { game } = await play2D();
    drawFrame(game);
    const { tables } = game.profiler.snapshot().sources;
    for (const name of ['tick: actors', 'update: constraints', 'draw: animated models']) {
      expect(tables[name]).toMatchObject({ unit: 'ms', note: expect.stringContaining('slows the frame') });
    }
  });

  it('charges a 3D frame for its constraints and each animated model', async () => {
    const { game, entity } = await play3D();
    const crate = entity('crate');
    const model = {
      nodes: [], roots: [], parts: [], skins: [], lods: [], animations: [], skinned: true,
      bounds: { min: { x: 0, y: 0, z: 0 }, max: { x: 1, y: 1, z: 1 } }
    } as unknown as Model;
    const animator = new Animator3D(model);
    animator.update = () => spend(9);
    game.sceneManager.getCurrentScene()!.models.set('fox', model);
    crate.mesh!.model = 'fox';
    crate.animator = animator;
    crate.addConstraint('slow', new Slow(crate));
    const tables = drawFrame(game);

    expect(byName(tables['draw: animated models']!)).toEqual({ fox: { count: 1, value: 9 } });
    expect(byName(tables['draw: constraints']!)).toEqual({ Sluggish: { count: 1, value: 70 } });
    expect(byName(tables['draw: actors']!)).toEqual({ Boulder: { count: 1, value: 0 } });
  });
});

describe('a constraint timed at level 2', () => {
  it('has its own hooks back afterwards, also when one throws', async () => {
    const { game, entity } = await play2D();
    const slow = new Slow(entity('a'));
    entity('a').addConstraint('slow', slow);
    const fields = Object.getOwnPropertyNames(slow);
    drawFrame(game);
    expect(Object.getOwnPropertyNames(slow)).toEqual(fields);

    const failing = () => { throw new Error('broken hook'); };
    slow.fixedUpdate = failing;
    expect(() => game.classCosts.time('tick', entity('a'), () => entity('a').fixedUpdate(1 / 60))).toThrow('broken hook');
    expect(slow.fixedUpdate).toBe(failing);
  });

  it('keeps a hook it replaces during its turn', async () => {
    const { game, entity } = await play2D();
    const slow = new Slow(entity('a'));
    const next = () => {};
    slow.fixedUpdate = () => { slow.fixedUpdate = next; };
    entity('a').addConstraint('slow', slow);
    drawFrame(game);
    expect(slow.fixedUpdate).toBe(next);
  });
});

describe('the entity loops at other times', () => {
  it.each([0, 1] as const)('time no class at level %i', async (level) => {
    const { game, entity } = await play2D(level);
    let timed = 0;
    game.classCosts.time = () => { timed++; };
    entity('a').addConstraint('slow', new Slow(entity('a')));
    game.update(game.lastTime + ONE_TICK);
    expect(timed).toBe(0);
    expect(now).toBeGreaterThan(0);
  });

  it('time no class while the recording is frozen', async () => {
    const { game } = await play2D();
    drawFrame(game);
    game.profiler.freeze();
    let timed = 0;
    game.classCosts.time = () => { timed++; };
    game.update(game.lastTime + ONE_TICK);
    expect(timed).toBe(0);
  });
});
