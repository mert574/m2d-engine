import { beforeEach, describe, expect, it } from 'vitest';
import { Profiler } from '../src/core/profiler/profiler.ts';
import { profileTrace } from '../src/core/profiler/trace.ts';
import type { TraceEvent } from '../src/core/profiler/trace.ts';

/** Recorded frames as a trace in Chrome's format, which Perfetto opens. */

let now = 0;
const wait = (ms: number) => { now += ms; };
beforeEach(() => { now = 1000; });

function recorded() {
  const profiler = new Profiler({ clock: () => now });
  profiler.level = 2;
  const [draw, batch] = [profiler.zone('draw'), profiler.zone('batch')];
  const uploads = profiler.counter('uploads', { unit: 'bytes' });
  let held = 0;
  profiler.gauge('textures', () => held += 10);
  const classes = profiler.table('draw: actors', { unit: 'ms' });
  for (let i = 0; i < 2; i++) {
    const start = now;
    profiler.beginFrame();
    wait(1);
    profiler.measure(draw, () => {
      wait(1);
      profiler.measure(batch, () => wait(2));
    });
    profiler.count(uploads, 100 * (i + 1));
    profiler.addRow(classes, 'Hedge', 0.5 + i, 4);
    profiler.endFrame();
    profiler.addGpuFrame({ frame: profiler.frame, clock: 'webgl2', times: { totalMs: 3, spans: [{ name: 'world', start: null, ms: 2 }, { name: 'UI', start: null, ms: 1 }] } });
    profiler.addGpuFrame({ frame: profiler.frame, clock: 'webgpu', times: { totalMs: 4, spans: [{ name: 'main', start: 0, ms: 4 }, { name: 'shadows', start: 1, ms: 2 }] } });
    now = start + 16;
  }
  profiler.beginFrame();
  return profileTrace(profiler.snapshot());
}

const on = (events: TraceEvent[], track: string) => {
  const tid = events.find((event) => event.ph === 'M' && event.args?.name === track)!.tid;
  return events.filter((event) => event.ph !== 'M' && event.tid === tid);
};
const span = ({ name, ts, dur }: TraceEvent) => [name, ts / 1000, dur! / 1000];

describe('profileTrace', () => {
  it('puts each frame on a track of its own, with its classes', () => {
    const frames = on(recorded().traceEvents, 'Frames');
    expect(frames.map(span)).toEqual([['frame 0', 1000, 16], ['frame 1', 1016, 16]]);
    expect(frames[1]!.args).toMatchObject({ frameMs: 16, cpuMs: 4, slowest: ['Hedge, draw: actors: 1.500 (4)'] });
  });

  it('nests CPU zones as they ran, on the frame they ran in', () => {
    expect(on(recorded().traceEvents, 'CPU').filter((event) => event.ph === 'X').map(span)).toEqual([
      ['draw', 1001, 3], ['batch', 1002, 2],
      ['draw', 1017, 3], ['batch', 1018, 2]
    ]);
  });

  it('lays WebGL segments end to end from the frame\'s start, and keeps WebGPU spans\' overlap', () => {
    const { traceEvents } = recorded();
    expect(on(traceEvents, 'GPU (webgl2)').map(span)).toEqual([['world', 1000, 2], ['UI', 1002, 1], ['world', 1016, 2], ['UI', 1018, 1]]);
    expect(on(traceEvents, 'GPU (webgpu)').map(span)).toEqual([['main', 1000, 4], ['shadows', 1001, 2], ['main', 1016, 4], ['shadows', 1017, 2]]);
  });

  it('gives each counter and gauge a value a frame, keyed by its unit', () => {
    const counters = on(recorded().traceEvents, 'CPU').filter((event) => event.ph === 'C');
    expect(counters.map(({ name, ts, args }) => [name, ts / 1000, args])).toEqual([
      ['uploads', 1000, { bytes: 100 }], ['textures', 1000, { count: 10 }],
      ['uploads', 1016, { bytes: 200 }], ['textures', 1016, { count: 20 }]
    ]);
  });

  it('is empty but for its tracks without frames', () => {
    const profiler = new Profiler({ clock: () => now });
    expect(profileTrace(profiler.snapshot()).traceEvents.every((event) => event.ph === 'M')).toBe(true);
  });
});
