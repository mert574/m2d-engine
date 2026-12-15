import { averageProfile } from './averages.ts';
import { summarize } from './summary.ts';
import type { AverageZone, ProfileAverages } from './averages.ts';
import type { ProfilerUnit, ProfileSnapshot } from './profiler.ts';

const SLOWEST_ROWS = 10;
/** A line that would read 0.00 says nothing. */
const SMALLEST_SHOWN = 0.005;

/** The recorded frames as lines to read. Every number but the frame's length is an average over them. */
export function profileReport(snapshot: ProfileSnapshot): string[] {
  const averages = averageProfile(snapshot);
  if (!averages) return [];
  const { frames } = averages;
  const lengths = summarize(snapshot.frames.flatMap(({ frameMs }) => frameMs ?? []));
  return [
    `${frames} ${frames === 1 ? 'frame' : 'frames'}${lengths ? `, ${ms(lengths.median)} long (median), ${ms(lengths.p95)} (95th percentile)` : ''}`,
    `CPU ${ms(averages.cpuMs)} a frame`,
    ...zoneLines(averages.zones, '  '),
    ...Object.entries(averages.gpu).flatMap(([clock, times]) => gpuLines(clock, times)),
    ...counterLines(averages),
    ...gaugeLines(averages),
    ...rowLines(averages, snapshot.sources)
  ];
}

function zoneLines(zones: readonly AverageZone[], indent: string): string[] {
  return zones.filter((zone) => zone.ms >= SMALLEST_SHOWN).flatMap((zone) => [
    `${indent}${zone.name} ${ms(zone.ms)}${times(zone.calls)}`,
    ...zoneLines(zone.inside, `${indent}  `)
  ]);
}

function gpuLines(clock: string, gpu: ProfileAverages['gpu'][string]): string[] {
  if (gpu === 'unavailable') return [`GPU (${clock}) unavailable`];
  const spans = Object.entries(gpu.spans).filter(([, spent]) => spent >= SMALLEST_SHOWN).sort(([, a], [, b]) => b - a);
  return [`GPU (${clock}) ${ms(gpu.totalMs)} a frame`, ...spans.map(([name, spent]) => `  ${name} ${ms(spent)}`)];
}

function counterLines({ counters }: ProfileAverages): string[] {
  const moved = Object.entries(counters).filter(([, { value }]) => value >= SMALLEST_SHOWN);
  return moved.length ? ['Counts a frame', ...moved.map(([name, { unit, value }]) => `  ${name} ${inUnit(value, unit)}`)] : [];
}

function gaugeLines({ gauges }: ProfileAverages): string[] {
  const read = Object.entries(gauges);
  return read.length ? ['Levels', ...read.map(([name, { unit, value }]) => `  ${name} ${inUnit(value, unit)}`)] : [];
}

function rowLines({ rows }: ProfileAverages, { tables }: ProfileSnapshot['sources']): string[] {
  const slowest = rows
    .filter(({ table, value }) => tables[table]!.unit === 'ms' && value >= SMALLEST_SHOWN)
    .sort((a, b) => b.value - a.value)
    .slice(0, SLOWEST_ROWS);
  return slowest.length ? ['Slowest by name', ...slowest.map(({ table, name, value, count }) => `  ${name}, ${table} ${ms(value)}${times(count)}`)] : [];
}

function inUnit(value: number, unit: ProfilerUnit): string {
  if (unit === 'ms') return ms(value);
  if (unit === 'bytes') return `${(value / 1024).toFixed(1)} KB`;
  return rounded(value);
}

const ms = (value: number) => `${value.toFixed(2)} ms`;
const rounded = (value: number) => String(+value.toFixed(value < 10 ? 2 : 0));
const times = (calls: number) => +calls.toFixed(2) === 1 ? '' : ` (${rounded(calls)} calls)`;
