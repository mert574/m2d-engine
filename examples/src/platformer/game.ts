import type { M2D } from 'm2d-engine';
import { Chase } from 'm2d-engine/constraints';
import { registerEffects } from 'm2d-kit/effects';
import { registerKitScenery } from 'm2d-kit/scenery';
import {
  EmberPlayer, DuskPlatform, DuskMovingPlatform, GlowCoin, DuskBee, ValleyGate
} from './duskActors.ts';
import { ValleyBackdrop } from './valleyBackdrop.ts';
import { DuskValley } from './menuBackdrop.ts';

/**
 * Ember Valley's definition: the cast and the options its simulation
 * depends on, and nothing that shows them. See m2d.project.json.
 */

/** Register the cast, on a displayed game or the editor's. */
export function register(game: M2D): void {
  // The fireflies and the falling leaves.
  registerKitScenery(game);
  game.registerBackdropLayer('duskValley', () => new DuskValley());
  for (const [name, actor] of Object.entries({
    Player: EmberPlayer, Bee: DuskBee, Platform: DuskPlatform,
    MovingPlatform: DuskMovingPlatform, Coin: GlowCoin, ValleyGate, ValleyBackdrop
  })) game.registerActor(name, actor);
  // The shared effects the cast attaches in code, registered so a scene may retune them by slot.
  registerEffects(game);
  game.registerConstraint('Chase', Chase);
}
