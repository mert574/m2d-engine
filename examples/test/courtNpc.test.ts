import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { initPhysics } from 'm2d-engine/physics';
import { M2D } from 'm2d-engine';
import type { Entity, Vector3 } from 'm2d-engine';
import type { LevelDocument, ProjectDeclaration } from 'm2d-engine/schema';
import type { Footsteps } from 'm2d-engine/constraints';
import type { Behavior } from 'm2d-kit/ai';
import { register, GAME } from '../src/yard/game.ts';

/**
 * The court's NPCs, headless in three dimensions: the behaviour ladder on
 * the (x, z) ground plane, entirely scene data over `Prop` — a sentry
 * pacing its beat behind the east divider with a view cone and a leash, a
 * near-blind hearer by the pond that walks a heard step down around the
 * water, and a stalker in the middle ground that gives an escaped quarry
 * up and goes home.
 */

/** An entity of a 3D game, whose position has a `z`. */
type Entity3D = Entity & { position: Vector3 };

const BASE = new URL('../src/yard/', import.meta.url).href;
const COURT = JSON.parse(readFileSync(new URL('../src/yard/scenes/court.json', import.meta.url), 'utf8')) as LevelDocument;
const PROJECT = JSON.parse(readFileSync(new URL('../src/yard/m2d.project.json', import.meta.url), 'utf8')) as ProjectDeclaration;

beforeAll(async () => {
  await initPhysics({ dimensions: 3 });
});

async function court() {
  const game = new M2D(null, {
    ...GAME, headless: true, seed: 5,
    navAgents: PROJECT.navAgents, basePath: BASE
  });
  register(game);
  game.sceneManager.addScene('court', { fetch: async () => structuredClone(COURT) });
  await game.sceneManager.switchTo('court');
  game.players.local.avatar = game.player;
  const byId = (id: string) => game.sceneManager.getCurrentScene()!.entitiesById.get(id) as Entity3D;
  return { game, byId };
}

/** Step until `check` holds, bounded; throws past `ticks`. */
function until(game: M2D, check: () => boolean, ticks = 1800) {
  for (let i = 0; i < ticks; i++) {
    game.step(1);
    if (check()) return i + 1;
  }
  throw new Error(`not reached within ${ticks} ticks`);
}

const apart = (a: Entity3D, b: Entity3D) => Math.hypot(a.position.x - b.position.x, a.position.z - b.position.z);

const POND = COURT.layers!.flatMap(layer => layer.objects ?? []).find(object => object.id === 'pond') as
  { x: number; z: number; width: number; depth: number };

/** Ground distance from a point to the pond's edge, negative over the water. */
function toPond({ x, z }: { x: number; z: number }) {
  const dx = Math.abs(x - POND.x) - POND.width / 2;
  const dz = Math.abs(z - POND.z) - POND.depth / 2;
  return Math.hypot(Math.max(dx, 0), Math.max(dz, 0)) + Math.min(Math.max(dx, dz), 0);
}

describe("the court's NPCs", () => {
  it('the sentry walks its beat and never leaves patrol while the walker stays out of the east strip', async () => {
    const { game, byId } = await court();
    const sentry = byId('sentry');
    const behavior = sentry.getConstraint('behavior') as Behavior;
    const from = { ...sentry.position };
    game.step(600);
    expect(behavior.state).toBe('patrol');
    // It walks the beat, on the ground: z moves, y stays a capsule's height.
    expect(Math.abs(sentry.position.z - from.z)).toBeGreaterThan(2);
    expect(sentry.position.y).toBeLessThan(1.5);
    game.destroy();
  });

  it('the sentry spots a walker in its cone, hunts on the ground plane, and its leash brings it back to the beat', async () => {
    const { game, byId } = await court();
    const sentry = byId('sentry');
    const walker = game.player as Entity3D;
    const behavior = sentry.getConstraint('behavior') as Behavior;
    // Into the east strip, in the open: seen within a sense tick or two.
    walker.body.setPosition({ x: 12, y: 0.9, z: -4 });
    until(game, () => behavior.state === 'alert', 120);
    // The hunt is Chase's, on (x, z): it closes in and keeps its feet.
    const before = apart(sentry, walker);
    until(game, () => apart(sentry, walker) < before - 1.5, 240);
    expect(sentry.position.y).toBeLessThan(1.5);

    // The walker flees the strip far past the leash: the sentry returns
    // to its beat and patrols again rather than crossing the court.
    walker.body.setPosition({ x: -12, y: 0.9, z: -9 });
    until(game, () => behavior.state === 'patrol', 1800);
    expect(Math.abs(sentry.position.x - 12)).toBeLessThan(3);
    game.destroy();
  });

  it('the hearer walks a heard step down around the pond it cannot cross', async () => {
    const { game, byId } = await court();
    const hearer = byId('hearer');
    const behavior = hearer.getConstraint('behavior') as Behavior;
    // A step on the pond's far side, within earshot: the straight line to
    // it runs through the water, which only the navmesh keeps a walker out of.
    const step = { x: -3.5, y: 0, z: 0 };
    expect(toPond({ x: (hearer.position.x + step.x) / 2, z: (hearer.position.z + step.z) / 2 })).toBeLessThan(0);
    game.events.emit('step', { id: game.player!.netId, at: step });
    until(game, () => behavior.state === 'alert', 30);
    expect(behavior.lastSeen).toMatchObject({ x: step.x, z: step.z });
    let closest = Infinity;
    until(game, () => {
      closest = Math.min(closest, toPond(hearer.position));
      return Math.hypot(hearer.position.x - step.x, hearer.position.z - step.z) < 1.2;
    }, 1200);
    // The mesh keeps the route a radius off the water; the walk rounds its
    // corners, which may take up to half of that.
    expect(closest).toBeGreaterThan(PROJECT.navAgents!.walker!.radius / 2);
    game.destroy();
  });

  it('the stalker hunts a seen walker and gives up an escaped one, going home', async () => {
    const { game, byId } = await court();
    const stalker = byId('stalker');
    const behavior = stalker.getConstraint('behavior') as Behavior;
    const walker = game.player as Entity3D;
    const home = { x: 6, z: 1 };
    // Seen in the middle ground.
    walker.body.setPosition({ x: 6, y: 0.9, z: 4 });
    until(game, () => behavior.state === 'alert', 60);
    // The walker vanishes behind the west divider, far away: patience runs
    // out, the trail ends, and the stalker walks home to its wander.
    walker.body.setPosition({ x: -13, y: 0.9, z: -10 });
    until(game, () => behavior.state === 'return', 1800);
    until(game, () => behavior.state === 'patrol', 1800);
    expect(Math.hypot(stalker.position.x - home.x, stalker.position.z - home.z)).toBeLessThan(3);
    game.destroy();
  });

  it('the walker’s own footsteps carry z, so a 3D listener hears them where they land', async () => {
    const { game } = await court();
    const walker = game.player as Entity3D;
    (walker.getConstraint('steps') as Footsteps).step();
    const [{ name, data }] = game.events.sinceData(game.events.raised - 1) as [{ name: string; data: { at: { x: number; y: number; z?: number } } }];
    expect(name).toBe('step');
    expect(data.at.z).toBeDefined();
    game.destroy();
  });
});
