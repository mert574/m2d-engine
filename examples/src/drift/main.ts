/**
 * Salvage Run: a rotating top-down space flight.
 *
 * What this example demonstrates:
 *
 * - the camera's `followRotation`: the view turns with the ship so the nose
 *   is always up the screen, and `zoom` eases out with speed;
 * - `ThrustControl`: turn, thrust, reverse and a boost, driven from the
 *   tick's input snapshot;
 * - two star tile layers at different `parallax` depths under a rotating
 *   camera, and a nebula drawn in the background hook;
 * - projectiles through `Projectile` for the ship's and the drones' lasers;
 * - meteors that split through `game.createEntity` on death, drones on
 *   `Chase`, and a minimap of the whole field.
 *
 * The page boots the project (m2d.project.json); the field, its HUD,
 * camera and rules are scene data. The main menu is a scene too
 * (`scenes/mainMenu.json`): a ship's console down the right edge.
 */
import { bootProject, type M2D } from 'm2d-engine';
import { audioOption } from 'm2d-kit/audio';
import project from './m2d.project.json';
import * as definition from './game.ts';

declare global {
  interface Window { salvageRun?: { game: M2D } }
}

const game = await bootProject(document.getElementById('screen') as HTMLCanvasElement, {
  project,
  definition,
  scenes: import.meta.glob('./scenes/*.json', { import: 'default' }),
  // Vite's BASE_URL is '/' on the dev server and '/m2d-engine/examples/' in the build.
  basePath: import.meta.env.BASE_URL + 'drift/',
  setup(game) {
    game.settings!.addOption(audioOption(game));
  }
});
if (new URLSearchParams(location.search).has('debug')) window.salvageRun = { game };
