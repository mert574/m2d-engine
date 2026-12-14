/**
 * The frame recorder: where every measurement of a frame goes, and the only
 * place a tool reads one from.
 *
 * Engine code and renderers are sources. A source registers a zone, a
 * counter, a gauge or a table by name and writes to it. Readers take a
 * `snapshot()`, which holds whatever was registered, so neither side knows
 * the other.
 *
 * At level 0 nothing exists but the last frame times, and a write returns
 * on its first line. The simulation writes here and never reads, so a
 * recorded run and an unrecorded one end in the same state.
 */

/** 0 keeps frame times only; 1 records zones, counters, gauges, tables and GPU spans. */
export type ProfilerLevel = 0 | 1;

export const PROFILER_LEVELS: readonly ProfilerLevel[] = [0, 1];

/** What a registered number measures, for whoever prints it. */
export type ProfilerUnit = 'count' | 'ms' | 'bytes';

declare const kind: unique symbol;
type Id<Kind extends string> = number & { readonly [kind]: Kind };
export type ZoneId = Id<'zone'>;
export type CounterId = Id<'counter'>;
export type TableId = Id<'table'>;

/** One stretch of GPU work. */
export interface GpuSpan {
  name: string;
  /** Milliseconds from the start of the frame's GPU work, or null where the backend measures lengths only. */
  start: number | null;
  ms: number;
}

/** A frame's GPU time. Passes can overlap, so `totalMs` is measured and is not the sum of the spans. */
export interface GpuTimes {
  totalMs: number;
  spans: GpuSpan[];
}

/** One clock's answer for one frame. It may arrive several frames later. */
export interface GpuFrame {
  frame: number;
  /** Which clock measured it: two renderers can draw one frame, on clocks that do not compare. */
  clock: string;
  times: GpuTimes | 'unavailable';
}

/** Someone who reads GPU times. A renderer measures only while one of its askers wants them. */
export interface GpuAsker {
  readonly wantsGpuTimes: boolean;
  addGpuFrame?(answer: GpuFrame): void;
}

export type FreezeReason = 'manual' | 'budget';

export interface ProfiledZone {
  name: string;
  /** Milliseconds from the start of the frame. */
  start: number;
  ms: number;
  /** 0 for a zone directly in the frame. Zones are in the order they began, so a parent precedes its children. */
  depth: number;
}

export interface ProfiledRow {
  name: string;
  count: number;
  value: number;
}

export interface ProfiledFrame {
  frame: number;
  /** The profiler clock's reading when the frame began, in milliseconds. */
  start: number;
  /** From this frame's start to the next one's. Null when nothing followed it. */
  frameMs: number | null;
  /** From this frame's start to its end: what the main thread spent on it. */
  cpuMs: number;
  /** A buffer was full or the frame never ended, so something is missing. */
  truncated: boolean;
  zones: ProfiledZone[];
  counters: Record<string, number>;
  gauges: Record<string, number>;
  tables: Record<string, ProfiledRow[]>;
  /** By clock. A clock that has not answered yet is absent. */
  gpu: Record<string, GpuTimes | 'unavailable'>;
}

/** What a counter, gauge or table is, for whoever prints it. */
export interface ProfiledSource {
  unit: ProfilerUnit;
  /** What a reader should say beside the numbers. */
  note?: string;
}

/** Everything recorded, as plain data that survives JSON. */
export interface ProfileSnapshot {
  version: 1;
  level: ProfilerLevel;
  frozen: FreezeReason | null;
  sources: {
    counters: Record<string, ProfiledSource>;
    gauges: Record<string, ProfiledSource>;
    tables: Record<string, ProfiledSource>;
  };
  /** Oldest first. */
  frames: ProfiledFrame[];
}

export interface ProfilerOptions {
  /** Milliseconds from any fixed point. Default `performance.now`. */
  clock?: () => number;
  /** Frames kept. Default 300. */
  frames?: number;
  /** Zones a frame can hold. Default 512. */
  zonesPerFrame?: number;
  /** Rows a table can hold. Default 256. */
  rowsPerTable?: number;
}

interface Counter extends ProfiledSource {
  name: string;
  values: Float64Array | null;
}

interface Gauge extends Counter {
  read: () => number;
}

interface Row {
  name: string;
  counts: Float64Array;
  values: Float64Array;
}

interface Table extends ProfiledSource {
  name: string;
  rows: Map<string, Row>;
}

/** The recorded frames, by slot: frame `n` is in slot `n % frames`. */
interface Ring {
  /** The frame in each slot, or -1. */
  numbers: Float64Array;
  starts: Float64Array;
  frameMs: Float64Array;
  cpuMs: Float64Array;
  truncated: Uint8Array;
  gpu: Array<Map<string, GpuTimes | 'unavailable'>>;
  /** Zones in each slot; the zone arrays hold `zonesPerFrame` of them per slot. */
  zoneCounts: Uint32Array;
  zoneIds: Uint16Array;
  zoneDepths: Uint8Array;
  zoneStarts: Float32Array;
  zoneMs: Float32Array;
}

/** Deepest nesting a zone's depth can hold. */
const MAX_DEPTH = 255;

/** An open zone that had no room in the buffer: it still has to be closed. */
const NO_ROOM = -1;

export class Profiler implements GpuAsker {
  /** Milliseconds from any fixed point. */
  clock: () => number;
  /** A frame longer than this many milliseconds freezes the recording. 0 is no budget. */
  budgetMs = 0;
  readonly capacity: number;
  readonly zonesPerFrame: number;
  readonly rowsPerTable: number;

  #level: ProfilerLevel = 0;
  #frozen: FreezeReason | null = null;
  #frame = -1;
  /** When the last frame began, or null when the wait since then is not a frame's. */
  #frameStart: number | null = null;
  #frameOpen = false;

  #recentMs: Float64Array;
  #recentCount = 0;

  #ring: Ring | null = null;
  /** The slot being written, or -1. Every write checks this and nothing else. */
  #slot = -1;
  /** The slot still waiting to learn how long its frame was, or -1. */
  #unsettled = -1;

  /** The open zones: each one's id, and its place in the zone arrays or `NO_ROOM`. */
  #openIds = new Uint16Array(MAX_DEPTH + 1);
  #openPlaces = new Int32Array(MAX_DEPTH + 1);
  #depth = 0;

  #zones: string[] = [];
  #counters: Counter[] = [];
  #gauges: Gauge[] = [];
  #tables: Table[] = [];

  constructor(options: ProfilerOptions = {}) {
    this.clock = options.clock ?? (() => performance.now());
    this.capacity = options.frames ?? 300;
    this.zonesPerFrame = options.zonesPerFrame ?? 512;
    this.rowsPerTable = options.rowsPerTable ?? 256;
    this.#recentMs = new Float64Array(this.capacity);
  }

  // === Control ===

  get level(): ProfilerLevel {
    return this.#level;
  }

  /** Recording starts with the next frame. Going to 0 drops everything recorded. */
  set level(level: ProfilerLevel) {
    if (!PROFILER_LEVELS.includes(level)) {
      throw new Error(`M2D profiler: level must be one of ${PROFILER_LEVELS.join(', ')}, got ${level}`);
    }
    if (level === this.#level) return;
    this.#level = level;
    if (level === 0) this.#release();
    else if (!this.#ring) this.#allocate();
  }

  /** While frozen too: the last frames' times may still be on their way. */
  get wantsGpuTimes(): boolean {
    return this.#level > 0;
  }

  get frozen(): FreezeReason | null {
    return this.#frozen;
  }

  /**
   * Keep the recorded frames and record no more. GPU times still on their
   * way to those frames are accepted.
   */
  freeze(): void {
    this.#freeze('manual');
  }

  /** Record again, from an empty ring: frames from before the gap are dropped. */
  unfreeze(): void {
    if (!this.#frozen) return;
    this.#frozen = null;
    this.#ring!.numbers.fill(-1);
  }

  /** The newest frame's number: what a renderer reports its GPU times under. -1 before the first. */
  get frame(): number {
    return this.#frame;
  }

  // === Frames: called by whoever owns the loop ===

  /** A frame begins, and the one before it now has a length. */
  beginFrame(): void {
    const now = this.clock();
    const abandoned = this.#frameOpen;
    if (abandoned) this.#closeFrame(now, true);
    this.#settle(now);
    this.#frame++;
    this.#frameStart = now;
    this.#frameOpen = true;
    if (this.#ring && !this.#frozen) this.#openSlot(this.#ring, now);
  }

  endFrame(): void {
    if (!this.#frameOpen) return;
    if (this.#slot < 0) this.#frameOpen = false;
    else this.#closeFrame(this.clock(), false);
  }

  /**
   * What follows is not a frame's length: the page was hidden, or the frame
   * just begun turned out to draw nothing. Drops the open frame, and leaves
   * the last one without a length.
   */
  interrupt(): void {
    if (this.#frameOpen) {
      if (this.#slot >= 0) this.#ring!.numbers[this.#slot] = -1;
      this.#slot = -1;
      this.#depth = 0;
      this.#frameOpen = false;
      this.#frame--;
    }
    this.#frameStart = null;
    this.#unsettled = -1;
  }

  // === Sources ===

  /** The zone of this name, for `begin` and `end`. */
  zone(name: string): ZoneId {
    const known = this.#zones.indexOf(name);
    return (known >= 0 ? known : this.#zones.push(name) - 1) as ZoneId;
  }

  /** The counter of this name, for `count`. It starts every frame at 0. */
  counter(name: string, source: Partial<ProfiledSource> = {}): CounterId {
    const known = this.#counters.findIndex((counter) => counter.name === name);
    if (known >= 0) return known as CounterId;
    return this.#counters.push({ name, ...described(source), values: this.#column() }) - 1 as CounterId;
  }

  /** A value that stands between frames, such as memory in use. `read` is called once per recorded frame. */
  gauge(name: string, read: () => number, source: Partial<ProfiledSource> = {}): void {
    const known = this.#gauges.find((gauge) => gauge.name === name);
    if (known) known.read = read;
    else this.#gauges.push({ name, read, ...described(source), values: this.#column() });
  }

  /** The table of this name, for `addRow`. It starts every frame empty. */
  table(name: string, source: Partial<ProfiledSource> = {}): TableId {
    const known = this.#tables.findIndex((table) => table.name === name);
    if (known >= 0) return known as TableId;
    return this.#tables.push({ name, ...described(source), rows: new Map() }) - 1 as TableId;
  }

  /**
   * Enter a zone. Zones nest, and belong around a whole phase of the frame
   * ("all entities"), never around one item of a loop.
   */
  begin(zone: ZoneId): void {
    if (this.#slot < 0) return;
    const ring = this.#ring!;
    const slot = this.#slot;
    if (this.#depth > MAX_DEPTH) {
      ring.truncated[slot] = 1;
      return;
    }
    let place = NO_ROOM;
    if (ring.zoneCounts[slot]! < this.zonesPerFrame) {
      place = slot * this.zonesPerFrame + ring.zoneCounts[slot]!++;
      ring.zoneIds[place] = zone;
      ring.zoneDepths[place] = this.#depth;
      ring.zoneStarts[place] = this.clock() - ring.starts[slot]!;
    } else {
      ring.truncated[slot] = 1;
    }
    this.#openIds[this.#depth] = zone;
    this.#openPlaces[this.#depth] = place;
    this.#depth++;
  }

  /** Leave a zone, and any zone still open inside it: a throw can skip an `end`. */
  end(zone: ZoneId): void {
    if (this.#slot < 0) return;
    let depth = this.#depth - 1;
    while (depth >= 0 && this.#openIds[depth] !== zone) depth--;
    if (depth >= 0) this.#closeZones(depth, this.clock());
  }

  count(counter: CounterId, amount = 1): void {
    if (this.#slot < 0) return;
    this.#counters[counter]!.values![this.#slot]! += amount;
  }

  /** Add to a table's row, making the row when the name is new. */
  addRow(table: TableId, name: string, value: number, count = 1): void {
    if (this.#slot < 0) return;
    const { rows } = this.#tables[table]!;
    let row = rows.get(name);
    if (!row) {
      if (rows.size >= this.rowsPerTable && !dropIdleRow(rows)) {
        this.#ring!.truncated[this.#slot] = 1;
        return;
      }
      row = { name, counts: new Float64Array(this.capacity), values: new Float64Array(this.capacity) };
      rows.set(name, row);
    }
    row.counts[this.#slot]! += count;
    row.values[this.#slot]! += value;
  }

  /**
   * A clock's answer for a frame, however late. Dropped when that frame is
   * not recorded or has left the ring; a second answer replaces the first.
   */
  addGpuFrame({ frame, clock, times }: GpuFrame): void {
    const ring = this.#ring;
    if (!ring || frame < 0) return;
    const slot = frame % this.capacity;
    if (ring.numbers[slot] === frame) ring.gpu[slot]!.set(clock, times);
  }

  // === Reading ===

  /** How long the last frames took, in milliseconds, oldest first. Kept at every level, frozen or not. */
  frameTimes(): number[] {
    const kept = Math.min(this.#recentCount, this.capacity);
    const first = this.#recentCount - kept;
    return Array.from({ length: kept }, (_, i) => this.#recentMs[(first + i) % this.capacity]!);
  }

  /** A copy of everything recorded, without the frame still open. */
  snapshot(): ProfileSnapshot {
    return {
      version: 1,
      level: this.#level,
      frozen: this.#frozen,
      sources: {
        counters: describeAll(this.#counters),
        gauges: describeAll(this.#gauges),
        tables: describeAll(this.#tables)
      },
      frames: this.#recordedSlots().map((slot) => this.#readFrame(this.#ring!, slot))
    };
  }

  #recordedSlots(): number[] {
    const numbers = this.#ring?.numbers;
    if (!numbers) return [];
    return [...numbers.keys()]
      .filter((slot) => numbers[slot]! >= 0 && slot !== this.#slot)
      .sort((a, b) => numbers[a]! - numbers[b]!);
  }

  #readFrame(ring: Ring, slot: number): ProfiledFrame {
    const frameMs = ring.frameMs[slot]!;
    return {
      frame: ring.numbers[slot]!,
      start: ring.starts[slot]!,
      frameMs: Number.isNaN(frameMs) ? null : frameMs,
      cpuMs: ring.cpuMs[slot]!,
      truncated: ring.truncated[slot] === 1,
      zones: Array.from({ length: ring.zoneCounts[slot]! }, (_, i) => {
        const place = slot * this.zonesPerFrame + i;
        return {
          name: this.#zones[ring.zoneIds[place]!]!,
          start: ring.zoneStarts[place]!,
          ms: ring.zoneMs[place]!,
          depth: ring.zoneDepths[place]!
        };
      }),
      counters: Object.fromEntries(this.#counters.map(({ name, values }) => [name, values![slot]!])),
      gauges: Object.fromEntries(this.#gauges.map(({ name, values }) => [name, values![slot]!])),
      tables: Object.fromEntries(this.#tables.map(({ name, rows }) => [name, rowsAt(rows, slot)])),
      gpu: structuredClone(Object.fromEntries(ring.gpu[slot]!))
    };
  }

  // === The ring ===

  #allocate(): void {
    const { capacity } = this;
    const zones = capacity * this.zonesPerFrame;
    this.#ring = {
      numbers: new Float64Array(capacity).fill(-1),
      starts: new Float64Array(capacity),
      frameMs: new Float64Array(capacity),
      cpuMs: new Float64Array(capacity),
      truncated: new Uint8Array(capacity),
      gpu: Array.from({ length: capacity }, () => new Map()),
      zoneCounts: new Uint32Array(capacity),
      zoneIds: new Uint16Array(zones),
      zoneDepths: new Uint8Array(zones),
      zoneStarts: new Float32Array(zones),
      zoneMs: new Float32Array(zones)
    };
    for (const source of [...this.#counters, ...this.#gauges]) source.values = this.#column();
  }

  #release(): void {
    this.#ring = null;
    this.#slot = -1;
    this.#unsettled = -1;
    this.#depth = 0;
    this.#frozen = null;
    for (const source of [...this.#counters, ...this.#gauges]) source.values = null;
    for (const table of this.#tables) table.rows.clear();
  }

  /** One number per recorded frame, while recording. */
  #column(): Float64Array | null {
    return this.#ring ? new Float64Array(this.capacity) : null;
  }

  #openSlot(ring: Ring, now: number): void {
    const slot = this.#frame % this.capacity;
    ring.numbers[slot] = this.#frame;
    ring.starts[slot] = now;
    ring.frameMs[slot] = NaN;
    ring.cpuMs[slot] = 0;
    ring.truncated[slot] = 0;
    ring.gpu[slot]!.clear();
    ring.zoneCounts[slot] = 0;
    for (const counter of this.#counters) counter.values![slot] = 0;
    for (const gauge of this.#gauges) gauge.values![slot] = 0;
    for (const table of this.#tables) {
      for (const row of table.rows.values()) {
        row.counts[slot] = 0;
        row.values[slot] = 0;
      }
    }
    this.#slot = slot;
    this.#depth = 0;
  }

  #closeFrame(now: number, abandoned: boolean): void {
    this.#frameOpen = false;
    if (this.#slot < 0) return;
    const ring = this.#ring!;
    this.#closeZones(0, now);
    ring.cpuMs[this.#slot] = now - ring.starts[this.#slot]!;
    if (abandoned) ring.truncated[this.#slot] = 1;
    for (const gauge of this.#gauges) gauge.values![this.#slot] = gauge.read();
    this.#unsettled = this.#slot;
    this.#slot = -1;
  }

  #closeZones(depth: number, now: number): void {
    const ring = this.#ring!;
    const at = now - ring.starts[this.#slot]!;
    while (this.#depth > depth) {
      const place = this.#openPlaces[--this.#depth]!;
      if (place !== NO_ROOM) ring.zoneMs[place] = at - ring.zoneStarts[place]!;
    }
  }

  /** The last frame lasted until `now`. */
  #settle(now: number): void {
    if (this.#frameStart === null) return;
    const ms = now - this.#frameStart;
    this.#recentMs[this.#recentCount++ % this.capacity] = ms;
    if (this.#unsettled < 0) return;
    this.#ring!.frameMs[this.#unsettled] = ms;
    this.#unsettled = -1;
    if (this.budgetMs > 0 && ms > this.budgetMs) this.#freeze('budget');
  }

  #freeze(reason: FreezeReason): void {
    if (!this.#ring || this.#frozen) return;
    this.#frozen = reason;
  }
}

function described({ unit = 'count', note }: Partial<ProfiledSource>): ProfiledSource {
  return note === undefined ? { unit } : { unit, note };
}

function describeAll(sources: ReadonlyArray<ProfiledSource & { name: string }>): Record<string, ProfiledSource> {
  return Object.fromEntries(sources.map((source) => [source.name, described(source)]));
}

/** Make room by dropping a row no recorded frame has anything in. False when every row is in use. */
function dropIdleRow(rows: Map<string, Row>): boolean {
  for (const row of rows.values()) {
    if (row.counts.every((count) => count === 0)) return rows.delete(row.name);
  }
  return false;
}

/** The rows something was added to in this frame. */
function rowsAt(rows: Map<string, Row>, slot: number): ProfiledRow[] {
  return [...rows.values()]
    .filter((row) => row.counts[slot]! > 0)
    .map((row) => ({ name: row.name, count: row.counts[slot]!, value: row.values[slot]! }));
}
