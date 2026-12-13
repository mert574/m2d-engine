import type { M2D } from 'm2d-engine';
import { registerEffects } from 'm2d-kit/effects';
import { Clip } from 'm2d-kit/actors';
import { Tree, Decor, Pond, Wanderer, Wisp, Lantern, Clearing, GroundDetail } from './groveActors.ts';
import { TreeLine } from './menuBackdrop.ts';
import { Npc } from 'm2d-kit/actors';

/**
 * Hollow Grove's definition: the cast, and nothing that shows it. The
 * grove's size is its scene's. `main.ts` boots a game from
 * this; the editor registers the same classes to materialize the grove
 * as it really looks. The Cinder Keep split (`iso/game.ts`) is the
 * precedent; see m2d.project.json.
 */

/** Register the cast, on a displayed game or the editor's. */
export function register(game: M2D): void {
  game.registerBackdropLayer('treeLine', () => new TreeLine());
  for (const [name, actor] of Object.entries({
    ObliquePlayer: Wanderer, Ghost: Wisp, Tree, Decor, Clip, Pond,
    Coin: Lantern, Clearing, Npc, GroundDetail
  })) game.registerActor(name, actor);
  // The shared effects the cast attaches in code, registered so a scene may retune them by slot.
  registerEffects(game);
}
