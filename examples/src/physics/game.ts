import type { M2D } from 'm2d-engine';
import { AmberBall, WoodCrate, Housing, Girder, Peg, Spout } from './machineActors.ts';
import { WorkshopBackdrop } from './workshopBackdrop.ts';
import { GaltonBoard } from './menuBackdrop.ts';
import { GravityDial } from 'm2d-kit/actors';

/**
 * The playground's definition: the cast the workshop places, and nothing
 * that shows it. See m2d.project.json.
 *
 * Grabbing, flinging and removing a body are the engine's `Grabbable`,
 * attached by the ball and crate prefabs; the gravity the pointer used to
 * scroll is a counter the scene's action rules turn.
 */

/** Register the cast, on a displayed game or the editor's. */
export function register(game: M2D): void {
  game.registerBackdropLayer('galtonBoard', () => new GaltonBoard());
  for (const [name, actor] of Object.entries({
    Ball: AmberBall, Box: WoodCrate, Housing, Girder, Peg, Spout, WorkshopBackdrop
  })) game.registerActor(name, actor);
  // The world's gravity follows the counter the action rules turn.
  game.registerActor('GravityDial', GravityDial, { origin: 'kit' });
}
