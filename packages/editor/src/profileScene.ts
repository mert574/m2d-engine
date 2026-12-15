import { averageProfile, frameHint, hintText, profileReport, profileTrace } from 'm2d-engine';
import type { FrameHint, M2D, ProfilerLevel, ProfileTrace } from 'm2d-engine';

export interface SceneProfile {
  level: ProfilerLevel;
  /** Frames averaged: those of the run that the recorder still holds. */
  frames: number;
  hint: (FrameHint & { text: string }) | null;
  /** What `prof_print` prints for those frames. */
  report: string[];
  /** The slowest actor and constraint classes, at level 2. */
  slowest: Array<{ name: string; table: string; ms: number; calls: number }>;
  trace?: ProfileTrace;
}

const SLOWEST = 15;

/**
 * Profile the game being played: settle for a moment, then record for
 * `seconds` from empty and read the frames as the overlay does. The
 * profiler's level is put back afterwards.
 */
export async function profilePlaying(game: M2D, { seconds, level, settle = 0.5, trace = false }: { seconds: number; level: ProfilerLevel; settle?: number; trace?: boolean }): Promise<SceneProfile> {
  const { profiler } = game;
  const before = profiler.level;
  try {
    await wait(settle);
    profiler.level = 0;
    profiler.level = level;
    await wait(seconds);
    profiler.freeze();
    const snapshot = profiler.snapshot();
    const hint = frameHint(snapshot.frames);
    const averages = averageProfile(snapshot);
    const slowest = (averages?.rows ?? [])
      .filter(({ table }) => snapshot.sources.tables[table]?.unit === 'ms')
      .sort((a, b) => b.value - a.value)
      .slice(0, SLOWEST)
      .map(({ name, table, value, count }) => ({ name, table, ms: round(value), calls: round(count) }));
    return {
      level,
      frames: snapshot.frames.length,
      hint: hint && { ...hint, text: hintText(hint) },
      report: profileReport(snapshot),
      slowest,
      ...(trace && { trace: profileTrace(snapshot) })
    };
  } finally {
    profiler.unfreeze();
    profiler.level = before;
  }
}

const wait = (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));
const round = (value: number) => +value.toFixed(3);
