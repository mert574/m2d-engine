import type { GpuTimes, ProfiledFrame, ProfilerUnit, ProfileSnapshot } from './profiler.ts';

export interface AverageZone {
  name: string;
  /** Milliseconds a frame, the zones inside it included. */
  ms: number;
  calls: number;
  /** Slowest first. */
  inside: AverageZone[];
}

export interface AverageRow {
  table: string;
  name: string;
  value: number;
  count: number;
}

export interface ProfileAverages {
  frames: number;
  cpuMs: number;
  unaccountedMs: number;
  /** Slowest first. */
  zones: AverageZone[];
  /** By clock, over the frames it timed. */
  gpu: Record<string, { totalMs: number; spans: Record<string, number> } | 'unavailable'>;
  counters: Record<string, { unit: ProfilerUnit; value: number }>;
  gauges: Record<string, { unit: ProfilerUnit; value: number }>;
  rows: AverageRow[];
}

/** What a recorded frame costs on average. Null when no frame is recorded. */
export function averageProfile({ frames, sources }: ProfileSnapshot): ProfileAverages | null {
  if (!frames.length) return null;
  return {
    frames: frames.length,
    cpuMs: mean(frames, ({ cpuMs }) => cpuMs),
    unaccountedMs: mean(frames, ({ unaccountedMs }) => unaccountedMs),
    zones: averageZones(frames),
    gpu: Object.fromEntries([...new Set(frames.flatMap(({ gpu }) => Object.keys(gpu)))].map((clock) => [clock, averageGpu(frames, clock)])),
    counters: Object.fromEntries(Object.entries(sources.counters).map(([name, { unit }]) =>
      [name, { unit, value: mean(frames, ({ counters }) => counters[name] ?? 0) }])),
    gauges: Object.fromEntries(Object.entries(sources.gauges).map(([name, { unit }]) =>
      [name, { unit, value: mean(frames, ({ gauges }) => gauges[name] ?? 0) }])),
    rows: averageRows(frames)
  };
}

function averageZones(frames: readonly ProfiledFrame[]): AverageZone[] {
  const top: AverageZone[] = [];
  for (const { zones } of frames) {
    const siblingsAt = [top];
    for (const { name, ms, depth } of zones) {
      const siblings = siblingsAt[depth]!;
      let zone = siblings.find((each) => each.name === name);
      if (!zone) siblings.push(zone = { name, ms: 0, calls: 0, inside: [] });
      zone.ms += ms / frames.length;
      zone.calls += 1 / frames.length;
      siblingsAt[depth + 1] = zone.inside;
    }
  }
  sortSlowestFirst(top);
  return top;
}

function sortSlowestFirst(zones: AverageZone[]): void {
  zones.sort((a, b) => b.ms - a.ms);
  for (const { inside } of zones) sortSlowestFirst(inside);
}

function averageGpu(frames: readonly ProfiledFrame[], clock: string): ProfileAverages['gpu'][string] {
  const timed = frames.map(({ gpu }) => gpu[clock]).filter((times): times is GpuTimes => times !== undefined && times !== 'unavailable');
  if (!timed.length) return 'unavailable';
  const spans: Record<string, number> = {};
  for (const { name, ms } of timed.flatMap((times) => times.spans)) spans[name] = (spans[name] ?? 0) + ms / timed.length;
  return { totalMs: mean(timed, ({ totalMs }) => totalMs), spans };
}

function averageRows(frames: readonly ProfiledFrame[]): AverageRow[] {
  const rows = new Map<string, AverageRow>();
  for (const frame of frames) {
    for (const [table, used] of Object.entries(frame.tables)) {
      for (const { name, value, count } of used) {
        const key = `${table}\n${name}`;
        const row = rows.get(key) ?? { table, name, value: 0, count: 0 };
        row.value += value / frames.length;
        row.count += count / frames.length;
        rows.set(key, row);
      }
    }
  }
  return [...rows.values()];
}

function mean<T>(items: readonly T[], value: (item: T) => number): number {
  return items.reduce((sum, item) => sum + value(item), 0) / items.length;
}
