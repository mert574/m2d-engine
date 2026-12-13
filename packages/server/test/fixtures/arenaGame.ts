// The shared half of the test game: what a browser client and the match
// both import. A floor, a vendor with one charm, and side-view players.
import { Entity } from 'm2d-engine';
import { InputSchema, defineIntents, reject, entity } from 'm2d-engine/net';
import { KeyboardControl, Health } from 'm2d-engine/constraints';
import type { ActorBody, ActorSprite, M2D, M2DOptions, SceneHooks } from 'm2d-engine';
import type { Rejection } from 'm2d-engine/net';

export const INPUT = new InputSchema({ keys: ['ArrowLeft', 'ArrowRight', 'Space'] });

/** A static body: the floor, and what a stressed match spawns. */
export class Platform extends Entity {
  override name = 'Platform';
}

/** A side-view avatar on the keyboard, with health: the engine's capabilities, no kit. */
export class Player extends Entity {
  override name = 'Player';
  constructor(body: ActorBody, sprite: ActorSprite, game: M2D) {
    super(body, sprite, game);
    this.addConstraint('health', new Health(this, { maxHealth: 100 }));
    this.addConstraint('control', new KeyboardControl(this, { acceleration: 3000, maxSpeed: 180, verticalMovement: false }));
  }
}

export class Vendor extends Entity {
  override name = 'Vendor';
  static override replicated = ['stock'];
  stock: number;
  constructor(body: ActorBody, sprite: ActorSprite, game: M2D) {
    super(body, sprite, game);
    this.stock = 1;
  }
}

export const intents = defineIntents({
  buy: {
    args: { vendor: entity<Vendor>({ actor: 'Vendor' }) },
    run(player, { vendor }): Rejection | void {
      if (vendor.stock <= 0) return reject('sold-out');
      vendor.stock -= 1;
      player.state.charms = ((player.state.charms as number | undefined) ?? 0) + 1;
      player.notify('bought', { left: vendor.stock });
    }
  }
});

export const SCENE = {
  version: 7, type: 'level', name: 'arena',
  world: { gravity: { x: 0, y: 900 } },
  prefabs: {
    floor: { actor: 'Platform', physics: { bodyType: 'static', friction: 0.6 } },
    vendor: { actor: 'Vendor', physics: { bodyType: 'static', isSensor: true } }
  },
  layers: [{ name: 'main', objects: [
    { id: 'floor', prefab: 'floor', x: 640, y: 700, width: 1280, height: 40 },
    { id: 'vendor', prefab: 'vendor', x: 640, y: 600, width: 32, height: 32 }
  ] }]
};

export const GAME_OPTIONS: M2DOptions = { worldWidth: 1280, worldHeight: 2000, seed: 3, choices: { car: { values: ['tourer', 'sprint', 'drift'], initial: 'tourer' } } };

/** Register everything, on the server's game or a client's. */
export function registerArena(game: M2D, hooks: SceneHooks = {}) {
  for (const actor of [Player, Platform, Vendor]) game.registerActor(actor.name, actor);
  game.sceneManager.addScene('arena', { fetch: async () => SCENE, ...hooks });
  game.registerIntents(intents);
}
