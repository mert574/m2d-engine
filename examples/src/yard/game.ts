import type { M2D, M2DOptions } from 'm2d-engine';
import { Hero, Ground, Crate } from './actors.ts';
import { YardAfternoon } from './menuBackdrop.ts';
import { registerKitScenery } from 'm2d-kit/scenery';
import { registerKitAi } from 'm2d-kit/ai';

/**
 * The yard's definition: the cast and the options its simulation depends
 * on, and nothing that shows them. See m2d.project.json.
 */

/** M2D options the yard's simulation depends on. It is a 3D game. */
export const GAME: M2DOptions = { dimensions: 3 };

/** Register the cast and the menu's painting, on a displayed game or the editor's. */
export function register(game: M2D): void {
  // The wind, and the lot's motes and chimney smoke.
  registerKitScenery(game);
  // The court's NPCs: the behaviour ladder their prefabs declare.
  registerKitAi(game);
  for (const [name, actor] of Object.entries({ Hero, Ground, Crate })) {
    game.registerActor(name, actor);
  }
  game.registerBackdropLayer('yardAfternoon', () => new YardAfternoon());
}
