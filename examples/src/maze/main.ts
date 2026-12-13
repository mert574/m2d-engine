/**
 * Hedgerow Court: a hedge-maze garden in three courts, and the engine's
 * single-screen perspective.
 *
 * The page boots the project (m2d.project.json). Each garden is a scene
 * file the editor opens: the hedges, the fountain and the flower beds as
 * placed things, the lawn and the sky as scenery, the morning light and
 * the warm grade as the scene's lighting and post, and the titles,
 * tending and the walk to the next court as rules.
 *
 * Each court is exactly one screen; the camera's `rooms` mode holds it
 * there and glides to the next court as the gardener walks through a
 * gate. Movement is the engine's `GlideControl`: one press and the
 * gardener keeps walking, with buffered, forgiving turns. The main menu is a scene too
 * (`scenes/mainMenu.json`): a garden sign.
 */
import { bootProject, type M2D } from 'm2d-engine';
import { audioOption } from 'm2d-kit/audio';
import project from './m2d.project.json';
import * as definition from './game.ts';

declare global {
  interface Window { hedgerowCourt?: { game: M2D } }
}

const game = await bootProject(document.getElementById('screen') as HTMLCanvasElement, {
  project,
  definition,
  scenes: import.meta.glob('./scenes/*.json', { import: 'default' }),
  // Vite's BASE_URL is '/' on the dev server and '/m2d-engine/examples/' in the build.
  basePath: import.meta.env.BASE_URL + 'maze/',
  setup(game) {
    game.settings!.addOption(audioOption(game));
  }
});

// `?debug` exposes the engine for poking at from the console or a harness.
if (new URLSearchParams(location.search).has('debug')) window.hedgerowCourt = { game };
