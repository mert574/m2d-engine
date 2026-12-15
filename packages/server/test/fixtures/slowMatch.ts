import { defineMatch } from 'm2d-server';
import { Constraint } from 'm2d-engine';
import { INPUT, GAME_OPTIONS, registerArena } from './arenaGame.ts';

/** Spends a millisecond of every tick, for the profiler to find; in the match called 'late', longer than a tick. */
let spendMs = 1;
class Sluggish extends Constraint {
  override fixedUpdate() {
    const until = performance.now() + spendMs;
    while (performance.now() < until) { /* busy */ }
  }
}

export default defineMatch({
  input: INPUT,
  game: GAME_OPTIONS,
  async setup(game, { matchId }) {
    if (matchId === 'late') spendMs = 25;
    registerArena(game);
    game.registerConstraint('Sluggish', Sluggish);
    await game.sceneManager.switchTo('arena');
  },
  join(game, player) {
    player.avatar = game.spawn({ type: 'Player', x: 400, y: 640, width: 32, height: 48, physics: { bodyType: 'dynamic' }, playerId: player.id });
    player.avatar.addConstraint('slow', new Sluggish(player.avatar));
  }
});
