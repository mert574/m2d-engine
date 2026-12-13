import type { M2D } from 'm2d-engine';
import { Hero } from './hero.ts';

/**
 * The game's definition: the cast, and nothing that shows it. The page
 * boots from it, the editor runs it, and a headless game could too.
 */
export function register(game: M2D): void {
  game.registerActor('Hero', Hero);
}
