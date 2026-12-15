import { averageProfile, costReport, summarize } from 'm2d-engine';
import type { CostTable, ProfileAverages, ProfileSnapshot } from 'm2d-engine';
import type { FrameSample, GraphicsAdapters } from './page.ts';

/** One visit to a scene. */
export interface Repeat {
  /** Timed around the page's frame callback with the recorder off: medians. */
  outside: FrameSample;
  /** Null for an engine from before the recorder. */
  recorded: ProfileAverages | null;
}

export interface Machine extends GraphicsAdapters {
  platform: string;
  cpu: string;
  browser: string;
}

export interface BenchResult {
  version: 1;
  /** What was measured: a commit, with `+` when the folder had changes on top. */
  commit: string;
  date: string;
  machine: Machine;
  settings: { width: number; height: number; scale: number; frames: number };
  scenes: Record<string, Repeat[]>;
}

/** What each rendering feature costs each scene, from `--costs`. */
export interface CostResult extends Omit<BenchResult, 'scenes'> {
  costs: Record<string, CostTable>;
}

export function describeCosts({ commit, machine, settings, costs }: CostResult): string {
  return [
    `${commit} on ${machine.cpu}, ${machine.webgpu} / ${machine.webgl}, ${machine.browser}, ${settings.width}x${settings.height}@${settings.scale}`,
    ...Object.entries(costs).flatMap(([scene, table]) => ['', scene, ...costReport(table).map((line) => `  ${line}`)])
  ].join('\n');
}

export function repeatOf(samples: readonly FrameSample[], snapshot: ProfileSnapshot | null): Repeat {
  return {
    outside: { cpuMs: median(samples.map(({ cpuMs }) => cpuMs)), frameMs: median(samples.map(({ frameMs }) => frameMs)) },
    recorded: snapshot && averageProfile(snapshot)
  };
}

/** A renderer that draws on the CPU measures something else. */
export function isSoftware(adapter: string): boolean {
  return /swiftshader|llvmpipe|lavapipe|software|basic render/i.test(adapter);
}

/** One number from each repeat, by what it measures. A measurement some repeat lacks is left out. */
export function metricsOf(repeats: readonly Repeat[]): Map<string, number[]> {
  const metrics = new Map<string, number[]>();
  for (const { outside, recorded } of repeats) {
    const measured: Record<string, number> = { 'frame (recorder off)': outside.frameMs, 'CPU (recorder off)': outside.cpuMs };
    if (recorded) {
      measured['CPU (recorded)'] = recorded.cpuMs;
      for (const [clock, gpu] of Object.entries(recorded.gpu)) if (gpu !== 'unavailable') measured[`GPU (${clock})`] = gpu.totalMs;
      for (const { name, ms } of recorded.zones) measured[`zone: ${name}`] = ms;
    }
    for (const [name, value] of Object.entries(measured)) metrics.set(name, [...metrics.get(name) ?? [], value]);
  }
  return new Map([...metrics].filter(([, values]) => values.length === repeats.length));
}

const SMALLEST_SHOWN = 0.05;

export function describeResult(result: BenchResult): string {
  const { machine, settings } = result;
  const lines = [
    `${result.commit} on ${machine.cpu}, ${machine.webgpu} / ${machine.webgl}, ${machine.browser}, ${settings.width}x${settings.height}@${settings.scale}`,
    'Milliseconds a frame: the median of the repeats, and how far they spread.'
  ];
  for (const [scene, repeats] of Object.entries(result.scenes)) {
    lines.push('', `${scene}, ${repeats.length} repeats`);
    for (const [name, values] of metricsOf(repeats)) {
      const { median: middle, spread } = summarize(values)!;
      if (middle >= SMALLEST_SHOWN) lines.push(`  ${name.padEnd(24)} ${middle.toFixed(3).padStart(8)}  ±${spread.toFixed(3)}`);
    }
    const unaccounted = repeats.flatMap(({ recorded }) => recorded ? recorded.unaccountedMs / recorded.cpuMs : []);
    if (unaccounted.length) lines.push(`  ${'CPU in no zone'.padEnd(24)} ${(median(unaccounted) * 100).toFixed(1).padStart(7)}%`);
  }
  return lines.join('\n');
}

function median(values: readonly number[]): number {
  return summarize(values)!.median;
}
