import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Entity } from '../../../src/core/entity.ts';
import { M2D } from '../../../src/core/m2d.ts';
import { initPhysics } from '../../../src/core/physics/index.ts';
import { SCENE_VERSION } from '../../../src/core/sceneLoader.ts';
import { SpriteSheet } from '../../../src/core/spriteSheet.ts';
import { displayCanvas, installWindowStub, stubDocumentListeners } from '../../../src/testing/environment.ts';
import { makeTileSheet } from '../../helpers/fixtures.ts';

/** `measureCosts` on a real game: the feature made expensive on purpose is the one it names first. */

const W = 96, H = 72;
const SLOW_SPRITE_MS = 0.15;
let game: M2D | null = null;

beforeAll(async () => {
  stubDocumentListeners();
  globalThis.requestAnimationFrame = () => 0;
  await initPhysics();
});
beforeEach(() => installWindowStub());
afterEach(() => { game?.destroy(); game = null; });

describe('measuring what each feature costs a game', () => {
  it('names the expensive feature first and leaves every setting as it was', async () => {
    game = new M2D(displayCanvas(W, H), { width: W, height: H, performanceStats: false });
    const played = game;
    played.registerActor('Actor', class extends Entity {});
    played.sceneManager.addScene('level', { fetch: async () => ({
      version: SCENE_VERSION, type: 'level', name: 'level', world: { lighting: { ambient: '#808080' } }, layers: [{ name: 'main', objects: [] }]
    }) });
    await played.sceneManager.switchTo('level');
    const sheet = new SpriteSheet(makeTileSheet(), 16, 16, played);
    sheet.define('tile', 0, 0);
    played.layers.addLayer('ground', played.layers.constructLayer(sheet, 4, 4, 16, { anim: 'tile' }), { zIndex: -1 });

    const drawSprite = played.renderer.drawSprite.bind(played.renderer);
    played.renderer.drawSprite = (options) => {
      const until = performance.now() + SLOW_SPRITE_MS;
      while (performance.now() < until);
      drawSprite(options);
    };
    // Mesa's llvmpipe times a query on the CPU's clock, so its GPU column would count the wait above.
    const reportGpuTimes = played.renderer.reportGpuTimes.bind(played.renderer);
    played.renderer.reportGpuTimes = (frame) => reportGpuTimes(frame, 'unavailable');
    played.lastTime = 1000;
    const settings = played.renderSwitches.map(({ cvar }) => played.cvars.get(cvar));

    const table = await played.measureCosts({
      rounds: 3, frames: 8,
      play: async (count) => {
        for (let i = 0; i < count; i++) played.update(played.lastTime + 1000 / 60);
      }
    });

    expect(table.rows[0]).toMatchObject({ cvar: 'r_dbg_tile_layers', costs: { CPU: { real: true } } });
    expect(table.rows[0]!.costs.CPU!.difference).toBeGreaterThan(16 * SLOW_SPRITE_MS * 0.8);
    expect(played.renderSwitches.map(({ cvar }) => played.cvars.get(cvar))).toEqual(settings);
    expect([played.paused, played.profiler.level]).toEqual([false, 0]);
  });
});
