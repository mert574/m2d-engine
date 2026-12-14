import { compareSamples, summarize } from 'm2d-engine';
import { metricsOf } from './results.ts';
import type { BenchResult } from './results.ts';

export interface Difference {
  scene: string;
  metric: string;
  /** Medians, in milliseconds. */
  before: number;
  after: number;
  /** Beyond what the repeats differ by themselves. */
  real: boolean;
}

/** What two results both measured, scene by scene. */
export function compareResults(before: BenchResult, after: BenchResult): Difference[] {
  refuseDifferentConditions(before, after);
  return Object.keys(before.scenes).filter((scene) => after.scenes[scene]).flatMap((scene) => {
    const now = metricsOf(after.scenes[scene]!);
    return [...metricsOf(before.scenes[scene]!)].filter(([metric]) => now.has(metric)).map(([metric, values]): Difference => ({
      scene, metric, before: summarize(values)!.median, after: summarize(now.get(metric)!)!.median, real: isReal(values, now.get(metric)!)
    }));
  });
}

/**
 * Larger than both spreads, and no repeat of one side among the other's.
 * A few repeats have a small spread by luck now and then; the second
 * condition keeps that from being news.
 */
function isReal(before: readonly number[], after: readonly number[]): boolean {
  const apart = Math.min(...after) > Math.max(...before) || Math.max(...after) < Math.min(...before);
  return apart && (compareSamples(before, after)?.real ?? false);
}

function refuseDifferentConditions(before: BenchResult, after: BenchResult): void {
  for (const part of ['machine', 'settings'] as const) {
    const [a, b] = [JSON.stringify(before[part]), JSON.stringify(after[part])];
    if (a !== b) throw new Error(`These were measured under different conditions, so their difference says nothing about the code:\n  ${a}\n  ${b}`);
  }
}

const SMALLEST_SHOWN = 0.05;

export function describeDifferences(before: BenchResult, after: BenchResult): string {
  const differences = compareResults(before, after);
  const repeats = Math.min(...[before, after].flatMap(({ scenes }) => Object.values(scenes).map((each) => each.length)));
  const lines = [`${before.commit} -> ${after.commit}, milliseconds a frame. A difference marked * is larger than the noise.`];
  if (repeats < 3) lines.push('Fewer than three repeats cannot tell a difference from noise, so nothing is marked.');
  let scene = '';
  for (const difference of differences) {
    if (Math.max(difference.before, difference.after) < SMALLEST_SHOWN) continue;
    if (difference.scene !== scene) lines.push('', scene = difference.scene);
    const change = difference.after - difference.before;
    const percent = difference.before > 0 ? ` (${signed(change / difference.before * 100, 1)}%)` : '';
    lines.push(`${difference.real ? '*' : ' '} ${difference.metric.padEnd(24)} ${difference.before.toFixed(3).padStart(8)} -> ${difference.after.toFixed(3).padStart(8)}  ${signed(change, 3)}${percent}`);
  }
  const real = differences.filter((each) => each.real).length;
  lines.push('', real ? `${real} of ${differences.length} measurements differ by more than the noise.` : 'No measurement differs by more than the noise.');
  return lines.join('\n');
}

const signed = (value: number, digits: number) => `${value < 0 ? '-' : '+'}${Math.abs(value).toFixed(digits)}`;
