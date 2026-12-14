import type { GpuTimes } from '../../profiler/profiler.ts';

/** `EXT_disjoint_timer_query_webgl2`, which the DOM types leave out. */
interface TimerExtension {
  readonly TIME_ELAPSED_EXT: GLenum;
  readonly GPU_DISJOINT_EXT: GLenum;
}

interface Segment {
  name: string | null;
  query: WebGLQuery;
}

interface TimedFrame {
  frame: number;
  segments: Segment[];
}

/** Frames whose answer is awaited. A GPU further behind than this is not answering. */
const MAX_PENDING = 16;

/**
 * Times a frame as segments one after another, since WebGL runs one
 * elapsed-time query at a time. Holds queries only while frames are timed.
 */
export class SegmentTimer {
  #gl: WebGL2RenderingContext;
  #extension: TimerExtension | null = null;
  #answer: (frame: number, times: GpuTimes | 'unavailable') => void;
  #open: TimedFrame | null = null;
  #pending: TimedFrame[] = [];
  #idle: WebGLQuery[] = [];

  constructor(gl: WebGL2RenderingContext, answer: (frame: number, times: GpuTimes | 'unavailable') => void) {
    this.#gl = gl;
    this.#answer = answer;
  }

  begin(frame: number): void {
    this.#extension ??= this.#gl.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExtension | null;
    this.#answerFinished();
    this.#open = { frame, segments: [] };
    // Whatever is drawn before the first segment has a name belongs to it.
    this.#start(null);
  }

  segment(name: string): void {
    const current = this.#open?.segments.at(-1);
    if (!current || current.name === name) return;
    if (current.name === null) {
      current.name = name;
      return;
    }
    this.#stop();
    this.#start(name);
  }

  end(frame: number): void {
    const timed = this.#open;
    this.#open = null;
    if (!timed?.segments.length) {
      this.#answer(frame, 'unavailable');
      return;
    }
    this.#stop();
    this.#pending.push(timed);
    if (this.#pending.length > MAX_PENDING) this.#drop([this.#pending.shift()!]);
  }

  release(): void {
    for (const { segments } of this.#pending) for (const { query } of segments) this.#gl.deleteQuery(query);
    for (const query of this.#idle) this.#gl.deleteQuery(query);
    this.#pending = [];
    this.#idle = [];
  }

  /** The context is gone, and the queries with it. */
  abandon(): void {
    this.#open = null;
    this.#drop(this.#pending.splice(0));
  }

  #start(name: string | null): void {
    if (!this.#extension) return;
    const query = this.#idle.pop() ?? this.#gl.createQuery();
    if (!query) return;
    this.#gl.beginQuery(this.#extension.TIME_ELAPSED_EXT, query);
    this.#open!.segments.push({ name, query });
  }

  #stop(): void {
    this.#gl.endQuery(this.#extension!.TIME_ELAPSED_EXT);
  }

  #answerFinished(): void {
    const gl = this.#gl;
    const finished = ({ segments }: TimedFrame) => gl.getQueryParameter(segments.at(-1)!.query, gl.QUERY_RESULT_AVAILABLE) as boolean;
    if (!this.#pending.length || !finished(this.#pending[0]!)) return;
    // Read after the result: the flag covers everything up to now, and a
    // reading clears it, so the frames still on their way are spoiled too.
    if (gl.getParameter(this.#extension!.GPU_DISJOINT_EXT)) {
      this.#drop(this.#pending.splice(0));
      return;
    }
    while (this.#pending.length && finished(this.#pending[0]!)) {
      const { frame, segments } = this.#pending.shift()!;
      const times = timesOf(segments.map(({ name, query }) => ({
        name: name ?? 'clear', ms: gl.getQueryParameter(query, gl.QUERY_RESULT) as number / 1e6
      })));
      this.#idle.push(...segments.map(({ query }) => query));
      this.#answer(frame, times);
    }
  }

  #drop(frames: readonly TimedFrame[]): void {
    for (const { frame, segments } of frames) {
      for (const { query } of segments) this.#gl.deleteQuery(query);
      this.#answer(frame, 'unavailable');
    }
  }
}

/** A timer that measures nothing answers 0 for everything. */
function timesOf(segments: ReadonlyArray<{ name: string; ms: number }>): GpuTimes | 'unavailable' {
  const byName = new Map<string, number>();
  let totalMs = 0;
  for (const { name, ms } of segments) {
    totalMs += ms;
    byName.set(name, (byName.get(name) ?? 0) + ms);
  }
  if (totalMs === 0) return 'unavailable';
  return { totalMs, spans: [...byName].map(([name, ms]) => ({ name, start: null, ms })) };
}
