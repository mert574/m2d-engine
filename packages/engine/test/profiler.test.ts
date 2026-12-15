import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Profiler } from '../src/core/profiler/profiler.ts';
import type { GpuTimes, ProfilerLevel, ProfilerOptions, ProfileSnapshot } from '../src/core/profiler/profiler.ts';
import { profileReport } from '../src/core/profiler/report.ts';
import { compareSamples, summarize } from '../src/core/profiler/summary.ts';
import { CVarRegistry } from '../src/core/console/cvars.ts';
import { M2D } from '../src/core/m2d.ts';
import { RecordingRenderer } from '../src/testing/recordingRenderer.ts';
import { describeGpuTimingConformance } from './conformance/gpuTiming.ts';
import { displayCanvas, installWindowStub, stubDocumentListeners } from '../src/testing/environment.ts';

/** The recorder and the sources that feed it. GPU times come from a script here; renderers' own are in the conformance suite. */

let now = 0;
const clock = () => now;
const wait = (ms: number) => { now += ms; };

beforeEach(() => { now = 1000; });

function recording(options: ProfilerOptions = {}) {
  const profiler = new Profiler({ clock, ...options });
  profiler.level = 1;
  return profiler;
}

/** One frame of `ms` with `work` in it, whatever the work took. */
function frame(profiler: Profiler, ms = 16, work: () => void = () => {}) {
  const start = now;
  profiler.beginFrame();
  work();
  profiler.endFrame();
  now = start + ms;
}

/** Frames of the given lengths, and the start of one more so the last has a length. */
function play(profiler: Profiler, ...lengths: number[]) {
  for (const ms of lengths) frame(profiler, ms);
  frame(profiler);
}

const numbers = (snapshot: ProfileSnapshot) => snapshot.frames.map(({ frame }) => frame);

describe('off', () => {
  it('keeps the frame times and nothing else', () => {
    const profiler = new Profiler({ clock });
    const zone = profiler.zone('work');
    const counter = profiler.counter('things');
    const table = profiler.table('classes');
    let read = 0;
    profiler.gauge('memory', () => ++read);
    let clockReads = 0;
    profiler.clock = () => { clockReads++; return now; };

    for (let i = 0; i < 3; i++) {
      frame(profiler, 16, () => {
        profiler.begin(zone);
        profiler.count(counter);
        profiler.addRow(table, 'Bee', 1);
        profiler.end(zone);
        profiler.addGpuFrame({ frame: profiler.frame, clock: 'gpu', times: { totalMs: 1, spans: [] } });
      });
    }

    expect(profiler.frameTimes()).toEqual([16, 16]);
    expect(profiler.snapshot().frames).toEqual([]);
    expect(read).toBe(0);
    expect(clockReads, 'one reading a frame').toBe(3);
  });

  it('is how it starts, and stopping drops what was recorded', () => {
    const profiler = new Profiler({ clock });
    expect(profiler.level).toBe(0);
    profiler.level = 1;
    play(profiler, 16, 16);
    expect(profiler.snapshot().frames).not.toEqual([]);

    profiler.level = 0;
    expect(profiler.snapshot().frames).toEqual([]);
    profiler.level = 1;
    expect(profiler.snapshot().frames).toEqual([]);
  });

  it('can be reached and left in the middle of a frame', () => {
    const profiler = new Profiler({ clock });
    const zone = profiler.zone('work');
    frame(profiler, 16, () => {
      profiler.level = 1;
      profiler.begin(zone);
      profiler.end(zone);
    });
    frame(profiler);
    expect(numbers(profiler.snapshot()), 'a frame already under way is not recorded').toEqual([1]);

    frame(profiler, 16, () => {
      profiler.begin(zone);
      profiler.level = 0;
      profiler.end(zone);
    });
    frame(profiler);
    expect(profiler.frameTimes()).toEqual([16, 16, 16]);
  });

  it('refuses a level that does not exist', () => {
    expect(() => { new Profiler().level = 7 as ProfilerLevel; }).toThrow(/level must be one of 0, 1/);
  });
});

describe('frames', () => {
  it('last until the next one begins, and count the main thread apart', () => {
    const profiler = recording();
    frame(profiler, 40, () => wait(25));
    frame(profiler, 16, () => wait(5));
    const [slow, last] = profiler.snapshot().frames;
    expect(slow).toMatchObject({ frame: 0, start: 1000, frameMs: 40, cpuMs: 25 });
    expect(last, 'nothing followed it yet').toMatchObject({ frame: 1, frameMs: null, cpuMs: 5 });
  });

  it('fall out of the ring oldest first', () => {
    const profiler = recording({ frames: 4 });
    const counter = profiler.counter('things');
    for (let i = 0; i < 7; i++) frame(profiler, 10 + i, () => profiler.count(counter, i));
    const { frames } = profiler.snapshot();
    expect(frames.map(({ frame, counters }) => [frame, counters.things])).toEqual([[3, 3], [4, 4], [5, 5], [6, 6]]);
    expect(profiler.frameTimes()).toEqual([12, 13, 14, 15]);
  });

  it('leave the open one out of a snapshot', () => {
    const profiler = recording();
    frame(profiler);
    profiler.beginFrame();
    expect(numbers(profiler.snapshot())).toEqual([0]);
  });

  it('do not take the wait behind an interruption for a slow frame', () => {
    const profiler = recording();
    play(profiler, 16);
    profiler.interrupt();
    wait(60_000);
    play(profiler, 16);
    expect(profiler.frameTimes()).toEqual([16, 16]);
    expect(profiler.snapshot().frames.map(({ frameMs }) => frameMs)).toEqual([16, null, 16, null]);
  });

  it('that drew nothing are dropped, and the one before keeps its length', () => {
    const profiler = recording();
    frame(profiler, 16);
    profiler.beginFrame();
    profiler.interrupt();
    frame(profiler, 16);
    expect(profiler.snapshot().frames.map(({ frame, frameMs }) => [frame, frameMs])).toEqual([[0, 16], [1, null]]);
  });

  it('that never ended are marked', () => {
    const profiler = recording();
    profiler.beginFrame();
    wait(16);
    frame(profiler);
    expect(profiler.snapshot().frames.map(({ truncated }) => truncated)).toEqual([true, false]);
  });
});

describe('the report', () => {
  it('averages the frames: zones inside their parent by cost, GPU spans, counts and rows', () => {
    const profiler = recording();
    const [draw, batch, idle, tick] = [profiler.zone('draw'), profiler.zone('batch'), profiler.zone('idle'), profiler.zone('tick')];
    const uploads = profiler.counter('uploads', { unit: 'bytes' });
    profiler.counter('never');
    let held = 0;
    profiler.gauge('textures', () => held += 1024, { unit: 'bytes' });
    const classes = profiler.table('draw: actors', { unit: 'ms' });
    const gpu: Array<GpuTimes | 'unavailable'> = [{ totalMs: 4, spans: [{ name: 'UI', start: null, ms: 1 }, { name: 'world', start: null, ms: 3 }] }, 'unavailable'];
    for (const times of gpu) {
      frame(profiler, 16, () => {
        profiler.measure(tick, () => wait(1));
        profiler.measure(idle, () => {});
        profiler.measure(draw, () => {
          for (let i = 0; i < 3; i++) profiler.measure(batch, () => wait(1));
        });
        profiler.count(uploads, 2048);
        profiler.addRow(classes, 'Hedge', 2, 160);
        profiler.addGpuFrame({ frame: profiler.frame, clock: 'webgl2', times });
      });
    }
    expect(profileReport(profiler.snapshot())).toEqual([
      '2 frames, 16.00 ms long (median), 16.00 ms (95th percentile)',
      'CPU 4.00 ms a frame',
      '  draw 3.00 ms',
      '    batch 3.00 ms (3 calls)',
      '  tick 1.00 ms',
      'GPU (webgl2) 4.00 ms a frame',
      '  world 3.00 ms',
      '  UI 1.00 ms',
      'Counts a frame',
      '  uploads 2.0 KB',
      'Levels',
      '  textures 1.5 KB',
      'Slowest by name',
      '  Hedge, draw: actors 2.00 ms (160 calls)'
    ]);
  });

  it('says when a clock measured nothing, and is empty without frames', () => {
    const profiler = recording();
    expect(profileReport(profiler.snapshot())).toEqual([]);
    frame(profiler, 16, () => profiler.addGpuFrame({ frame: profiler.frame, clock: 'webgl2', times: 'unavailable' }));
    expect(profileReport(profiler.snapshot())).toContain('GPU (webgl2) unavailable');
  });
});

describe('zones', () => {
  it('never take less than no time, wherever the clock stands', () => {
    const profiler = recording();
    const zone = profiler.zone('instant');
    for (let i = 0; i < 50; i++) {
      frame(profiler, 16, () => {
        wait(i / 10);
        profiler.begin(zone);
        profiler.end(zone);
      });
    }
    expect(new Set(profiler.snapshot().frames.map(({ zones }) => zones[0]!.ms))).toEqual(new Set([0]));
  });

  it('nest, and keep the order they began in', () => {
    const profiler = recording();
    const [simulation, physics, draw] = ['simulation', 'physics', 'draw'].map((name) => profiler.zone(name)) as
      [ReturnType<Profiler['zone']>, ReturnType<Profiler['zone']>, ReturnType<Profiler['zone']>];
    frame(profiler, 16, () => {
      profiler.begin(simulation);
      wait(1);
      profiler.begin(physics);
      wait(2);
      profiler.end(physics);
      profiler.begin(physics);
      wait(3);
      profiler.end(physics);
      profiler.end(simulation);
      profiler.begin(draw);
      wait(4);
      profiler.end(draw);
    });
    expect(profiler.snapshot().frames[0]!.zones).toEqual([
      { name: 'simulation', start: 0, ms: 6, depth: 0 },
      { name: 'physics', start: 1, ms: 2, depth: 1 },
      { name: 'physics', start: 3, ms: 3, depth: 1 },
      { name: 'draw', start: 6, ms: 4, depth: 0 }
    ]);
  });

  it('a throw left open close with the zone around them, or with the frame', () => {
    const profiler = recording();
    const outer = profiler.zone('outer');
    const inner = profiler.zone('inner');
    frame(profiler, 16, () => {
      profiler.begin(outer);
      profiler.begin(inner);
      wait(2);
      profiler.end(outer);
      profiler.begin(inner);
      wait(1);
    });
    frame(profiler, 16, () => profiler.end(inner));
    const [first, second] = profiler.snapshot().frames;
    expect(first!.zones).toEqual([
      { name: 'outer', start: 0, ms: 2, depth: 0 },
      { name: 'inner', start: 0, ms: 2, depth: 1 },
      { name: 'inner', start: 2, ms: 1, depth: 0 }
    ]);
    expect(second!.zones).toEqual([]);
  });

  it('that do not fit mark their frame, and the next one is whole', () => {
    const profiler = recording({ zonesPerFrame: 2 });
    const outer = profiler.zone('outer');
    const inner = profiler.zone('inner');
    const work = (times: number) => () => {
      profiler.begin(outer);
      for (let i = 0; i < times; i++) {
        profiler.begin(inner);
        wait(1);
        profiler.end(inner);
      }
      profiler.end(outer);
    };
    frame(profiler, 16, work(3));
    frame(profiler, 16, work(1));
    const [full, whole] = profiler.snapshot().frames;
    expect(full).toMatchObject({ truncated: true, zones: [{ name: 'outer', ms: 3 }, { name: 'inner', ms: 1 }] });
    expect(whole).toMatchObject({ truncated: false, zones: [{ name: 'outer', ms: 1 }, { name: 'inner', ms: 1 }] });
  });
});

describe('counters, gauges and tables', () => {
  it('start each frame at nothing, except a gauge, which stands', () => {
    const profiler = recording();
    let memory = 100;
    const batches = profiler.counter('batches');
    const classes = profiler.table('classes', { unit: 'ms', note: 'slows the frame' });
    profiler.gauge('memory', () => memory, { unit: 'bytes' });
    frame(profiler, 16, () => {
      profiler.count(batches);
      profiler.count(batches, 2);
      profiler.addRow(classes, 'Bee', 1.5);
      profiler.addRow(classes, 'Bee', 0.5);
      profiler.addRow(classes, 'Turret', 3, 4);
    });
    memory = 200;
    frame(profiler, 16, () => profiler.addRow(classes, 'Turret', 1));

    const { sources, frames } = profiler.snapshot();
    expect(frames[0]).toMatchObject({
      counters: { batches: 3 },
      gauges: { memory: 100 },
      tables: { classes: [{ name: 'Bee', count: 2, value: 2 }, { name: 'Turret', count: 4, value: 3 }] }
    });
    expect(frames[1]).toMatchObject({ counters: { batches: 0 }, gauges: { memory: 200 } });
    expect(frames[1]!.tables).toEqual({ classes: [{ name: 'Turret', count: 1, value: 1 }] });
    expect(sources).toEqual({
      counters: { batches: { unit: 'count' } },
      gauges: { memory: { unit: 'bytes' } },
      tables: { classes: { unit: 'ms', note: 'slows the frame' } }
    });
  });

  it('can be registered before, during and between recordings, by the same name', () => {
    const profiler = new Profiler({ clock });
    const early = profiler.counter('early');
    profiler.level = 1;
    frame(profiler);
    const late = profiler.counter('late');
    expect(profiler.counter('early')).toBe(early);
    frame(profiler, 16, () => { profiler.count(early); profiler.count(late, 2); });
    profiler.level = 0;
    profiler.level = 1;
    frame(profiler, 16, () => profiler.count(late, 3));
    expect(profiler.snapshot().frames.map(({ counters }) => counters)).toEqual([{ early: 0, late: 3 }]);
  });

  it('a full table marks the frame, until rows nothing recorded uses make room', () => {
    const profiler = recording({ frames: 2, rowsPerTable: 1 });
    const table = profiler.table('classes');
    frame(profiler, 16, () => { profiler.addRow(table, 'Bee', 1); profiler.addRow(table, 'Turret', 1); });
    expect(profiler.snapshot().frames[0]).toMatchObject({ truncated: true, tables: { classes: [{ name: 'Bee' }] } });
    frame(profiler);
    frame(profiler, 16, () => profiler.addRow(table, 'Turret', 1));
    expect(profiler.snapshot().frames.at(-1)).toMatchObject({ truncated: false, tables: { classes: [{ name: 'Turret' }] } });
  });
});

describe('GPU times', () => {
  const times = { totalMs: 5, spans: [{ name: 'main', start: 0, ms: 4 }, { name: 'post', start: null, ms: 2 }] };

  it('join the frame they belong to when they arrive, by clock', () => {
    const profiler = recording();
    play(profiler, 16, 16, 16);
    profiler.addGpuFrame({ frame: 1, clock: 'webgpu', times });
    profiler.addGpuFrame({ frame: 1, clock: 'webgl2', times: { totalMs: 1, spans: [] } });
    expect(profiler.snapshot().frames.map(({ gpu }) => gpu)).toEqual([
      {}, { webgpu: times, webgl2: { totalMs: 1, spans: [] } }, {}, {}
    ]);
  });

  it('are dropped when their frame has left the ring, and never land in its successor', () => {
    const profiler = recording({ frames: 2 });
    play(profiler, 16, 16);
    profiler.addGpuFrame({ frame: 0, clock: 'webgpu', times });
    expect(profiler.snapshot().frames.map(({ gpu }) => gpu)).toEqual([{}, {}]);
  });

  it('leave the ring with their frame', () => {
    const profiler = recording({ frames: 2 });
    frame(profiler);
    profiler.addGpuFrame({ frame: 0, clock: 'webgpu', times });
    play(profiler, 16);
    expect(profiler.snapshot().frames.map(({ gpu }) => gpu)).toEqual([{}, {}]);
  });

  it('are dropped when their frame was recorded before a restart', () => {
    const profiler = recording();
    play(profiler, 16);
    profiler.level = 0;
    profiler.level = 1;
    frame(profiler);
    profiler.addGpuFrame({ frame: 0, clock: 'webgpu', times });
    expect(profiler.snapshot().frames.map(({ gpu }) => gpu)).toEqual([{}]);
  });

  it('that a browser cannot measure read unavailable, not 0', () => {
    const profiler = recording();
    frame(profiler);
    profiler.addGpuFrame({ frame: 0, clock: 'webgl2', times: 'unavailable' });
    expect(profiler.snapshot().frames[0]!.gpu).toEqual({ webgl2: 'unavailable' });
  });
});

describe('freezing', () => {
  it('on a frame over budget keeps it, what led to it and nothing after', () => {
    const profiler = recording();
    profiler.budgetMs = 20;
    play(profiler, 16, 16, 50, 16, 16);
    const snapshot = profiler.snapshot();
    expect(snapshot.frozen).toBe('budget');
    expect(snapshot.frames.map(({ frameMs }) => frameMs)).toEqual([16, 16, 50]);
    expect(profiler.frameTimes(), 'the live times go on').toEqual([16, 16, 50, 16, 16]);
  });

  it('by hand lets the open frame finish and late GPU times in', () => {
    const profiler = recording();
    const zone = profiler.zone('work');
    frame(profiler, 16, () => {
      profiler.freeze();
      profiler.begin(zone);
      wait(2);
      profiler.end(zone);
    });
    play(profiler, 16);
    profiler.addGpuFrame({ frame: 0, clock: 'webgpu', times: { totalMs: 5, spans: [] } });
    const { frozen, frames } = profiler.snapshot();
    expect(frozen).toBe('manual');
    expect(frames).toMatchObject([{ frame: 0, frameMs: 16, zones: [{ name: 'work', ms: 2 }], gpu: { webgpu: { totalMs: 5 } } }]);
  });

  it('ends with an empty ring, or with the recording', () => {
    const profiler = recording();
    play(profiler, 16);
    profiler.freeze();
    play(profiler, 16);
    profiler.unfreeze();
    frame(profiler);
    expect(numbers(profiler.snapshot())).toEqual([4]);

    profiler.freeze();
    profiler.level = 0;
    expect(profiler.frozen).toBeNull();
  });
});

describe('a snapshot', () => {
  it('is a copy, and the same after JSON', () => {
    const profiler = recording();
    const zone = profiler.zone('work');
    frame(profiler, 16, () => { profiler.begin(zone); wait(2); profiler.end(zone); });
    profiler.addGpuFrame({ frame: 0, clock: 'webgpu', times: { totalMs: 5, spans: [{ name: 'main', start: 0, ms: 5 }] } });
    const snapshot = profiler.snapshot();
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot);

    const before = structuredClone(snapshot);
    const gpu = snapshot.frames[0]!.gpu.webgpu as { totalMs: number; spans: unknown[] };
    gpu.spans.length = 0;
    snapshot.frames[0]!.zones.length = 0;
    expect(profiler.snapshot()).toEqual(before);
  });
});

describe('the arithmetic', () => {
  it('finds the middle, the tail and the worst', () => {
    expect(summarize([])).toBeNull();
    expect(summarize([7])).toEqual({ count: 1, median: 7, p95: 7, p99: 7, worst: 7, spread: 0 });
    const hundred = Array.from({ length: 101 }, (_, i) => 100 - i);
    expect(summarize(hundred)).toEqual({ count: 101, median: 50, p95: 95, p99: 99, worst: 100, spread: 50 });
    expect(hundred[0], 'the samples are left as they were').toBe(100);
  });

  it('calls a difference real only when it stands clear of the spread', () => {
    const steady = [10, 10.1, 9.9, 10, 10.1];
    const slower = steady.map((ms) => ms + 1);
    expect(compareSamples(steady, slower)).toMatchObject({ difference: expect.closeTo(1) as number, real: true });
    expect(compareSamples(slower, steady)).toMatchObject({ difference: expect.closeTo(-1) as number, real: true });
    expect(compareSamples(steady, steady)).toMatchObject({ difference: 0, real: false });
    const noisy = [8, 12, 9, 13, 10];
    expect(compareSamples(noisy, noisy.map((ms) => ms + 1)), 'less than they vary').toMatchObject({ real: false });
    expect(compareSamples([10, 10], slower), 'too few to know').toBeNull();
    expect(compareSamples([10, 10, 10, 10, 12], [10.5, 10.5, 10.5, 10.5, 10.5]), 'one of one side among the other\'s').toMatchObject({ real: false });
  });
});

for (const gpuDelayFrames of [0, 3]) {
  describeGpuTimingConformance(`RecordingRenderer, ${gpuDelayFrames} frames late,`, {
    clocks: ['recording'],
    make() {
      const renderer = new RecordingRenderer();
      renderer.gpuScript = (frame) => ({ totalMs: frame, spans: [{ name: 'world', start: 0, ms: frame }] });
      renderer.gpuDelayFrames = gpuDelayFrames;
      return renderer;
    },
    draw(renderer) {
      renderer.beginFrame();
      renderer.endFrame();
    }
  });
}

describe('in a game', () => {
  let visibility: Array<() => void>;

  beforeAll(() => {
    stubDocumentListeners();
    globalThis.requestAnimationFrame = () => 1;
    globalThis.cancelAnimationFrame = () => {};
    installWindowStub();
  });

  beforeEach(() => {
    visibility = [];
    const { document } = globalThis;
    document.addEventListener = ((type: string, listener: () => void) => {
      if (type === 'visibilitychange') visibility.push(listener);
    }) as Document['addEventListener'];
    document.removeEventListener = ((type: string, listener: () => void) => {
      visibility = visibility.filter((other) => type !== 'visibilitychange' || other !== listener);
    }) as Document['removeEventListener'];
  });

  function makeGame(options = {}) {
    const game = new M2D(displayCanvas(320, 180), {
      width: 320, height: 180, renderer: new RecordingRenderer(), devConsole: false, performanceStats: false, ...options
    });
    game.profiler.clock = clock;
    return game;
  }

  function update(game: M2D, ms = 16) {
    game.update(now);
    wait(ms);
  }

  it('every drawn frame is one, and the one that only starts the clock is none', () => {
    const game = makeGame();
    game.cvars.set('prof', 1);
    for (const ms of [16, 16, 40, 16]) update(game, ms);
    expect(game.profiler.snapshot().frames.map(({ frameMs }) => frameMs)).toEqual([16, 40, null]);
    game.destroy();
  });

  it('a hidden page is no slow frame, and the listener goes with the game', () => {
    const game = makeGame();
    for (let i = 0; i < 3; i++) update(game);
    for (const notify of visibility) notify();
    wait(60_000);
    update(game);
    update(game);
    expect(game.profiler.frameTimes()).toEqual([16, 16]);
    expect(visibility).toHaveLength(1);
    game.destroy();
    expect(visibility).toHaveLength(0);
  });

  it('an editor waiting for a change records the frames it drew', () => {
    const game = makeGame({ editMode: true });
    game.profiler.level = 1;
    update(game);
    update(game);
    expect(game.profiler.snapshot().frames).toHaveLength(1);
    update(game, 1);
    expect(game.profiler.snapshot().frames, 'too soon to draw again').toHaveLength(1);
    game.destroy();
  });

  it('the cvars control it and store nothing', () => {
    const stored = new Map<string, string>();
    const storage = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, value); },
      removeItem: (key: string) => { stored.delete(key); }
    };
    globalThis.localStorage = storage as unknown as Storage;
    try {
      const game = makeGame();
      expect(game.cvars).toBeInstanceOf(CVarRegistry);
      expect(game.cvars.get('prof')).toBe(0);
      expect(() => game.cvars.set('prof_freeze', true)).toThrow(/set prof 1/);
      game.cvars.set('prof', 1);
      game.cvars.set('prof_budget', 25);
      game.cvars.set('prof_freeze', true);
      expect(game.profiler).toMatchObject({ level: 1, budgetMs: 25, frozen: 'manual' });
      game.cvars.set('prof_freeze', false);
      expect(game.profiler.frozen).toBeNull();
      expect([...stored.keys()].filter((key) => key.includes('prof'))).toEqual([]);
      game.destroy();

      const reloaded = makeGame();
      expect(reloaded.profiler).toMatchObject({ level: 0, budgetMs: 0 });
      reloaded.destroy();
    } finally {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  });

  it('GPU times land in the frames they were measured in, late ones included', () => {
    const game = makeGame();
    const renderer = game.renderer as unknown as RecordingRenderer;
    renderer.gpuScript = (frame) => ({ totalMs: frame, spans: [{ name: 'world', start: 0, ms: frame }] });
    renderer.gpuDelayFrames = 2;
    game.profiler.level = 1;
    for (let i = 0; i < 6; i++) update(game);

    const { frames } = game.profiler.snapshot();
    expect(frames).toHaveLength(5);
    for (const { frame, gpu } of frames.slice(0, 3)) {
      expect(gpu).toEqual({ recording: { totalMs: frame, spans: [{ name: 'world', start: 0, ms: frame }] } });
    }
    expect(frames.slice(3).map(({ gpu }) => gpu), 'still on their way').toEqual([{}, {}]);
    game.destroy();
  });

  it('a backend that cannot time the GPU says so in every frame', () => {
    const game = makeGame();
    game.profiler.level = 1;
    for (let i = 0; i < 3; i++) update(game);
    expect(game.profiler.snapshot().frames.map(({ gpu }) => gpu)).toEqual([{ recording: 'unavailable' }, { recording: 'unavailable' }]);
    game.destroy();
  });

  it('the GPU is timed for the recorder and the expanded readout, and for nobody else', () => {
    const game = makeGame({ performanceStats: true });
    const timed = () => {
      update(game);
      return game.renderer.gpuTiming;
    };
    update(game);
    expect(timed()).toBe(false);
    game.stats!.expanded = true;
    expect(timed()).toBe(true);
    game.stats!.visible = false;
    expect(timed(), 'hidden').toBe(false);
    game.profiler.level = 1;
    expect(timed()).toBe(true);
    game.profiler.freeze();
    expect(timed(), 'the last frames may still be waiting').toBe(true);
    game.profiler.level = 0;
    expect(timed()).toBe(false);
    game.destroy();
  });

  it('everything drawn is inside the frame the GPU times are for', () => {
    const game = makeGame({ performanceStats: true });
    const renderer = game.renderer as unknown as RecordingRenderer;
    update(game);
    renderer.reset();
    update(game);
    const sequence = renderer.sequence();
    expect(sequence[0]).toBe('beginGpuFrame');
    expect(sequence.at(-1)).toBe('endGpuFrame');
    expect(sequence.filter((method) => method === 'beginGpuFrame')).toHaveLength(1);
    expect(sequence).toContain('drawRect');
    game.destroy();
  });

  it('`prof_print` prints the report in any game, and says how to start one', () => {
    const game = makeGame();
    const printed: string[] = [];
    const add = (text: string) => { printed.push(text); };
    const type = (line: string) => {
      printed.length = 0;
      game.commands.execute(line, { print: add, warn: add, error: add });
      return printed.join('\n');
    };
    expect(type('prof_print')).toContain("'prof 1'");
    type('prof 1');
    expect(type('prof_print')).toBe('no frame is recorded yet');
    update(game);
    update(game);
    expect(type('prof_print')).toMatch(/^1 frame\nCPU /);
    game.destroy();
  });

  it('a headless one records on the clock it is given', () => {
    const game = new M2D(null, { headless: true });
    game.profiler.clock = clock;
    game.profiler.level = 1;
    for (let i = 0; i < 2; i++) {
      game.profiler.beginFrame();
      game.step();
      wait(3);
      game.profiler.endFrame();
      wait(13);
    }
    expect(game.profiler.snapshot().frames).toMatchObject([{ frameMs: 16, cpuMs: 3 }, { frameMs: null, cpuMs: 3 }]);
    game.destroy();
  });
});
