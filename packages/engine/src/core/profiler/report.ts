import { summarize } from './summary.ts';
import type { GpuTimes, ProfiledFrame, ProfileSnapshot } from './profiler.ts';

const SLOWEST_ROWS = 10;
/** A line that would read 0.00 says nothing. */
const SMALLEST_SHOWN = 0.005;

interface ZoneCost {
  depth: number;
  ms: number;
  calls: number;
}

/** The recorded frames as lines to read. Every number but the frame's length is an average over them. */
export function profileReport({ frames, sources }: ProfileSnapshot): string[] {
  if (!frames.length) return [];
  const lengths = summarize(frames.flatMap(({ frameMs }) => frameMs ?? []));
  return [
    `${frames.length} ${frames.length === 1 ? 'frame' : 'frames'}${lengths ? `, ${ms(lengths.median)} long (median), ${ms(lengths.p95)} (95th percentile)` : ''}`,
    `CPU ${ms(mean(frames, ({ cpuMs }) => cpuMs))} a frame`,
    ...zoneLines(frames),
    ...clocksOf(frames).flatMap((clock) => gpuLines(frames, clock)),
    ...counterLines(frames, sources),
    ...rowLines(frames, sources)
  ];
}

function zoneLines(frames: readonly ProfiledFrame[]): string[] {
  const costs = new Map<string, ZoneCost>();
  for (const { zones } of frames) {
    const path: string[] = [];
    for (const zone of zones) {
      path.length = zone.depth;
      path.push(zone.name);
      const key = path.join('\n');
      const cost = costs.get(key) ?? { depth: zone.depth, ms: 0, calls: 0 };
      cost.ms += zone.ms / frames.length;
      cost.calls += 1 / frames.length;
      costs.set(key, cost);
    }
  }
  return slowestFirst(costs, '', 0).map(([key, { depth, ms: spent, calls }]) =>
    `${'  '.repeat(depth + 1)}${key.split('\n').at(-1)} ${ms(spent)}${times(calls)}`);
}

/** Siblings by cost, each followed by what is inside it. */
function slowestFirst(costs: ReadonlyMap<string, ZoneCost>, parent: string, depth: number): Array<[string, ZoneCost]> {
  return [...costs]
    .filter(([key, cost]) => cost.depth === depth && key.startsWith(parent) && cost.ms >= SMALLEST_SHOWN)
    .sort(([, a], [, b]) => b.ms - a.ms)
    .flatMap(([key, cost]) => [[key, cost] as [string, ZoneCost], ...slowestFirst(costs, `${key}\n`, depth + 1)]);
}

function clocksOf(frames: readonly ProfiledFrame[]): string[] {
  return [...new Set(frames.flatMap(({ gpu }) => Object.keys(gpu)))];
}

function gpuLines(frames: readonly ProfiledFrame[], clock: string): string[] {
  const timed = frames.map(({ gpu }) => gpu[clock]).filter((times): times is GpuTimes => times !== undefined && times !== 'unavailable');
  if (!timed.length) return [`GPU (${clock}) unavailable`];
  const spans = new Map<string, number>();
  for (const { name, ms: spent } of timed.flatMap((times) => times.spans)) {
    spans.set(name, (spans.get(name) ?? 0) + spent / timed.length);
  }
  return [
    `GPU (${clock}) ${ms(mean(timed, ({ totalMs }) => totalMs))} a frame`,
    ...largest([...spans]).map(([name, spent]) => `  ${name} ${ms(spent)}`)
  ];
}

function counterLines(frames: readonly ProfiledFrame[], { counters }: ProfileSnapshot['sources']): string[] {
  const averages = Object.entries(counters)
    .map(([name, { unit }]) => ({ name, unit, value: mean(frames, (frame) => frame.counters[name] ?? 0) }))
    .filter(({ value }) => value >= SMALLEST_SHOWN);
  if (!averages.length) return [];
  return ['Counts a frame', ...averages.map(({ name, unit, value }) => `  ${name} ${inUnit(value, unit)}`)];
}

function rowLines(frames: readonly ProfiledFrame[], { tables }: ProfileSnapshot['sources']): string[] {
  const costs = new Map<string, { ms: number; calls: number }>();
  for (const frame of frames) {
    for (const [table, rows] of Object.entries(frame.tables)) {
      if (tables[table]!.unit !== 'ms') continue;
      for (const { name, count, value } of rows) {
        const key = `${name}, ${table}`;
        const cost = costs.get(key) ?? { ms: 0, calls: 0 };
        cost.ms += value / frames.length;
        cost.calls += count / frames.length;
        costs.set(key, cost);
      }
    }
  }
  const slowest = largest([...costs].map(([name, { ms: spent }]) => [name, spent])).slice(0, SLOWEST_ROWS);
  if (!slowest.length) return [];
  return ['Slowest by name', ...slowest.map(([name, spent]) => `  ${name} ${ms(spent)}${times(costs.get(name)!.calls)}`)];
}

function largest(costs: Array<[name: string, ms: number]>): Array<[name: string, ms: number]> {
  return costs.filter(([, spent]) => spent >= SMALLEST_SHOWN).sort(([, a], [, b]) => b - a);
}

function mean<T>(items: readonly T[], value: (item: T) => number): number {
  return items.reduce((sum, item) => sum + value(item), 0) / items.length;
}

function inUnit(value: number, unit: string): string {
  if (unit === 'ms') return ms(value);
  if (unit === 'bytes') return `${(value / 1024).toFixed(1)} KB`;
  return rounded(value);
}

const ms = (value: number) => `${value.toFixed(2)} ms`;
const rounded = (value: number) => String(+value.toFixed(value < 10 ? 2 : 0));
const times = (calls: number) => +calls.toFixed(2) === 1 ? '' : ` (${rounded(calls)} calls)`;
