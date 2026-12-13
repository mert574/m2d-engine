import type { M2D } from 'm2d-engine';
import { Clip } from 'm2d-kit/actors';
import { Ship, Meteor, Drone, Salvage, Gate, Sky } from './fieldActors.ts';
import { registerEffects } from 'm2d-kit/effects';
import { FieldWindow } from './menuBackdrop.ts';

/**
 * Salvage Run's definition: the cast, and nothing that shows it. The
 * field's size is its scene's. See m2d.project.json.
 */

/** Register the cast, on a displayed game or the editor's. */
export function register(game: M2D): void {
  game.registerBackdropLayer('fieldWindow', () => new FieldWindow());
  for (const [name, actor] of Object.entries({
    Ship, Meteor, Drone, Salvage, Gate, Clip, Sky
  })) game.registerActor(name, actor);
  // The shared effects the cast attaches in code, registered so a scene may retune them by slot.
  registerEffects(game);
}
