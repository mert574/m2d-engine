import type { GpuMemory } from '../gpuMemory.ts';
import type { GpuTimes } from '../../profiler/profiler.ts';

/** Passes a frame can time: a bake, every shadow map and several views are under half of it. */
const MAX_PASSES = 512;
const STAMP_BYTES = 8;

interface Queries {
  set: GPUQuerySet;
  resolved: GPUBuffer;
  idle: GPUBuffer[];
}

/** Times every pass of a frame with a timestamp at each end. Holds GPU objects only while frames are timed. */
export class GpuTimer {
  #memory: GpuMemory;

  constructor(memory: GpuMemory) {
    this.#memory = memory;
  }

  #device: GPUDevice | null = null;
  #queries: Queries | null = null;
  #group: string | null = null;
  /** The span each timed pass belongs to, or null between frames. */
  #passes: string[] | null = null;

  begin(device: GPUDevice): void {
    this.#device = device;
    this.#passes = [];
    if (device.features.has('timestamp-query')) this.#queries ??= createQueries(device, this.#memory);
  }

  /** Spread into a pass's descriptor. Passes of one name are one span. */
  pass(name: string): { timestampWrites?: GPURenderPassTimestampWrites & GPUComputePassTimestampWrites } {
    if (!this.#passes || !this.#queries) return {};
    const first = this.#passes.push(this.#group ?? name) * 2 - 2;
    if (first >= MAX_PASSES * 2) return {};
    return { timestampWrites: { querySet: this.#queries.set, beginningOfPassWriteIndex: first, endOfPassWriteIndex: first + 1 } };
  }

  /** Every pass that `encode` begins belongs to the span `name`. */
  group<T>(name: string, encode: () => T): T {
    this.#group = name;
    const result = encode();
    this.#group = null;
    return result;
  }

  /** After the frame's last submit. */
  async end(): Promise<GpuTimes | 'unavailable'> {
    const passes = this.#passes;
    const queries = this.#queries;
    const device = this.#device;
    this.#passes = null;
    if (!passes || !queries || !device || passes.length > MAX_PASSES) return 'unavailable';
    if (passes.length === 0) return { totalMs: 0, spans: [] };

    const bytes = passes.length * 2 * STAMP_BYTES;
    const staging = queries.idle.pop() ?? createStaging(device, this.#memory);
    const encoder = device.createCommandEncoder({ label: 'frame times' });
    encoder.resolveQuerySet(queries.set, 0, passes.length * 2, queries.resolved, 0);
    encoder.copyBufferToBuffer(queries.resolved, 0, staging, 0, bytes);
    device.queue.submit([encoder.finish()]);
    try {
      await staging.mapAsync(GPUMapMode.READ, 0, bytes);
    } catch {
      return 'unavailable';
    }
    const times = timesOf(passes, new BigUint64Array(staging.getMappedRange(0, bytes)));
    staging.unmap();
    if (queries === this.#queries) queries.idle.push(staging);
    else staging.destroy();
    return times;
  }

  release(): void {
    this.#passes = null;
    if (!this.#queries) return;
    const { set, resolved, idle } = this.#queries;
    set.destroy();
    for (const buffer of [resolved, ...idle]) buffer.destroy();
    this.#queries = null;
  }
}

function createQueries(device: GPUDevice, memory: GpuMemory): Queries {
  const count = MAX_PASSES * 2;
  return {
    set: device.createQuerySet({ label: 'pass times', type: 'timestamp', count }),
    resolved: memory.buffer(device, 'buffers', {
      label: 'pass times', size: count * STAMP_BYTES, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC
    }),
    idle: []
  };
}

function createStaging(device: GPUDevice, memory: GpuMemory): GPUBuffer {
  return memory.buffer(device, 'buffers', {
    label: 'pass times staging', size: MAX_PASSES * 2 * STAMP_BYTES, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
  });
}

interface Interval {
  start: number;
  end: number;
}

/** `stamps` holds the start and end of each pass, in nanoseconds. A pass the GPU left unstamped makes the frame unavailable. */
export function timesOf(passes: readonly string[], stamps: BigUint64Array): GpuTimes | 'unavailable' {
  let origin = stamps[0]!;
  for (let i = 0; i < passes.length; i++) {
    const start = stamps[i * 2]!;
    if (start === 0n || stamps[i * 2 + 1]! < start) return 'unavailable';
    if (start < origin) origin = start;
  }
  const ms = (stamp: bigint) => Number(stamp - origin) / 1e6;
  const all: Interval[] = [];
  const byName = new Map<string, Interval[]>();
  passes.forEach((name, i) => {
    const interval = { start: ms(stamps[i * 2]!), end: ms(stamps[i * 2 + 1]!) };
    all.push(interval);
    const span = byName.get(name);
    if (span) span.push(interval);
    else byName.set(name, [interval]);
  });
  return {
    totalMs: busyMs(all),
    spans: [...byName].map(([name, intervals]) => ({
      name, start: Math.min(...intervals.map(({ start }) => start)), ms: busyMs(intervals)
    }))
  };
}

/** Time in at least one interval: passes overlap, and the GPU waits for the CPU between submits. */
function busyMs(intervals: readonly Interval[]): number {
  let busy = 0;
  let until = 0;
  for (const { start, end } of [...intervals].sort((a, b) => a.start - b.start)) {
    busy += Math.max(0, end - Math.max(start, until));
    until = Math.max(until, end);
  }
  return busy;
}
