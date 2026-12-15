import { compareSamples, summarize } from './summary.ts';
import type { Comparison } from './summary.ts';
import type { ProfiledFrame, Profiler, ProfilerLevel } from './profiler.ts';
import type { CVarRegistry, CVarValue } from '../console/cvars.ts';
import type { GameSwitch } from '../m2d.ts';

/** What `measureCosts` needs of a game. */
export interface CostSubject {
  cvars: CVarRegistry;
  profiler: Profiler;
  renderer: { whenSwitched(): Promise<void> };
  renderSwitches: readonly GameSwitch[];
}

export interface CostOptions {
  /**
   * Draws `count` more frames and resolves once they are recorded. It may
   * answer with each frame's length, measured from outside, which then
   * becomes a measurement of its own.
   */
  play(count: number): Promise<readonly number[] | void>;
  /** Times each feature goes off and on again. At least 3, for a spread. Default 4. */
  rounds?: number;
  /** Frames measured each time. Default 20. */
  frames?: number;
  /** Frames skipped after each change, while it settles. Default 3. */
  settle?: number;
}

/** What one feature costs: the frame with it on, less the frame with it off, by measurement. */
export interface CostRow {
  /** The cvar that switches it: `r_resolution` for the pixels, `r_shadows` for the shadows at their level. */
  cvar: string;
  description: string;
  /** By measurement: `CPU`, `GPU (<clock>)`, and `frame` when the player measured frames. Null when it has too few samples. */
  costs: Record<string, Comparison | null>;
}

export interface CostTable {
  /** The measurements every row has. */
  measurements: string[];
  /** Clocks that could not time the GPU. Their rows read nothing. */
  untimed: string[];
  /** Largest first. */
  rows: CostRow[];
  /** Switches already off, which cost nothing now. */
  alreadyOff: string[];
}

const PROFILING: ProfilerLevel = 1;
/** Frames played after the last measured one, so late GPU answers arrive. */
const GPU_LATENESS = 6;

/**
 * Turns each rendering feature off and on again with the simulation paused,
 * and compares the frames. Every setting it touches is put back, after an
 * error too, and nothing is saved.
 */
export async function measureCosts(game: CostSubject, options: CostOptions): Promise<CostTable> {
  const { cvars, profiler } = game;
  const rounds = Math.max(3, options.rounds ?? 4);
  const frames = options.frames ?? 20;
  const settle = options.settle ?? 3;
  const touched = ['g_paused', 'r_resolution', 'r_shadows', ...game.renderSwitches.map(({ cvar }) => cvar)].filter((name) => cvars.has(name));
  const before = new Map<string, CVarValue>(touched.map((name) => [name, cvars.get(name)]));
  const level = profiler.level;
  const set = (name: string, value: CVarValue) => cvars.set(name, value, { save: false });

  const measure = async (): Promise<Sample> => {
    const first = profiler.frame + 1;
    const outside = await options.play(frames);
    return { first, last: profiler.frame, outside: outside ? [...outside] : [] };
  };
  const change = async (name: string, value: CVarValue) => {
    set(name, value);
    await game.renderer.whenSwitched();
    await options.play(settle);
  };

  try {
    profiler.level = Math.max(level, PROFILING) as ProfilerLevel;
    if (cvars.has('g_paused')) set('g_paused', true);
    await options.play(settle);

    const toggles: Array<{ cvar: string; description: string; on: CVarValue; off: CVarValue }> = [];
    const alreadyOff: string[] = [];
    for (const { cvar, description } of game.renderSwitches) {
      if (cvars.get(cvar) === true) toggles.push({ cvar, description, on: true, off: false });
      else alreadyOff.push(cvar);
    }
    if (cvars.has('r_shadows') && cvars.get('r_shadows') !== 'off') {
      const level = String(cvars.get('r_shadows'));
      toggles.push({ cvar: 'r_shadows', description: `Shadows: ${level} against off`, on: level, off: 'off' });
    }
    if (cvars.has('r_resolution')) {
      const full = String(cvars.get('r_resolution'));
      toggles.push({ cvar: 'r_resolution', description: `Filling pixels: ${full} against ${halfResolution(full)}`, on: full, off: halfResolution(full) });
    }

    const rows: CostRow[] = [];
    const untimed = new Set<string>();
    for (const toggle of toggles) {
      const samples: Record<'on' | 'off', Sample[]> = { on: [], off: [] };
      for (let round = 0; round < rounds; round++) {
        samples.on.push(await measure());
        await change(toggle.cvar, toggle.off);
        samples.off.push(await measure());
        await change(toggle.cvar, toggle.on);
      }
      await options.play(GPU_LATENESS);
      const recorded = profiler.snapshot().frames;
      const on = samples.on.map((sample) => measurementsOf(sample, recorded, untimed));
      const off = samples.off.map((sample) => measurementsOf(sample, recorded, untimed));
      const names = [...new Set(on.flatMap((each) => Object.keys(each)))];
      rows.push({
        cvar: toggle.cvar,
        description: toggle.description,
        costs: Object.fromEntries(names.map((name) => [name, compareSamples(valuesOf(off, name), valuesOf(on, name))]))
      });
    }
    rows.sort((a, b) => largest(b) - largest(a));
    const measurements = [...new Set(rows.flatMap(({ costs }) => Object.keys(costs)))];
    return { measurements, untimed: [...untimed], rows, alreadyOff };
  } finally {
    for (const [name, value] of before) {
      try { set(name, value); } catch { /* a cvar that refuses its own old value keeps the new one */ }
    }
    profiler.level = level;
  }
}

/** The render resolution with half the pixels on each axis. */
export function halfResolution(value: string): string {
  const size = /^(\d+)x(\d+)$/.exec(value);
  if (size) return `${Math.max(1, Math.round(Number(size[1]) / 2))}x${Math.max(1, Math.round(Number(size[2]) / 2))}`;
  const scale = value === 'native' ? 1 : Number(value);
  return String(scale / 2);
}

interface Sample {
  first: number;
  last: number;
  outside: number[];
}

/** One sample's medians, by measurement. */
function measurementsOf({ first, last, outside }: Sample, recorded: readonly ProfiledFrame[], untimed: Set<string>): Record<string, number> {
  const frames = recorded.filter(({ frame, truncated }) => frame >= first && frame <= last && !truncated);
  const values: Record<string, number[]> = { CPU: frames.map(({ cpuMs }) => cpuMs) };
  for (const { gpu } of frames) {
    for (const [clock, times] of Object.entries(gpu)) {
      if (times === 'unavailable') untimed.add(clock);
      else (values[`GPU (${clock})`] ??= []).push(times.totalMs);
    }
  }
  if (outside.length) values.frame = outside;
  return Object.fromEntries(Object.entries(values)
    .filter(([, list]) => list.length)
    .map(([name, list]) => [name, summarize(list)!.median]));
}

function valuesOf(samples: ReadonlyArray<Record<string, number>>, name: string): number[] {
  return samples.flatMap((sample) => sample[name] === undefined ? [] : [sample[name]!]);
}

function largest({ costs }: CostRow): number {
  return Math.max(0, ...Object.values(costs).map((comparison) => comparison?.difference ?? 0));
}

/** The table as console lines. */
export function costReport({ measurements, untimed, rows, alreadyOff }: CostTable): string[] {
  const width = Math.max(12, ...rows.map(({ cvar }) => cvar.length));
  const cell = (comparison: Comparison | null | undefined) => {
    if (!comparison) return '        --';
    const text = `${comparison.difference >= 0 ? '+' : ''}${comparison.difference.toFixed(2)}`;
    return `${text.padStart(8)}${comparison.real ? ' *' : '  '}`;
  };
  return [
    'What each feature adds to a frame, in milliseconds: on less off. * is larger than the noise.',
    `${'feature'.padEnd(width)} ${measurements.map((name) => name.padStart(10)).join(' ')}`,
    ...rows.map(({ cvar, costs }) => `${cvar.padEnd(width)} ${measurements.map((name) => cell(costs[name])).join(' ')}`),
    'Features share work, so the rows do not add up to the frame.',
    ...(untimed.length ? [`No GPU time on ${untimed.join(', ')}: this browser cannot measure it.`] : []),
    ...(alreadyOff.length ? [`Off already, so not measured: ${alreadyOff.join(', ')}.`] : [])
  ];
}
