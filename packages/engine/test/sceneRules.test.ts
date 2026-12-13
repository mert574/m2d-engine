import { describe, it, expect, vi } from 'vitest';
import { M2D } from '../src/core/m2d.ts';
import { Entity } from '../src/core/entity.ts';
import { Trigger } from '../src/actors/trigger.ts';
import { Health } from '../src/constraints/health.ts';
import { RecordingRenderer } from '../src/testing/recordingRenderer.ts';
import { displayCanvas, installWindowStub, stubDocumentListeners } from '../src/testing/environment.ts';
import { SCENE_VERSION } from '../src/core/sceneLoader.ts';
import { blendLook, cycleLook, advanceCycle } from '../src/core/look.ts';
import { Coin } from './helpers/cast.ts';
import type { Camera } from '../src/core/camera.ts';
import type { ActorBody, ActorSprite } from '../src/core/entity.ts';
import type { CycleState } from '../src/core/look.ts';
import type { Scene } from '../src/core/scene.ts';
import type { UIMeter } from '../src/core/ui/meter.ts';
import type { UIMinimap } from '../src/core/ui/minimap.ts';
import type { UIText } from '../src/core/ui/text.ts';

/**
 * `world.rules`, `hud`, `world.cycle`, a pit that ends the game, a 2D `light`
 * and `physics.layer`: the parts of a level that used to live only in
 * hooks and actors, as scene data the engine runs.
 */

installWindowStub();
stubDocumentListeners();

class Hero extends Entity {
  override name = 'Player';
  constructor(body: ActorBody, sprite: ActorSprite, game: M2D) {
    super(body, sprite, game);
    this.addConstraint('health', new Health(this, { maxHealth: 10 }));
  }
}
class Gate extends Trigger {
  /** Set by the rules. */
  declare started?: boolean;
  declare waiting?: boolean;
  declare cleared?: boolean;
  constructor(body: ActorBody, sprite: ActorSprite, game: M2D, options?: ConstructorParameters<typeof Trigger>[3]) {
    super(body, sprite, game, options);
    this.sealed = true;
  }
}

function level(world: object = {}, extra: object = {}) {
  return {
    version: SCENE_VERSION, type: 'level', name: 'rules',
    world: { width: 400, height: 300, gravity: { x: 0, y: 0 }, player: 'hero', ...world },
    prefabs: {
      hero: { actor: 'Hero', physics: { bodyType: 'dynamic', layer: 'player', collidesWith: ['world', 'coin', 'trigger'] } },
      coin: { actor: 'Coin', physics: { bodyType: 'static', isSensor: true, layer: 'coin' } },
      gate: { actor: 'Gate', physics: { bodyType: 'static', isSensor: true } },
      lamp: { actor: 'Entity', physics: { bodyType: 'static' }, light: { type: 'point', color: '#ffc877', range: 120, intensity: 0.8, offset: { x: 0, y: -10 } } }
    },
    layers: [{ name: 'main', objects: [
      { id: 'hero', prefab: 'hero', x: 50, y: 50, width: 10, height: 10 },
      { id: 'coin-1', prefab: 'coin', x: 200, y: 50, width: 10, height: 10 },
      { id: 'gate', prefab: 'gate', x: 300, y: 50, width: 20, height: 20, properties: { active: false } },
      { id: 'lamp', prefab: 'lamp', x: 100, y: 200, width: 10, height: 10 }
    ] }],
    ...extra
  };
}

async function make(scene: object, { headless = true, editMode = false } = {}) {
  const renderer = headless ? undefined : new RecordingRenderer();
  const game = new M2D(headless ? null : displayCanvas(320, 180), {
    ...(headless ? { headless: true } : { width: 320, height: 180, renderer, devConsole: false, performanceStats: false }),
    worldWidth: 400, worldHeight: 300, seed: 1, layers: ['world', 'player', 'coin', 'trigger'], editMode
  });
  game.registerActor('Hero', Hero);
  game.registerActor('Coin', Coin);
  game.registerActor('Gate', Gate);
  game.registerActor('Entity', Entity);
  if (!headless) vi.spyOn(game.soundManager, 'playMusic').mockImplementation(() => {});
  game.sceneManager.addScene('rules', { fetch: async () => scene });
  // A level, not a UI scene: a headless game has no UI to switch to.
  game.sceneManager.addScene('menu', { fetch: async () => ({ version: SCENE_VERSION, type: 'level', name: 'menu', prefabs: {}, layers: [{ name: 'main', objects: [] }] }) });
  await game.sceneManager.switchTo('rules');
  game.setupCollisionHandlers();
  return { game, renderer, scene: game.sceneManager.getCurrentScene()! };
}

const collect = (game: M2D, id: string) => { const coin = game.sceneManager.getCurrentScene()!.entitiesById.get(id)!; game.entities.delete(coin); game.physics.remove(coin.body); };

describe('rules', () => {
  it('fire once on start, and when every object of a prefab is collected', async () => {
    const { game, scene } = await make(level({ rules: [
      { when: { event: 'start' }, then: [{ do: 'set', object: 'gate', property: 'started', value: true }] },
      { when: { event: 'collected', prefab: 'coin' }, then: [{ do: 'unseal', object: 'gate' }] }
    ] }));
    const gate = scene.entitiesById.get('gate') as Gate;
    game.step(1);
    expect(gate.started).toBe(true);
    expect(gate.sealed).toBe(true);
    expect(gate.active).toBe(false);
    collect(game, 'coin-1');
    game.step(1);
    expect(gate.sealed).toBe(false);
    expect(gate.active).toBe(true);
    game.destroy();
  });

  it('switch scene after a moment when the player enters an object, and game over on death', async () => {
    const { game, scene } = await make(level({ rules: [
      { when: { event: 'enter', object: 'gate' }, then: [{ do: 'switch', scene: 'menu', after: 0.5 }] },
      { when: { event: 'death', object: 'player' }, then: [{ do: 'gameOver' }] }
    ] }));
    const hero = scene.entitiesById.get('hero')!;
    const gate = scene.entitiesById.get('gate') as Gate;
    // Walk the hero onto the gate: the sensor contact is what the rule reads.
    hero.body.setPosition({ x: 300, y: 50 });
    game.step(3);
    expect(game.sceneManager.getCurrentScene()).toBe(scene);          // the timer is still running
    expect(gate._contacts.size + hero._contacts.size).toBeGreaterThan(0);
    game.step(Math.ceil(0.6 / game.time.fixedTimestep));
    await new Promise((r) => setTimeout(r, 0));
    expect(game.sceneManager.getCurrentScene()?.config.name).toBe('menu');
    game.destroy();

    const second = await make(level({ rules: [{ when: { event: 'death', object: 'player' }, then: [{ do: 'gameOver' }] }] }));
    second.scene.entitiesById.get('hero')!.getConstraint('health')!.takeDamage(99);
    second.game.step(1);
    expect(second.game.isGameOver).toBe(true);
    second.game.destroy();
  });

  it('end the game when the player enters a pit, and nothing ends it implicitly', async () => {
    const pit = {
      prefabs: { ...level().prefabs, pit: { actor: 'Trigger', physics: { bodyType: 'static', isSensor: true } } },
      layers: [{ name: 'main', objects: [
        ...level().layers[0]!.objects,
        { id: 'pit', prefab: 'pit', x: 200, y: 450, width: 4400, height: 400 }
      ] }]
    };
    // Far below the world with no pit: still playing, as the level says nothing about it.
    const plain = await make(level());
    plain.scene.entitiesById.get('hero')!.body.setPosition({ x: 50, y: 5000 });
    for (let i = 0; i < 3; i++) plain.game.step(1);
    expect(plain.game.isGameOver).toBe(false);
    plain.game.destroy();

    const { game, scene } = await make(level({ rules: [{ id: 'fell', when: { event: 'enter', object: 'pit' }, then: [{ do: 'gameOver' }] }] }, pit));
    scene.entitiesById.get('hero')!.body.setPosition({ x: -1000, y: 400 });
    for (let i = 0; i < 3 && !game.isGameOver; i++) game.step(1);
    expect(game.isGameOver).toBe(true);
    game.destroy();
  });

  it('what the rules did rewinds with a snapshot: a fired once-rule arms again, a heard emit is unheard', async () => {
    const { game, scene } = await make(level({
      counters: { alarms: {} },
      rules: [{ when: { event: 'emit', name: 'alarm' }, then: [{ do: 'count', counter: 'alarms', add: 1 }] }]
    }));
    game.step(2);
    const snapshot = game.snapshot();
    game.events.emit('alarm', {});
    game.step(2);
    expect(scene.counters!.get('alarms')).toBe(1);

    game.restore(snapshot);
    expect(scene.counters!.get('alarms')).toBe(0);
    // The abandoned timeline's alarm went with it: nothing left to hear...
    game.step(2);
    expect(scene.counters!.get('alarms')).toBe(0);
    // ...and the rearmed rule hears the next one as its first.
    game.events.emit('alarm', {});
    game.step(2);
    expect(scene.counters!.get('alarms')).toBe(1);
    game.destroy();
  });

  it('do not run in edit mode', async () => {
    const { game, scene } = await make(level({ rules: [{ when: { event: 'start' }, then: [{ do: 'set', object: 'gate', property: 'started', value: true }] }] }), { editMode: true });
    expect(scene.rules).toBeFalsy();
    scene.fixedUpdate(1 / 60);
    expect((scene.entitiesById.get('gate') as Gate).started).toBeUndefined();
    game.destroy();
  });
});

describe('rule chains, groups and the camera', () => {
  const kill = (scene: Scene, game: M2D, id: string) => { const entity = scene.entitiesById.get(id)!; entity.dead = true; game.entities.delete(entity); };

  it('fire after the rules they wait for, stop once the rules before them fire, and clear a group', async () => {
    const { game, scene } = await make(level({ rules: [
      { id: 'cleared', when: { event: 'death', objects: ['coin-1', 'lamp'] }, then: [{ do: 'set', object: 'gate', property: 'cleared', value: true }] },
      { when: { event: 'death', object: 'coin-1' }, after: ['cleared'], then: [{ do: 'unseal', object: 'gate' }] },
      { when: { event: 'death', object: 'coin-1' }, once: false, before: ['cleared'], then: [{ do: 'set', object: 'gate', property: 'waiting', value: true }] }
    ] }));
    const gate = scene.entitiesById.get('gate') as Gate;
    kill(scene, game, 'coin-1');
    game.step(1);
    expect(gate.waiting).toBe(true);
    expect(gate.cleared).toBeUndefined();
    expect(gate.sealed).toBe(true);
    kill(scene, game, 'lamp');
    gate.waiting = false;
    game.step(1);
    expect(gate.cleared).toBe(true);
    expect(gate.sealed).toBe(false);
    expect(gate.waiting).toBe(false);
    game.step(3);
    expect(gate.waiting).toBe(false);
    game.destroy();
  });

  it('leave an active trigger to the rules: touching one switches nothing by itself', async () => {
    const { game, scene } = await make(level({}, {
      prefabs: { ...level().prefabs, pad: { actor: 'Trigger', physics: { bodyType: 'static', isSensor: true } } },
      layers: [{ name: 'main', objects: [
        { id: 'hero', prefab: 'hero', x: 50, y: 50, width: 10, height: 10 },
        { id: 'pad', prefab: 'pad', x: 50, y: 50, width: 40, height: 40, properties: { active: true } }
      ] }]
    }));
    const switched = vi.spyOn(game.sceneManager, 'switchTo');
    expect(game.step(5)).toBe(5);
    expect(switched).not.toHaveBeenCalled();
    expect((scene.entitiesById.get('pad') as Trigger).onEnter).toBeUndefined();
    game.destroy();
  });

  it('move the camera\'s edges they name, keeping the rest', async () => {
    const { game } = await make(level({ camera: { bounds: { left: 0, top: 0, right: 200, bottom: 300 } }, rules: [
      { when: { event: 'start' }, then: [{ do: 'camera', right: 400 }] }
    ] }), { headless: false });
    game.step(1);
    expect((game.camera as Camera).bounds).toEqual({ left: 0, top: 0, right: 400, bottom: 300 });
    game.destroy();
  });

  it('leave the camera free past the edges no one has set', async () => {
    const { game } = await make(level({ rules: [
      { when: { event: 'start' }, then: [{ do: 'camera', right: 400 }] }
    ] }), { headless: false });
    game.step(1);
    const { camera } = game as M2D & { camera: Camera };
    camera.target = null;
    camera.x = 5000;
    camera.y = -5000;
    camera.clampToBounds();
    expect(camera.x).toBe(400 - camera.viewExtents().width / 2);
    expect(camera.y).toBe(-5000);
    camera.x = -5000;
    camera.clampToBounds();
    expect(camera.x).toBe(-5000);
    game.destroy();
  });

  it('refuse a repeated id, a chain to nowhere and a group member that is not placed', async () => {
    const { SceneLoader } = await import('../src/core/sceneLoader.ts');
    const loader = new SceneLoader(null);
    const start = { event: 'start' };
    expect(() => loader.load(level({ rules: [{ id: 'a', when: start, then: [] }, { id: 'a', when: start, then: [] }] }))).toThrow(/duplicate rule id 'a'/);
    expect(() => loader.load(level({ rules: [{ when: start, after: ['ghost'], then: [] }] }))).toThrow(/no rule with id 'ghost'/);
    expect(() => loader.load(level({ rules: [{ when: { event: 'death', objects: ['coin-1', 'coin-9'] }, then: [] }] }))).toThrow(/objects\[1\].*no placed object with id 'coin-9'/s);
  });
});

describe('the HUD', () => {
  it('builds its elements, binds a meter to the player\'s health, and shows a rule\'s notice', async () => {
    const { game, scene } = await make(level({ rules: [{ when: { event: 'collected', prefab: 'coin' }, then: [{ do: 'notice', text: 'ALL COINS', seconds: 1 }, { do: 'objective', text: 'Find the gate' }] }] }, {
      hud: [
        { type: 'text', id: 'objective', x: 20, y: 16, anchor: 'top-left', properties: { text: 'Collect the coins' } },
        { type: 'meter', id: 'health', x: 20, y: 40, anchor: 'top-left', width: 120, height: 10 },
        { type: 'notice', id: 'notice', x: 0, y: -60, anchor: 'center' },
        { type: 'minimap', id: 'map', x: -16, y: 16, anchor: 'top-right', size: 80, plot: { coin: '#ffd700' } }
      ]
    }), { headless: false });
    expect(scene.hud!.elements.size).toBe(4);
    const meter = scene.hud!.elements.get('health') as UIMeter;
    expect(meter.value()).toEqual({ current: 10, max: 10 });
    scene.entitiesById.get('hero')!.getConstraint('health')!.takeDamage(4);
    expect(meter.value()).toEqual({ current: 6, max: 10 });
    const notice = scene.hud!.elements.get('notice') as UIText;
    expect(notice.visible).toBe(false);
    collect(game, 'coin-1');
    game.step(1);
    expect(notice.visible).toBe(true);
    expect(notice.text).toBe('ALL COINS');
    expect((scene.hud!.elements.get('objective') as UIText).text).toBe('Find the gate');
    notice.update(2);
    expect(notice.visible).toBe(false);
    game.destroy();
  });

  it('takes a text\'s outline and spacing, a meter\'s low colour and a plot with a shape', async () => {
    const { game, scene } = await make(level({}, {
      hud: [
        { type: 'text', id: 'hint', x: -20, y: -16, anchor: 'bottom-right', properties: { text: 'X swings', letterSpacing: 2, outlineColor: 'rgba(0,0,0,0.5)', outlineWidth: 3 } },
        { type: 'meter', id: 'health', x: 20, y: 40, anchor: 'top-left', properties: { color: '#7fd4ff', low: '#ff5a4e', lowBelow: 0.5 } },
        { type: 'minimap', id: 'map', x: -16, y: 16, anchor: 'top-right', plot: { coin: { shape: 'ring', color: '#ffd700', size: 5 } } }
      ]
    }), { headless: false });
    const hint = scene.hud!.elements.get('hint') as UIText;
    expect(hint.letterSpacing).toBe(2);
    expect(hint.outlineColor).toBe('rgba(0,0,0,0.5)');
    const meter = scene.hud!.elements.get('health') as UIMeter;
    expect((meter.color as (k: number) => string)(0.6)).toBe('#7fd4ff');
    expect((meter.color as (k: number) => string)(0.4)).toBe('#ff5a4e');
    const map = scene.hud!.elements.get('map') as UIMinimap;
    expect(map.plot(scene.entitiesById.get('coin-1')!)).toEqual({ shape: 'ring', color: '#ffd700', size: 5 });
    game.destroy();
  });
});

describe('a 2D light block and collision layers', () => {
  it('draws the prefab\'s light at the body each frame, and files the body on its layer', async () => {
    const { game, renderer, scene } = await make(level(), { headless: false });
    const light = vi.spyOn(renderer!, 'drawLight');
    scene.drawWorld(1 / 60);
    expect(light).toHaveBeenCalledWith(expect.objectContaining({ x: 100, y: 190, radius: 120, color: '#ffc877', intensity: 0.8 }));
    const hero = scene.entitiesById.get('hero')!;
    expect(hero.body.collisionFilter.category).toBe(0x0002); // 'player', the second declared layer
    expect(hero.body.collisionFilter.mask).toBe(0x0001 | 0x0004 | 0x0008); // world, coin, trigger
    expect(scene.entitiesById.get('coin-1')!.body.collisionFilter.category).toBe(0x0004);
    game.destroy();
  });
});

describe('the lighting cycle', () => {
  it('blends numbers, colours and nested blocks', () => {
    expect(blendLook({ exposure: 1, sun: { intensity: 4 } }, { exposure: 3, sun: { intensity: 0 } }, 0.5)).toEqual({ exposure: 2, sun: { intensity: 2 } });
    expect(blendLook('#000000', '#ffffff', 0.5)).toBe('rgb(128, 128, 128)');
    expect(blendLook({ a: 1 }, { a: 1, b: 2 }, 0.5)).toEqual({ a: 1, b: 2 });
    const cycle: { states: CycleState[] } = { states: [{ lighting: { exposure: 1 } }, { lighting: { exposure: 2 } }] };
    expect(cycleLook(cycle, 0.5, { lighting: { ambient: '#fff' } }).lighting).toEqual({ ambient: '#fff', exposure: 1.5 });
    expect(cycleLook(cycle, 1.5, {}).lighting!.exposure).toBe(1.5);    // wraps from the last back to the first
    expect(advanceCycle({ phase: 0, target: 1, ease: 1, count: 2, period: 0 }, 100)).toBeCloseTo(1, 5);
    expect(advanceCycle({ phase: 1.5, target: 0, count: 2, period: 4 }, 1)).toBeCloseTo(0, 5);
  });

  it('eases toward a target a rule set, and re-applies the 2D ambient as it moves', async () => {
    const { game, renderer, scene } = await make(level({
      lighting: { ambient: '#000000' },
      cycle: { states: [{ name: 'day', lighting: { ambient: '#000000' } }, { name: 'night', lighting: { ambient: '#ffffff' } }], ease: 100 },
      rules: [{ when: { event: 'start' }, then: [{ do: 'cycle', target: 1 }] }]
    }), { headless: false });
    const ambient = vi.spyOn(renderer!, 'setAmbientLight');
    expect(scene.cycle!.phase).toBe(0);
    game.step(1);
    expect(scene.cycle!.target).toBe(1);
    scene.update(1);
    expect(scene.cycle!.phase).toBeCloseTo(1, 3);
    expect(ambient).toHaveBeenLastCalledWith(expect.stringMatching(/^(rgb\(255, 255, 255\)|#ffffff)$/));
    game.destroy();
  });
});
