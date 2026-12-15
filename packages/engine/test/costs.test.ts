import { describe, expect, it } from 'vitest';
import { CVarRegistry } from '../src/core/console/cvars.ts';
import { Profiler } from '../src/core/profiler/profiler.ts';
import { costReport, halfResolution, measureCosts } from '../src/core/profiler/costs.ts';
import type { CVarStorage } from '../src/core/console/cvars.ts';
import type { CostSubject } from '../src/core/profiler/costs.ts';

/** A game whose frames cost exactly what its switched-on features add, on a clock that moves only by that. */
function scriptedGame({ costs, gpu = 'webgl2', fullPixels = 1 }: { costs: Record<string, number>; gpu?: string | null; fullPixels?: number }) {
  const saved = new Map<string, string>();
  const storage: CVarStorage = {
    getItem: (key) => saved.get(key) ?? null,
    setItem: (key, value) => { saved.set(key, value); },
    removeItem: (key) => { saved.delete(key); }
  };
  const cvars = new CVarRegistry({ storage, saveId: 'test' });
  for (const name of Object.keys(costs)) cvars.register(name, { type: 'boolean', default: true, persist: name === 'r_bloom' });
  cvars.register('r_resolution', { type: 'string', default: 'native', persist: true });
  cvars.register('g_paused', { type: 'boolean', default: false });
  let now = 0;
  const profiler = new Profiler({ frames: 300 });
  profiler.clock = () => now;
  const ticks: boolean[] = [];
  const game: CostSubject & { saved: Map<string, string>; ticks: boolean[] } = {
    cvars, profiler, saved, ticks,
    renderer: { whenSwitched: () => Promise.resolve() },
    renderSwitches: Object.keys(costs).map((cvar) => ({ cvar, description: cvar, takes: [] }))
  };
  const play = async (count: number) => {
    for (let i = 0; i < count; i++) {
      ticks.push(cvars.get('g_paused') === true);
      profiler.beginFrame();
      const pixels = cvars.get('r_resolution') === 'native' ? fullPixels : 0;
      const cost = 1 + pixels + Object.entries(costs).reduce((sum, [name, ms]) => sum + (cvars.get(name) === true ? ms : 0), 0);
      now += cost * (1 + 0.01 * (i % 3));
      profiler.endFrame();
      if (gpu) profiler.addGpuFrame({ frame: profiler.frame, clock: gpu, times: { totalMs: cost / 2, spans: [] } });
      else profiler.addGpuFrame({ frame: profiler.frame, clock: 'webgl2', times: 'unavailable' });
    }
  };
  return { game, play };
}

const cost = (table: Awaited<ReturnType<typeof measureCosts>>, cvar: string, measurement: string) =>
  table.rows.find((row) => row.cvar === cvar)!.costs[measurement];

describe('what each feature costs', () => {
  it('ranks the most expensive feature first, and finds no cost in one the scene does not use', async () => {
    const { game, play } = scriptedGame({ costs: { r_dbg_text: 0.5, r_dbg_bloom: 4, r_dbg_particles: 0 } });
    const table = await measureCosts(game, { play, rounds: 3, frames: 6 });
    expect(table.rows[0]!.cvar).toBe('r_dbg_bloom');
    expect(cost(table, 'r_dbg_bloom', 'CPU')).toMatchObject({ difference: expect.closeTo(4, 1) as number, real: true });
    expect(cost(table, 'r_dbg_bloom', 'GPU (webgl2)')).toMatchObject({ difference: expect.closeTo(2, 1) as number, real: true });
    expect(cost(table, 'r_dbg_text', 'CPU')).toMatchObject({ real: true });
    expect(cost(table, 'r_dbg_particles', 'CPU')).toMatchObject({ real: false });
  });

  it('prices the pixels by halving the render resolution', async () => {
    const { game, play } = scriptedGame({ costs: { r_dbg_text: 0.2 }, fullPixels: 3 });
    const table = await measureCosts(game, { play, rounds: 3, frames: 6 });
    expect(table.rows[0]).toMatchObject({ cvar: 'r_resolution', description: 'Filling pixels: native against 0.5' });
    expect(cost(table, 'r_resolution', 'CPU')!.difference).toBeCloseTo(3, 1);
  });

  it('pauses the game while it measures and puts back every setting, saving nothing', async () => {
    const { game, play } = scriptedGame({ costs: { r_dbg_text: 1, r_bloom: 1 } });
    game.cvars.set('r_resolution', '0.75');
    const saved = new Map(game.saved);
    game.profiler.level = 0;
    await measureCosts(game, { play, rounds: 3, frames: 4 });
    expect(game.ticks.every((paused) => paused)).toBe(true);
    expect(['r_dbg_text', 'r_bloom', 'r_resolution', 'g_paused'].map((name) => game.cvars.get(name))).toEqual([true, true, '0.75', false]);
    expect(game.profiler.level).toBe(0);
    expect(game.saved).toEqual(saved);
  });

  it('puts every setting back after an error too', async () => {
    const { game, play } = scriptedGame({ costs: { r_dbg_text: 1, r_bloom: 1 } });
    let frames = 0;
    const failing = async (count: number) => {
      frames += count;
      if (frames > 40) throw new Error('the page went away');
      await play(count);
    };
    await expect(measureCosts(game, { play: failing, rounds: 3, frames: 4 })).rejects.toThrow('the page went away');
    expect(['r_dbg_text', 'r_bloom', 'r_resolution', 'g_paused'].map((name) => game.cvars.get(name))).toEqual([true, true, 'native', false]);
    expect(game.saved.size).toBe(0);
  });

  it('leaves out a feature the player has already turned off', async () => {
    const { game, play } = scriptedGame({ costs: { r_dbg_text: 1, r_bloom: 1 } });
    game.cvars.set('r_bloom', false, { save: false });
    const table = await measureCosts(game, { play, rounds: 3, frames: 4 });
    expect(table.alreadyOff).toEqual(['r_bloom']);
    expect(table.rows.map(({ cvar }) => cvar)).not.toContain('r_bloom');
    expect(game.cvars.get('r_bloom')).toBe(false);
  });

  it('says when the GPU cannot be timed, and prices nothing on it', async () => {
    const { game, play } = scriptedGame({ costs: { r_dbg_text: 1 }, gpu: null });
    const table = await measureCosts(game, { play, rounds: 3, frames: 4 });
    expect(table.untimed).toEqual(['webgl2']);
    expect(table.measurements).toEqual(['CPU']);
    expect(costReport(table).join('\n')).toContain('No GPU time on webgl2');
  });

  it('measures the frames its player times from outside', async () => {
    const { game, play } = scriptedGame({ costs: { r_dbg_text: 2 } });
    const timed = async (count: number) => {
      await play(count);
      return Array.from({ length: count }, () => (game.cvars.get('r_dbg_text') ? 9 : 5));
    };
    const table = await measureCosts(game, { play: timed, rounds: 3, frames: 4 });
    expect(cost(table, 'r_dbg_text', 'frame')).toMatchObject({ difference: 4 });
  });

  it('prices the shadows at their level against none, and leaves them at that level', async () => {
    const { game, play } = scriptedGame({ costs: { r_dbg_text: 0.2 } });
    game.cvars.register('r_shadows', { type: 'string', choices: ['off', 'low', 'medium', 'high'], default: 'medium', persist: true });
    const table = await measureCosts(game, { play, rounds: 3, frames: 4 });
    expect(table.rows.find(({ cvar }) => cvar === 'r_shadows')).toMatchObject({ description: 'Shadows: medium against off' });
    expect(game.cvars.get('r_shadows')).toBe('medium');
    expect(game.saved.size).toBe(0);
  });

  it('halves each kind of resolution', () => {
    expect(['native', '0.5', '960x540'].map(halfResolution)).toEqual(['0.5', '0.25', '480x270']);
  });
});
