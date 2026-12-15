import type { ProfiledFrame, ProfileSnapshot } from './profiler.ts';

/** One event of Chrome's trace format, which Perfetto and Chrome DevTools open. */
export interface TraceEvent {
  name: string;
  ph: 'X' | 'C' | 'M';
  /** Microseconds. */
  ts: number;
  dur?: number;
  pid: number;
  tid: number;
  cat?: string;
  args?: Record<string, unknown>;
}

export interface ProfileTrace {
  traceEvents: TraceEvent[];
  displayTimeUnit: 'ms';
}

const PID = 1;
const FRAMES = 1;
const CPU = 2;
/** The first GPU clock's track; each further clock takes the next. */
const FIRST_GPU = 3;
const US = 1000;

/**
 * The recorded frames as a trace: a track of frames, one of CPU zones nested
 * as they ran, and one per GPU clock, with counters and gauges as counter
 * tracks. A GPU span with no start (WebGL measures lengths only) follows the
 * one before it from the frame's start; spans with a start keep their
 * overlap. GPU tracks are placed at the frame's start: the GPU's own clock is
 * not the page's.
 */
export function profileTrace(snapshot: ProfileSnapshot): ProfileTrace {
  const clocks = [...new Set(snapshot.frames.flatMap((frame) => Object.keys(frame.gpu)))].sort();
  const events: TraceEvent[] = [
    meta('process_name', 0, { name: 'm2d' }),
    meta('thread_name', FRAMES, { name: 'Frames' }),
    meta('thread_name', CPU, { name: 'CPU' }),
    ...clocks.map((clock, i) => meta('thread_name', FIRST_GPU + i, { name: `GPU (${clock})` }))
  ];
  for (const frame of snapshot.frames) {
    events.push(frameEvent(frame), ...zoneEvents(frame), ...counterEvents(frame, snapshot.sources));
    clocks.forEach((clock, i) => events.push(...gpuEvents(frame, clock, FIRST_GPU + i)));
  }
  return { traceEvents: events, displayTimeUnit: 'ms' };
}

function meta(name: string, tid: number, args: Record<string, unknown>): TraceEvent {
  return { name, ph: 'M', ts: 0, pid: PID, tid, args };
}

function frameEvent(frame: ProfiledFrame): TraceEvent {
  const slowest = Object.entries(frame.tables).flatMap(([table, rows]) => rows.map((row) => ({ table, ...row })))
    .sort((a, b) => b.value - a.value).slice(0, 20);
  return {
    name: `frame ${frame.frame}`, ph: 'X', cat: 'frame', pid: PID, tid: FRAMES,
    ts: frame.start * US, dur: (frame.frameMs ?? frame.cpuMs) * US,
    args: {
      frameMs: frame.frameMs, cpuMs: frame.cpuMs, unaccountedMs: frame.unaccountedMs, truncated: frame.truncated,
      ...(slowest.length && { slowest: slowest.map(({ table, name, value, count }) => `${name}, ${table}: ${value.toFixed(3)} (${count})`) })
    }
  };
}

function zoneEvents(frame: ProfiledFrame): TraceEvent[] {
  return frame.zones.map((zone) => ({
    name: zone.name, ph: 'X', cat: 'cpu', pid: PID, tid: CPU,
    ts: (frame.start + zone.start) * US, dur: zone.ms * US
  }));
}

function gpuEvents(frame: ProfiledFrame, clock: string, tid: number): TraceEvent[] {
  const times = frame.gpu[clock];
  if (!times || times === 'unavailable') return [];
  let laid = 0;
  return times.spans.map((span) => {
    const start = span.start ?? laid;
    laid = start + span.ms;
    return { name: span.name, ph: 'X', cat: 'gpu', pid: PID, tid, ts: (frame.start + start) * US, dur: span.ms * US, args: { frame: frame.frame } };
  });
}

/** Perfetto names a counter track after the event and its value's key, so the key is the unit: `uploads bytes`. */
function counterEvents(frame: ProfiledFrame, { counters, gauges }: ProfileSnapshot['sources']): TraceEvent[] {
  const units = { ...counters, ...gauges };
  return Object.entries({ ...frame.counters, ...frame.gauges }).map(([name, value]) => ({
    name, ph: 'C', cat: 'counter', pid: PID, tid: CPU, ts: frame.start * US, args: { [units[name]?.unit ?? 'count']: value }
  }));
}
