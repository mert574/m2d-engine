import { UIElement } from './uiElement.ts';
import { frameHint, gpuMs, hintText } from '../profiler/hint.ts';
import { profileReport } from '../profiler/report.ts';
import type { UIElementOptions } from './uiElement.ts';
import type { TextAlign } from './text.ts';
import type { RoutedEvent } from '../input/router.ts';
import type { FrameHint } from '../profiler/hint.ts';
import type { ProfiledFrame, ProfileSnapshot, ZoneId } from '../profiler/profiler.ts';
import type { ServerProfile } from '../../net/client.ts';

/** Frames the breakdown averages: about a second. */
const AVERAGED_FRAMES = 60;
/** Frames the graph shows, newest on the right. */
const GRAPHED_FRAMES = 150;
/** Top-level zones the graph gives a colour; the rest stack as one. */
const COLOURED_ZONES = 4;
const ZONE_COLOURS = ['#4fc3f7', '#ffb74d', '#81c784', '#ba68c8'];
const OTHER_COLOUR = '#90a4ae';
const IDLE_COLOUR = 'rgba(144, 164, 174, 0.18)';
const GPU_COLOUR = '#ff5252';
/** The graph's ceiling is the first of these that the tallest frame fits under. */
const CEILINGS_MS = [1000 / 30, 1000 / 15, 1000 / 7.5, 1000 / 3.75];
const BUDGET_MS = 1000 / 60;
/** Reading the recorder copies it, so the panel reads it a few times a second. */
const REFRESH_SECONDS = 0.25;

const HINT_COLOURS: Record<FrameHint['limit'], string> = {
  display: '$color.debug.good',
  cpu: '$color.debug.warn',
  gpu: '$color.debug.warn',
  ticks: '$color.debug.bad'
};

export interface ProfilerOverlayOptions extends UIElementOptions {
  /** Most lines of the breakdown. Default `28`. */
  maxLines?: number;
}

/**
 * The profiler's panel: a stacked frame graph, what limits the frame, and
 * the breakdown `prof_print` prints, averaged over the last second. While the
 * recording is frozen a frame can be picked on the graph, or stepped to with
 * the arrow keys, and the breakdown is that frame's alone. Clicking the
 * picked frame again records afresh.
 *
 * Online, it asks the server for its ticks while it is open, and a server
 * with `debug` on sends them: a Server section with its own graph follows.
 */
export class ProfilerOverlay extends UIElement {
  maxLines: number;
  lineHeight = 14;
  /** The narrowest the panel gets; it widens to its longest line. */
  minWidth = 340;
  graphHeight = 72;
  serverGraphHeight = 40;
  /** Index into the recorded frames of the frame picked while frozen, or null for the average. */
  picked: number | null = null;

  #snapshot: ProfileSnapshot | null = null;
  #lines: BreakdownLine[] = [];
  #linesWidth = 0;
  /** Where the breakdown's first line is drawn, for clicks on a section. */
  #linesTop = 0;
  /** Sections of the breakdown shown as their first line only, by name. */
  collapsed = new Set<string>();
  #sinceRefresh = Infinity;
  #zone: ZoneId | null = null;
  #stopKeys: (() => void) | null = null;
  #graph = { x: 0, y: 0, width: 0, first: 0, count: 0 };
  #server: ServerProfile | null = null;

  constructor(options: ProfilerOverlayOptions = {}) {
    super({ anchor: 'top-right', pivot: 'top-right', x: -16, y: 16, ...options });
    this.maxLines = options.maxLines ?? 28;
  }

  override setGame(game: Parameters<UIElement['setGame']>[0]): void {
    super.setGame(game);
    this.#stopKeys?.();
    this.#stopKeys = null;
    if (!game) return;
    this.#zone = game.profiler.zone('profiler overlay');
    this.#stopKeys = game.input.on('keydown', (event) => {
      const step = { ArrowLeft: -1, ArrowRight: 1 }[event.code as string];
      if (!this.visible || !step || !this.game?.profiler.frozen) return;
      this.step(step);
      event.consume();
    }, { band: 'overlay' });
  }

  /** The frames as last read, oldest first. */
  get frames(): readonly ProfiledFrame[] {
    return this.#snapshot?.frames ?? [];
  }

  /** Read the recorder now rather than at the next refresh. */
  refresh(): void {
    this.#sinceRefresh = 0;
    const profiler = this.game?.profiler;
    this.#snapshot = profiler ? profiler.snapshot() : null;
    if (!profiler?.frozen) this.picked = null;
    else if (this.picked !== null) this.picked = Math.min(this.picked, this.frames.length - 1);
    this.#readLines();
  }

  /** Pick the frame `by` frames on from the picked one, freezing the recording first. */
  step(by: number): void {
    this.#freeze();
    const last = this.frames.length - 1;
    if (last < 0) return;
    this.picked = Math.max(0, Math.min(last, (this.picked ?? last) + by));
    this.#readLines();
  }

  /** Pick a recorded frame, freezing the recording first. */
  pick(index: number): void {
    this.#freeze();
    this.picked = Math.max(0, Math.min(this.frames.length - 1, index));
    this.#readLines();
  }

  #freeze(): void {
    const profiler = this.game?.profiler;
    if (!profiler || profiler.level === 0) return;
    if (!profiler.frozen) {
      profiler.freeze();
      this.refresh();
    }
  }

  override update(deltaTime: number): void {
    this.game?.net?.watchServer(this.visible);
    this.#sinceRefresh += deltaTime;
    if (this.visible && this.#sinceRefresh >= REFRESH_SECONDS) this.refresh();
    const room = (this.parent?.frame.width ?? Infinity) - 32;
    this.width = Math.min(room, Math.max(this.minWidth, this.#linesWidth + 20));
    this.height = this.#height();
  }

  /** The breakdown's lines as drawn: a section's head starts with `-`, or `+` while it is collapsed. */
  get breakdown(): readonly string[] {
    return this.#lines.map(({ text }) => text);
  }

  /** Show a section of the breakdown as its first line only, or whole again. */
  toggleSection(name: string): void {
    if (!this.collapsed.delete(name)) this.collapsed.add(name);
    this.#readLines();
  }

  override onClick(event: RoutedEvent): void {
    const point = event.ui;
    if (!point) return;
    const line = this.#lines[Math.floor((point.y - this.#linesTop) / this.lineHeight)];
    if (point.y >= this.#linesTop && line?.section) return this.toggleSection(line.section);
    const graph = this.#graph;
    if (!graph.count || point.y < graph.y || point.y > graph.y + this.graphHeight) return;
    const column = Math.floor((point.x - graph.x) / (graph.width / GRAPHED_FRAMES));
    if (column < 0 || column >= graph.count) return;
    const index = graph.first + column;
    if (index === this.picked) this.resume();
    else this.pick(index);
  }

  /** Record again, from empty: the frozen frames are dropped. */
  resume(): void {
    this.game?.profiler.unfreeze();
    this.picked = null;
    this.refresh();
  }

  override draw(): void {
    if (!this.game || !this.visible) return;
    const profiler = this.game.profiler;
    if (this.#zone === null) return this.#drawPanel();
    profiler.begin(this.#zone);
    try {
      this.#drawPanel();
    } finally {
      profiler.end(this.#zone);
    }
  }

  /** The frames the breakdown and the hint read. */
  get #shown(): readonly ProfiledFrame[] {
    if (this.picked !== null) return this.frames.slice(this.picked, this.picked + 1);
    return this.frames.slice(-AVERAGED_FRAMES);
  }

  /** The breakdown, read when the frames or the picked frame change rather than every draw. */
  #readLines(): void {
    const snapshot = this.#snapshot;
    if (!snapshot?.level) this.#lines = [{ text: 'prof is 0: nothing is recorded', section: null }];
    else if (!this.frames.length) this.#lines = [{ text: 'no frame recorded yet', section: null }];
    else this.#lines = collapsible(profileReport({ ...snapshot, frames: [...this.#shown] }), this.collapsed).slice(0, this.maxLines);
    this.#server = this.game?.net?.server ?? null;
    if (this.#server) this.#lines.push(...collapsible(serverLines(this.#server), this.collapsed).slice(0, this.maxLines));
    const style = { fontSize: '$font.size.micro', fontFamily: this.#mono };
    this.#linesWidth = Math.max(...this.#lines.map(({ text }) => this.paint.measureText(text, style).width));
  }

  #height(): number {
    const header = 3 * this.lineHeight;
    const server = this.#drawsServerGraph ? this.serverGraphHeight + 8 : 0;
    return 8 + header + this.graphHeight + 8 + this.lineHeight + this.#lines.length * this.lineHeight + server + 8;
  }

  #drawPanel(): void {
    const frame = this.frame;
    this.paint.drawRect({
      ...frame,
      fillStyle: '$color.surface.default',
      strokeStyle: '$color.border.subtle',
      lineWidth: '$border.hairline',
      cornerRadius: '$radius.md'
    });
    const left = frame.x + 10;
    const right = frame.x + frame.width - 10;
    let y = frame.y + 8;

    this.#text(left, y, 'profiler', '$color.debug.label');
    this.#text(right, y, this.#status(), '$color.debug.value', 'right');
    y += this.lineHeight;

    const hint = frameHint(this.#shown);
    if (hint) {
      this.#text(left, y, hintText(hint), HINT_COLOURS[hint.limit]);
      y += this.lineHeight;
      const gpu = hint.gpuMs === null ? 'untimed' : ms(hint.gpuMs);
      this.#text(left, y, `frame ${ms(hint.frameMs)}   CPU ${ms(hint.cpuMs)}   GPU ${gpu}`, '$color.debug.value');
    }
    y += this.lineHeight + (hint ? 0 : this.lineHeight);

    const zones = this.#colouredZones();
    this.#drawGraph(left, y + 4, right - left, zones);
    y += this.graphHeight + 8;
    this.#drawLegend(left, right, y, zones);
    y += this.lineHeight;

    this.#linesTop = y;
    for (const { text } of this.#lines) {
      this.#text(left, y, text, '$color.debug.value');
      y += this.lineHeight;
    }
    if (this.#drawsServerGraph) this.#drawServerGraph(left, y + 4, right - left, this.#server!);
  }

  get #drawsServerGraph(): boolean {
    return !!this.#server?.ticks.length && !this.collapsed.has(SERVER);
  }

  /** One column a server tick: its top-level zones stacked, against the tick's own budget. */
  #drawServerGraph(x: number, y: number, width: number, server: ServerProfile): void {
    const height = this.serverGraphHeight;
    this.paint.drawRect({ x, y, width, height, fillStyle: '$color.surface.sunken', cornerRadius: '$radius.sm' });
    const ticks = server.ticks.slice(-GRAPHED_FRAMES);
    const budget = 1000 / (this.game?.net?.tickRate ?? 60);
    const tallest = Math.max(budget, ...ticks.map(({ ms }) => ms));
    const ceiling = [budget, ...CEILINGS_MS].find((each) => tallest <= each) ?? CEILINGS_MS.at(-1)!;
    const scale = height / ceiling;
    const column = width / GRAPHED_FRAMES;
    const bottom = y + height;
    const names = [...new Set(ticks.flatMap(({ zones }) => Object.keys(zones)))];
    ticks.forEach(({ zones }, index) => {
      let stacked = 0;
      for (const [name, spent] of Object.entries(zones)) {
        const top = Math.max(y, bottom - (stacked + spent) * scale);
        const barHeight = bottom - stacked * scale - top;
        const colour = ZONE_COLOURS[names.indexOf(name) % ZONE_COLOURS.length]!;
        if (barHeight > 0) this.paint.drawRect({ x: x + index * column, y: top, width: Math.max(1, column - 0.5), height: barHeight, fillStyle: colour });
        stacked += spent;
      }
    });
    const line = bottom - budget * scale;
    this.paint.drawLine({ x1: x, y1: line, x2: x + width, y2: line, strokeStyle: '$color.debug.good', lineWidth: 1 });
    this.#text(x + width - 2, y + 2, ms(ceiling), '$color.debug.label', 'right');
  }

  #status(): string {
    const profiler = this.game!.profiler;
    if (profiler.level === 0) return 'off';
    if (!profiler.frozen) return `level ${profiler.level}, last ${Math.min(AVERAGED_FRAMES, this.frames.length)} frames`;
    if (this.picked === null) return `frozen (${profiler.frozen}): click a frame`;
    return `frame ${this.picked + 1} of ${this.frames.length}: click it again to record`;
  }

  /** The top-level zones that take the most time over the graphed frames, slowest first. */
  #colouredZones(): string[] {
    const totals = new Map<string, number>();
    for (const { zones } of this.frames.slice(-GRAPHED_FRAMES)) {
      for (const zone of zones) if (zone.depth === 0) totals.set(zone.name, (totals.get(zone.name) ?? 0) + zone.ms);
    }
    return [...totals].sort(([, a], [, b]) => b - a).slice(0, COLOURED_ZONES).map(([name]) => name);
  }

  /**
   * One column a frame: its top-level zones stacked from the bottom, the rest
   * of the frame faint above them, and the GPU's time as a red mark.
   */
  #drawGraph(x: number, y: number, width: number, zones: readonly string[]): void {
    const frames = this.frames.slice(-GRAPHED_FRAMES);
    const first = this.frames.length - frames.length;
    this.#graph = { x, y, width, first, count: frames.length };
    this.paint.drawRect({ x, y, width, height: this.graphHeight, fillStyle: '$color.surface.sunken', cornerRadius: '$radius.sm' });
    if (!frames.length) return;

    const tallest = Math.max(...frames.map((frame) => Math.max(frame.frameMs ?? 0, frame.cpuMs, gpuMs(frame) ?? 0)));
    const ceiling = CEILINGS_MS.find((each) => tallest <= each) ?? CEILINGS_MS.at(-1)!;
    const scale = this.graphHeight / ceiling;
    const column = width / GRAPHED_FRAMES;
    const bottom = y + this.graphHeight;

    frames.forEach((frame, index) => {
      const left = x + index * column;
      const bar = (from: number, ms: number, fillStyle: string) => {
        const top = Math.max(y, bottom - (from + ms) * scale);
        const height = Math.min(bottom - from * scale, bottom) - top;
        if (height > 0) this.paint.drawRect({ x: left, y: top, width: Math.max(1, column - 0.5), height, fillStyle });
      };
      const length = frame.frameMs ?? frame.cpuMs;
      bar(0, length, IDLE_COLOUR);
      let stacked = 0;
      for (const [name, spent] of stackedZones(frame, zones)) {
        bar(stacked, spent, zones.includes(name) ? ZONE_COLOURS[zones.indexOf(name)]! : OTHER_COLOUR);
        stacked += spent;
      }
      const gpu = gpuMs(frame);
      if (gpu !== null) bar(gpu, Math.min(1, ceiling / this.graphHeight), GPU_COLOUR);
      if (first + index === this.picked) {
        this.paint.drawRect({ x: left - 1, y, width: column + 1, height: this.graphHeight, strokeStyle: '$color.debug.value', lineWidth: 1 });
      }
    });

    const budget = bottom - BUDGET_MS * scale;
    this.paint.drawLine({ x1: x, y1: budget, x2: x + width, y2: budget, strokeStyle: '$color.debug.good', lineWidth: 1 });
    this.#text(x + width - 2, y + 2, ms(ceiling), '$color.debug.label', 'right');
  }

  /** The GPU's mark, then the zones slowest first, as many as fit. */
  #drawLegend(x: number, right: number, y: number, zones: readonly string[]): void {
    const keys: Array<[string, string]> = [['GPU', GPU_COLOUR], ...zones.map((name, i): [string, string] => [name, ZONE_COLOURS[i]!])];
    let left = x;
    for (const [name, colour] of keys) {
      const width = this.paint.measureText(name, { fontSize: '$font.size.micro', fontFamily: this.#mono }).width;
      if (left + 10 + width > right) return;
      this.paint.drawRect({ x: left, y: y + 3, width: 7, height: 7, fillStyle: colour });
      this.#text(left + 10, y, name, '$color.debug.label');
      left += 10 + width + 10;
    }
  }

  get #mono(): string | undefined {
    return this.theme?.get('font.mono') as string | undefined;
  }

  #text(x: number, y: number, text: string, fillStyle: string, textAlign: TextAlign = 'left'): void {
    this.paint.drawText({ text, x, y, fillStyle, fontSize: '$font.size.micro', fontFamily: this.#mono, textAlign, textBaseline: 'top' });
  }

  override destroy(): void {
    this.game?.net?.watchServer(false);
    this.#stopKeys?.();
    this.#stopKeys = null;
    super.destroy();
  }
}

const SERVER = 'Server';

/** The Server section: a head that says how the ticks went, then the server's own breakdown under it. */
function serverLines({ offered, ticks, report }: ServerProfile): string[] {
  if (!offered) return [`${SERVER}: its debug is off, so it sends nothing`];
  if (!ticks.length) return [`${SERVER}: waiting for its ticks`];
  const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const head = `${SERVER} ${ms(mean(ticks.map(({ ms }) => ms)))} a tick, ${ms(mean(ticks.map(({ late }) => late)))} late`;
  return [head, ...report.map((line) => `  ${line}`)];
}

interface BreakdownLine {
  text: string;
  /** The section this line heads, which a click collapses or opens; null for any other line. */
  section: string | null;
}

/**
 * The report's lines with each section's head marked: a line that is not
 * indented and has indented lines under it. A collapsed section keeps its head.
 */
function collapsible(lines: readonly string[], collapsed: ReadonlySet<string>): BreakdownLine[] {
  const out: BreakdownLine[] = [];
  let hiding = false;
  lines.forEach((text, i) => {
    if (text.startsWith(' ')) {
      if (!hiding) out.push({ text, section: null });
      return;
    }
    const heads = lines[i + 1]?.startsWith(' ') ?? false;
    const section = heads ? sectionName(text) : null;
    hiding = section !== null && collapsed.has(section);
    out.push({ text: section ? `${hiding ? '+' : '-'} ${text}` : text, section });
  });
  return out;
}

/** A head without its numbers, so the section keeps its name as they change: `GPU (webgl2) 2.73 ms a frame` is `GPU (webgl2)`. */
function sectionName(head: string): string {
  return head.split(/\s\d/)[0]!;
}

/** A frame's top-level zones, the coloured ones by name and the rest as one. */
function stackedZones(frame: ProfiledFrame, coloured: readonly string[]): Array<[string, number]> {
  const spent = new Map<string, number>();
  for (const { name, ms, depth } of frame.zones) {
    if (depth !== 0) continue;
    const key = coloured.includes(name) ? name : '';
    spent.set(key, (spent.get(key) ?? 0) + ms);
  }
  return [...coloured.flatMap((name): Array<[string, number]> => spent.has(name) ? [[name, spent.get(name)!]] : []), ['', spent.get('') ?? 0]];
}

const ms = (value: number) => `${value.toFixed(1)} ms`;
