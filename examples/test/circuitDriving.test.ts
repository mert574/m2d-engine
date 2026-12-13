import { describe, it, expect, beforeAll, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { initPhysics } from 'm2d-engine/physics';
import type { PhysicsWorld2D } from 'm2d-engine/physics';
import type { M2D } from 'm2d-engine';
import type { TextureSource } from 'm2d-engine/renderers';
import type { LevelDocument } from 'm2d-engine/schema';
import { bootHeadless } from './helpers.ts';
import { RaceCar, CAR, IceStretch } from '../src/circuit/actors.ts';
import type { Checkpoint, TrafficCar } from '../src/circuit/actors.ts';
import type { RaceDirector } from '../src/circuit/raceDirector.ts';
import { trackFor } from '../src/circuit/track.ts';
import type { Track } from '../src/circuit/track.ts';
import { saveBest, loadBest, raceSignature } from '../src/circuit/replay.ts';
import type { BestLap } from '../src/circuit/replay.ts';

/**
 * How Night Circuit's car meets the circuit: a barrier touched at a
 * shallow angle is scraped along, not crashed into, and oil costs grip
 * and a little speed. A headless round of circuit 2, without the race
 * director, with one car placed by hand.
 */

const sceneOf = (name: string) => JSON.parse(readFileSync(new URL(`../src/circuit/scenes/${name}.json`, import.meta.url), 'utf8')) as LevelDocument;
const SCENE = sceneOf('circuit2');

beforeAll(async () => {
  await initPhysics();
});

async function circuit({ ice = false } = {}) {
  const scene = structuredClone(SCENE);
  for (const layer of scene.layers!) layer.objects = layer.objects.filter((object) => object.prefab === 'road');
  if (ice) {
    // A sheet over the stretch the tests drive on.
    scene.prefabs!.ice = { actor: 'IceStretch', physics: { bodyType: 'static', isSensor: true } };
    scene.layers![0]!.objects.push({ id: 'ice-1', prefab: 'ice', x: 0, y: 0, width: 16, height: 16, properties: { path: 'road', from: 0.08, to: 0.2 } });
  }
  const { game } = await bootHeadless('circuit', { seed: 1 });
  game.sceneManager.addScene('c', { fetch: async () => scene });
  await game.sceneManager.switchTo('c');
  game.input.setSnapshotSource(() => ({ down: ['ArrowUp'] }));
  const current = game.sceneManager.getCurrentScene()!;
  const track = trackFor(current);
  const stretches = [...game.entities].filter((entity) => entity instanceof IceStretch);
  const body = (game.physics as PhysicsWorld2D).createBox({ x: 0, y: 0, width: CAR.bodyLength, height: CAR.bodyWidth, friction: 0.1, frictionAir: 0, restitution: 0.25, density: 0.004 });
  const car = new RaceCar(body, null, game, {
    track, marks: undefined, control: { autoThrottle: true },
    surfaceAt: stretches.length ? (x, y) => (stretches.some((stretch) => stretch.covers(x, y)) ? 'ice' : null) : null
  });
  game.entities.add(car);
  game.physics.add(body);
  return { game, car, track };
}

/**
 * The car aimed `degrees` off the road toward its right-hand barrier, at
 * speed. `fromWall` is how far inside the barrier it starts: the default
 * puts it where a clip of the edge is about to happen, and a case about
 * the surface rather than the wall starts in the middle of the road.
 */
function aim(car: RaceCar, track: Track, degrees: number, speed = 500, fromWall = 40) {
  const sample = track.pose(0.12).sample;
  const heading = Math.atan2(sample.ty, sample.tx) + degrees * Math.PI / 180;
  car.body.setPosition({ x: sample.x + sample.nx * (sample.w - fromWall), y: sample.y + sample.ny * (sample.w - fromWall) });
  car.body.setAngle(heading);
  car.body.setVelocity({ x: Math.cos(heading) * speed, y: Math.sin(heading) * speed });
  return Math.atan2(sample.ty, sample.tx);
}

const speedOf = (car: RaceCar) => Math.hypot(car.body.velocity.x, car.body.velocity.y);

describe('Night Circuit\'s car', () => {
  it('scrapes along a barrier met at a shallow angle, keeping its speed and turning parallel', async () => {
    const { game, car, track } = await circuit();
    const along = aim(car, track, 12);
    let slowest = Infinity;
    for (let i = 0; i < 40; i++) {
      game.step(1);
      slowest = Math.min(slowest, speedOf(car));
    }
    expect(slowest).toBeGreaterThan(400);
    const gap = Math.atan2(Math.sin(car.body.angle - along), Math.cos(car.body.angle - along));
    expect(Math.abs(gap)).toBeLessThan(0.1);
    game.destroy();
  });

  it('keeps most of its speed when it clips the edge at a steeper angle', async () => {
    // Clipping the edge of the road should cost a moment, not the lap:
    // the car scrapes along the wall rather than stopping dead in it, and
    // the wall gives nothing back as a shove.
    const { game, car, track } = await circuit();
    aim(car, track, 40);
    let slowest = Infinity;
    for (let i = 0; i < 40; i++) {
      game.step(1);
      slowest = Math.min(slowest, speedOf(car));
    }
    expect(slowest, 'a 40-degree clip stopped the car').toBeGreaterThan(260);
    game.destroy();
  });

  it('drives itself: full throttle with no key held, lifting only to brake', async () => {
    const { game, car, track } = await circuit();
    game.input.setSnapshotSource(() => null);
    aim(car, track, 0, 0);
    game.step(90);
    expect(speedOf(car)).toBeGreaterThan(300);
    game.input.setSnapshotSource(() => ({ down: ['ArrowDown'] }));
    game.step(45);
    expect(speedOf(car)).toBeLessThan(60);
    game.destroy();
  });

  it('holds a slide on ice where asphalt would have scrubbed it off', async () => {
    // Grip is exactly how fast the sideways part of the velocity dies, so
    // that is what the test measures: the same sideways shove on each
    // surface, no steering, no walls nearby.
    const slide = async (ice: boolean) => {
      const { game, car, track } = await circuit({ ice });
      const sample = track.pose(0.12).sample;
      const heading = Math.atan2(sample.ty, sample.tx);
      car.body.setPosition({ x: sample.x, y: sample.y });
      car.body.setAngle(heading);
      // Along the nose, plus the same shove across it.
      car.body.setVelocity({
        x: Math.cos(heading) * 300 - Math.sin(heading) * 220,
        y: Math.sin(heading) * 300 + Math.cos(heading) * 220
      });
      game.input.setSnapshotSource(() => null);
      game.step(12);
      const left = Math.abs(car.drive.lateralSpeed);
      const surface = car.surface;
      game.destroy();
      return { left, surface };
    };

    const onIce = await slide(true);
    const dry = await slide(false);
    expect(onIce.surface).toBe('ice');
    expect(dry.surface).toBe('road');
    expect(onIce.left, 'the slide died on ice as fast as on asphalt').toBeGreaterThan(dry.left * 2);
  });

  it('loses a little speed on oil as well as its grip', async () => {
    const { game, car, track } = await circuit();
    aim(car, track, 0, 450);
    game.step(10);
    const before = speedOf(car);
    car.oilCount = 1;
    game.step(10);
    expect(car.surface).toBe('oil');
    const after = speedOf(car);
    expect(after).toBeLessThan(before * 0.95);
    expect(after).toBeGreaterThan(before * 0.6);
    game.destroy();
  });

});

describe('traffic', () => {
  it('faces where it drives, through PathFollow face rather than its own code', async () => {
    const scene = JSON.parse(readFileSync(new URL('../src/circuit/scenes/circuit3.json', import.meta.url), 'utf8')) as LevelDocument;
    for (const layer of scene.layers!) layer.objects = layer.objects.filter((object) => ['road', 'traffic'].includes(object.prefab));
    const { game } = await bootHeadless('circuit', { seed: 1 });
    game.sceneManager.addScene('c', { fetch: async () => scene });
    await game.sceneManager.switchTo('c');
    const traffic = [...game.entities].find((entity) => entity.name === 'TrafficCar') as TrafficCar;
    expect(traffic.heading).toBe(0);
    expect(game.step(240), 'a scene switch stopped the ticks').toBe(240);
    const velocity = traffic.body.velocity;
    expect(Math.hypot(velocity.x, velocity.y)).toBeGreaterThan(1);
    expect(traffic.heading).toBeCloseTo(Math.atan2(velocity.y, velocity.x), 1);
  });
});

describe('a lap\'s splits', () => {
  const stored = new Map<string, string>();
  beforeAll(() => {
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: unknown) => stored.set(key, String(value)),
      removeItem: (key: string) => stored.delete(key)
    });
  });

  async function round(name = 'circuit2') {
    const { game } = await bootHeadless('circuit', { seed: 1 });
    Object.defineProperty(game, 'camera', { value: { follow() {}, x: 0, y: 0 } });
    game.input.on = () => () => {};
    game.sceneManager.addScene(name, { fetch: async () => sceneOf(name) });
    await game.sceneManager.switchTo(name);
    game.setupCollisionHandlers();
    // Just past the green light, before the car has driven itself anywhere.
    game.step(183);
    const director = [...game.entities].find((entity) => entity.name === 'RaceDirector') as RaceDirector;
    expect(director.mode).toBe('live');
    director.car!.drive.autoThrottle = false;
    return { game, director };
  }

  /** Carry the car over each checkpoint in lap order, then over the line. */
  function lap(game: M2D, director: RaceDirector) {
    const posts = ([...game.entities].filter((entity) => entity.name === 'Checkpoint') as Checkpoint[])
      .sort((a, b) => a.index - b.index || Number(a.finish) - Number(b.finish));
    for (const post of [...posts.filter((p) => !p.finish), posts.find((p) => p.finish)!]) {
      director.car!.body.setPosition(post.body.position);
      game.step(5);
    }
  }

  it('times each checkpoint, keeps them with the best, and reads the next lap against them', async () => {
    stored.clear();
    const { game, director } = await round();
    lap(game, director);                      // arms the lap at the line
    expect(director.lapStartStep).not.toBeNull();
    lap(game, director);                      // the timed lap
    expect(director.best!.splits).toHaveLength(director.checkpoints);
    expect(director.best!.signature).toBe(director.signature);
    expect(director.lapSplits).toEqual([]);   // the flying start begins clean
    expect(director.split!.index).toBeNull();  // the line's flash
    expect(director.split!.delta).toBeNull();  // no earlier best to stand against

    lap(game, director);
    expect(typeof director.split!.delta).toBe('number');
    game.destroy();
  });

  it.each([['circuit2', 1], ['circuit5', 0.82], ['circuit6', 0.95]])('gives the car the grip of the asphalt on %s', async (name, grip) => {
    const { game, director } = await round(name);
    expect(director.car!.surface).toBe('road');
    expect(director.car!.drive.surfaceGrip).toBe(grip);
    game.destroy();
  });

  it('draws the personal-best ghost from the director, over the road', async () => {
    const { game, director } = await round();
    const drawn: unknown[] = [];
    Object.defineProperty(game, 'renderer', { value: { drawSprite: (sprite: unknown) => drawn.push(sprite) } });
    director.ghost.image = { width: 32, height: 64 } as unknown as TextureSource;
    director.ghost.start([100, 200, 0.5, 110, 205, 0.6]);
    director.ghost.tick();
    director.draw();
    expect(drawn).toHaveLength(1);
    expect(drawn[0]).toMatchObject({ x: 110, y: 205, globalAlpha: 0.45 });
    expect(director.visible).toBe(true);
    expect(director.zIndex).toBeGreaterThan(0);
    game.destroy();
  });

  it('tags a replay quietly instead of announcing it', async () => {
    const { game, director } = await round();
    lap(game, director);
    lap(game, director);
    director.startReplay();
    game.step(183);
    expect(director.mode).toBe('replay');
    expect(director.tag).toMatch(/replay/);
    expect(director.announcement).not.toMatch(/REPLAY/);
    game.step(60 * 4);                        // a recording a few ticks long has played out, and the next round is counting down
    expect(director.lastVerdict).toMatch(/replay (matched|diverged|finished)/);
    expect(director.announcement).not.toMatch(/replay/i);
    game.destroy();
  });

  it('shows no delta against a best from before splits were kept', async () => {
    const { game, director } = await round();
    lap(game, director);
    lap(game, director);
    delete (director.best as Partial<BestLap>).splits;              // a stored best from an older session
    const first = [...game.entities].find((entity) => entity.name === 'Checkpoint' && (entity as Checkpoint).index === 0 && !(entity as Checkpoint).finish)!;
    director.car!.body.setPosition(first.body.position);
    game.step(5);
    expect(director.split!.index).toBe(0);
    expect(director.split!.delta).toBeNull();
    game.destroy();
  });
});

describe('stored bests', () => {
  const stored = new Map<string, string>();
  beforeAll(() => {
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: unknown) => stored.set(key, String(value)),
      removeItem: (key: string) => stored.delete(key)
    });
  });

  it('signs the rules and the map, blind to presentation', () => {
    const signature = raceSignature(SCENE);
    expect(raceSignature(structuredClone(SCENE))).toBe(signature);

    const relit = structuredClone(SCENE);
    relit.world!.lighting = { ambient: '#ffffff' };
    relit.hud = [];
    expect(raceSignature(relit)).toBe(signature);

    const edited = structuredClone(SCENE);
    edited.layers![1]!.objects.find((object) => object.prefab === 'cone')!.x += 1;
    expect(raceSignature(edited)).not.toBe(signature);
  });

  it('drops and removes a best recorded against other rules or another map', () => {
    const signature = raceSignature(SCENE);
    const best: BestLap = { signature, lapTicks: 600, lapStart: 0, lapEnd: 600, inputs: [], checks: [], splits: [120], spills: [], car: 'balanced', ghost: [] };
    saveBest('circuit2', best);
    expect(loadBest('circuit2', signature)).toMatchObject({ lapTicks: 600, splits: [120] });
    expect(loadBest('circuit2')).toMatchObject({ lapTicks: 600 });

    expect(loadBest('circuit2', 'other')).toBeNull();
    expect(loadBest('circuit2')).toBeNull();

    // The menu has no scene to sign, and still drops a lap driven under older rules.
    saveBest('circuit2', { ...best, signature: signature.replace(/^\d+/, (revision) => String(Number(revision) - 1)) });
    expect(loadBest('circuit2')).toBeNull();
    expect(stored.has('m2d-circuit:best:circuit2')).toBe(false);
  });
});
