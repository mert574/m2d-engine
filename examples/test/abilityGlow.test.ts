import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { M2D, projectOptions } from 'm2d-engine';
import type { Entity, GameDefinition } from 'm2d-engine';
import type { LevelDocument, ProjectDeclaration } from 'm2d-engine/schema';
import { initPhysics } from 'm2d-engine/physics';
import { RecordingRenderer, displayCanvas, installWindowStub, stubDocumentListeners } from 'm2d-engine/testing';
import * as keep from '../src/iso/game.ts';
import { Torch, Wall, type Knight } from '../src/iso/keepActors.ts';
import type { Wanderer } from '../src/oblique/groveActors.ts';
import * as grove from '../src/oblique/game.ts';
import { extentOf } from './drawExtent.ts';

/**
 * The glow of Cinder Keep's and Hollow Grove's abilities: each one cast in
 * its real scene and drawn into a recording renderer, against the same
 * avatar drawn before the cast. And where the keep's torches light from.
 */

installWindowStub();
stubDocumentListeners();

globalThis.Audio = class {
  play() { return Promise.resolve(); }
  pause() {}
  cloneNode() { return new globalThis.Audio(); }
  addEventListener() {}
} as unknown as typeof Audio;

window.Image = class {
  width = 2048;
  height = 2048;
  declare onload?: () => void;
  set src(_url: string) { queueMicrotask(() => this.onload?.()); }
} as unknown as typeof Image;

const read = (file: string): unknown => JSON.parse(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'));

interface Place { definition: GameDefinition; folder: string; scene: string }
const KEEP: Place = { definition: keep, folder: 'iso', scene: 'keep' };
const GROVE: Place = { definition: grove, folder: 'oblique', scene: 'grove' };

async function play({ definition, folder, scene }: Place) {
  await initPhysics();
  const data = read(`${folder}/scenes/${scene}.json`) as LevelDocument;
  const project = read(`${folder}/m2d.project.json`) as ProjectDeclaration;
  const renderer = new RecordingRenderer();
  const game = new M2D(displayCanvas(640, 360), {
    ...definition.GAME, ...projectOptions(project),
    basePath: new URL(`../src/${folder}/`, import.meta.url).href,
    width: 640, height: 360, renderer, devConsole: false, performanceStats: false
  });
  definition.register(game);
  game.sceneManager.addScene(scene, { fetch: async () => data });
  await game.sceneManager.switchTo(scene);
  return { game, renderer, avatar: game.player! };
}

function glow(renderer: RecordingRenderer, avatar: Entity) {
  renderer.reset();
  avatar.draw(0);
  const shapes = [...renderer.callsTo('drawArc'), ...renderer.callsTo('drawLine')];
  return {
    additive: shapes.filter(({ args: [shape] }) => shape.blend === 'additive').length,
    lights: renderer.callsTo('drawLight').length
  };
}

const ABILITIES = [
  { ability: 'cleave', place: KEEP, additive: 1, lights: 0 },
  { ability: 'dash', place: KEEP, additive: 4, lights: 0 },
  { ability: 'emberShield', place: KEEP, additive: 5, lights: 5 },
  { ability: 'flare', place: GROVE, additive: 1, lights: 1 },
  { ability: 'blink', place: GROVE, additive: 2, lights: 0 },
  { ability: 'ward', place: GROVE, additive: 9, lights: 0 }
];

describe('what an ability adds to the light', () => {
  it.each(ABILITIES)('$ability: $additive additive shapes and $lights lights', async ({ ability, place, additive, lights }) => {
    const { game, renderer, avatar } = await play(place);
    const before = glow(renderer, avatar);
    const abilities = avatar.getConstraint('abilities')!;
    abilities.unlock(ability);
    expect(abilities.cast(ability)).toBe(true);
    const after = glow(renderer, avatar);
    expect({ additive: after.additive - before.additive, lights: after.lights - before.lights }).toEqual({ additive, lights });
    game.destroy();
  });

  it('keeps the walker in view while a flare they blinked away from lights the grove', async () => {
    const { game, renderer, avatar } = await play(GROVE);
    const abilities = avatar.getConstraint('abilities')!;
    abilities.cast('flare');
    const { x, y } = avatar.body.position;
    avatar.body.setPosition({ x: x + 190, y });
    avatar.fixedUpdate(0.45);
    renderer.reset();
    avatar.draw(0);
    const ink = extentOf(renderer.calls)!;
    const bounds = avatar.drawBounds!;
    expect(bounds.x).toBeLessThanOrEqual(ink.left);
    expect(bounds.y).toBeLessThanOrEqual(ink.top);
    expect(bounds.x + bounds.width).toBeGreaterThanOrEqual(ink.right);
    expect(bounds.y + bounds.height).toBeGreaterThanOrEqual(ink.bottom);
    game.destroy();
  });
});

describe('the flashes a cast leaves', () => {
  it.each([{ ability: 'cleave', place: KEEP }, { ability: 'flare', place: GROVE }, { ability: 'blink', place: GROVE }])('$ability: gone after a second of ticks with nothing drawn', async ({ ability, place }) => {
    const { game, avatar } = await play(place);
    const { effects } = avatar as Knight | Wanderer;
    const abilities = avatar.getConstraint('abilities')!;
    abilities.unlock(ability);
    abilities.cast(ability);
    expect(effects.flashes).toHaveLength(1);
    for (let tick = 0; tick < 60; tick++) game.time.stepOnce(game.fixedUpdate);
    expect(effects.flashes).toEqual([]);
    game.destroy();
  });
});

describe("the keep's torches", () => {
  it('light from the floor in front of their wall, below its top', async () => {
    const { game, renderer } = await play(KEEP);
    const walls = [...game.entities].filter(entity => entity instanceof Wall);
    const torches = [...game.entities].filter(entity => entity instanceof Torch);
    expect(torches.length).toBeGreaterThan(0);

    renderer.reset();
    walls[0]!.draw(0);
    const top = renderer.optionsFor('drawShadowCaster')[0]!.rise!;
    expect(top).toBeGreaterThan(0);

    for (const torch of torches) {
      renderer.reset();
      torch.draw(0);
      const light = renderer.optionsFor('drawLight').find(options => options.shadows)!;
      expect(light.rise).toBeGreaterThan(0);
      expect(light.rise).toBeLessThan(top);
      const foot = game.projection!.toWorld(light.x, light.y);
      const inside = walls.filter(wall => Math.abs(wall.position.x - foot.x) < wall.size.x / 2 && Math.abs(wall.position.y - foot.y) < wall.size.y / 2);
      expect(inside.map(wall => wall.sceneId), `under ${torch.sceneId}`).toEqual([]);
    }
    game.destroy();
  });
});
