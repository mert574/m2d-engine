// The shared half of a three-dimensional test game: a slab of ground, a
// crate that tumbles, and heroes that walk on both ground axes.
import { Entity } from 'm2d-engine';
import { InputSchema } from 'm2d-engine/net';
import type { M2D, M2DOptions, SceneHooks } from 'm2d-engine';

export const INPUT = new InputSchema({ keys: ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'], heading: true });

export class Ground extends Entity { override name = 'Ground'; }
export class Crate extends Entity { override name = 'Crate'; }
export class Hero extends Entity {
  override name = 'Hero';
  override fixedUpdate(dt: number) {
    super.fixedUpdate(dt);
    const input = this.input;
    // Relative to the view, as the yard's hero walks: at heading 0, down is +z and right is +x.
    const forward = { x: Math.sin(input.heading), z: Math.cos(input.heading) };
    const right = { x: forward.z, z: -forward.x };
    const along = input.axis('ArrowUp', 'ArrowDown');
    const across = input.axis('ArrowLeft', 'ArrowRight');
    this.body.setVelocity({
      x: (forward.x * along + right.x * across) * 1.5,
      y: this.body.velocity.y,
      z: (forward.z * along + right.z * across) * 1.5
    });
  }
}

export const SCENE = {
  version: 7, type: 'level', name: 'yard',
  world: { dimensions: 3, gravity: { x: 0, y: -9.81, z: 0 } },
  prefabs: {
    ground: { actor: 'Ground', physics: { bodyType: 'static' } },
    crate: { actor: 'Crate', physics: { bodyType: 'dynamic', friction: 0.5 } }
  },
  layers: [{ name: 'main', objects: [
    { id: 'floor', prefab: 'ground', x: 0, y: 0, z: 0, width: 20, height: 0.2, depth: 20 },
    // A step under one side of the crate, so it lands on an edge and topples.
    { id: 'step', prefab: 'ground', x: 0.6, y: 0.3, z: 0.2, width: 0.4, height: 0.4, depth: 0.4 },
    { id: 'crate-1', prefab: 'crate', x: 0.3, y: 3, z: 0.2, width: 0.4, height: 0.4, depth: 0.4 }
  ] }]
};

export const GAME_OPTIONS: M2DOptions = { dimensions: 3, worldWidth: 20, worldHeight: 20, seed: 5 };

/** Register everything, on the server's game or a client's. */
export function registerYard(game: M2D, hooks: SceneHooks = {}) {
  for (const actor of [Ground, Crate, Hero]) game.registerActor(actor.name, actor);
  game.sceneManager.addScene('yard', { fetch: async () => SCENE, ...hooks });
}
