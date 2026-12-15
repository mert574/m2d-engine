import { UIElement } from './uiElement.ts';
import type { UIElementOptions } from './uiElement.ts';
import type { TextAlign } from './text.ts';
import type { Stats3D } from '../renderers/webgpuRenderer.ts';
import type { NetClient } from '../../net/client.ts';
import type { GpuAsker, GpuFrame, GpuTimes } from '../profiler/profiler.ts';
import { summarize } from '../profiler/summary.ts';

/**
 * A world position as the readout shows it and `teleport` takes it back:
 * whole pixels in 2D, metres to a tenth in 3D, separated by spaces.
 */
export function positionText(position: { x: number; y: number; z?: number }) {
  const axes = 'z' in position ? [position.x, position.y, position.z!] : [position.x, position.y];
  const digits = 'z' in position ? 1 : 0;
  return axes.map((value) => (Object.is(Math.round(value * 10 ** digits), -0) ? 0 : value).toFixed(digits)).join(' ');
}

/** Frame rates above and below which the readout changes colour. */
const FPS_GOOD = 55;
const FPS_FAIR = 30;
/** The graph's frames, about two seconds, and the frame length at its top. */
const GRAPH_FRAMES = 120;
const GRAPH_CEILING_MS = 100;
/** The frame time shown is the median of this many, about half a second. */
const TYPICAL_FRAMES = 30;
/** The worst frame is looked for among this many, about two seconds. */
const WORST_FRAMES = 120;

/** Shown below the renderer's rows while the game is a client. */
const NET_ROWS: Array<[label: string, read: (net: NetClient) => string]> = [
  ['ping', (net) => `${Math.round(net.rtt)} ms`],
  ['lead', (net) => `${net.lead}`],
  ['margin', (net) => `${net.gate.margin ?? '—'}`],
  ['behind', (net) => `${net.view ? net.view.delay : 0}t`],
  ['in', (net) => `${(net.stats.inRate / 1024).toFixed(1)}k`],
  ['out', (net) => `${(net.stats.outRate / 1024).toFixed(1)}k`],
  ['fixes', (net) => `${net.predictor?.corrections ?? 0}`]
];

/**
 * A counter's label, and how to read it. A 2D renderer's rows read only the
 * counts every renderer keeps.
 */
type StatRow = [label: string, read: (stats: Stats3D) => string | number | null];

/** Rows shown when expanded: label, and how to read it off the stats. */
const DETAIL_ROWS: StatRow[] = [
  ['primitives', (s) => s.primitives],
  ['draw calls', (s) => s.drawCalls],
  ['per call', (s) => (s.drawCalls > 0 ? (s.primitives / s.drawCalls).toFixed(1) : '0.0')],
  ['state chg', (s) => s.stateChanges],
  ['sprites', (s) => s.spritesDrawn],
  ['text', (s) => s.textDrawn],
  ['shapes', (s) => s.shapesDrawn],
  ['culled', (s) => s.culled]
];

/**
 * Rows for a 3D renderer, whose counts the GPU decides: instances
 * submitted, drawn after culling, shadow casters, and triangles drawn in
 * the view and in the shadow maps.
 */
const DETAIL_ROWS_3D: StatRow[] = [
  ['instances', (s) => s.instances],
  ['drawn', (s) => s.drawn],
  ['casters', (s) => s.casters],
  ['triangles', (s) => s.triangles],
  ['shadow tris', (s) => s.casterTriangles],
  ['draw calls', (s) => s.drawCalls],
  ['state chg', (s) => s.stateChanges]
];

export interface PerformanceStatsOptions extends UIElementOptions {
  /** Show the full counter list. Default `false`. */
  expanded?: boolean;
  /** Draw the frame-time trace when expanded. Default `true`. */
  graph?: boolean;
  /** A line with the player's position. Default `true`. */
  showPosition?: boolean;
}

/** The frame-rate readout: a pill while playing, the full counters and a trace when expanded. */
export class PerformanceStats extends UIElement implements GpuAsker {
  expanded: boolean;
  graph: boolean;
  /** A line with the player's position, for reading a place off the screen (`cl_showpos`). */
  showPosition: boolean;
  /** Geometry, in UI units. Not themed: this is a fixed-pitch readout. */
  lineHeight: number;
  labelWidth: number;
  panelWidth: number;
  graphHeight: number;
  #gpuTimes: GpuTimes | 'unavailable' | null = null;

  constructor(options: PerformanceStatsOptions = {}) {
    super({ pivot: 'top-left', ...options });
    this.expanded = options.expanded ?? false;
    this.graph = options.graph ?? true;
    this.showPosition = options.showPosition ?? true;

    this.lineHeight = 15;
    this.labelWidth = 78;
    this.panelWidth = 168;
    this.graphHeight = 40;
  }

  get wantsGpuTimes(): boolean {
    return this.visible && this.expanded;
  }

  /** The world's time. A 3D game's HUD answers on a clock of its own. */
  addGpuFrame({ clock, times }: GpuFrame): void {
    if (clock === this.game?.renderer.gpuClock) this.#gpuTimes = times;
  }

  toggle(): boolean {
    this.expanded = !this.expanded;
    this.#gpuTimes = null;
    return this.expanded;
  }

  get #net(): NetClient | null {
    return this.game?.net ?? null;
  }

  /** The rows for the renderer in use: a 3D renderer counts differently. */
  get rows(): StatRow[] {
    const rows = this.game?.renderer?.dimensions === 3 ? DETAIL_ROWS_3D : DETAIL_ROWS;
    return [['worst', () => msText(this.#frameTimes(WORST_FRAMES)?.worst)], ...rows, ['gpu', () => gpuText(this.#gpuTimes)]];
  }

  /** The last frames' true lengths, which the profiler keeps at every level. */
  #frameTimes(count: number) {
    return summarize(this.game?.profiler.frameTimes().slice(-count) ?? []);
  }

  /** The player's position line, when it is asked for and there is a player. */
  get #position(): string | null {
    const position = this.showPosition ? this.game?.player?.body?.position : null;
    return position ? positionText(position) : null;
  }

  /** Height the panel needs at the current size. */
  get panelHeight(): number {
    const position = this.#position ? this.lineHeight : 0;
    if (!this.expanded) return 24 + position;
    const rows = 1 + this.rows.length + (this.#net ? NET_ROWS.length + 1 : 0);
    return 10 + rows * this.lineHeight + position + (this.graph ? this.graphHeight + 8 : 0) + 6;
  }

  override update(): void {
    this.width = this.panelWidth;
    this.height = this.panelHeight;
  }

  override draw(): void {
    if (!this.game || !this.visible) return;
    this.update();

    const renderer = this.game.renderer;
    const fps = renderer.getFPS();
    const frame = this.frame;
    const position = this.#position;

    this.paint.drawRect({
      ...frame,
      fillStyle: '$color.surface.default',
      strokeStyle: '$color.border.subtle',
      lineWidth: '$border.hairline',
      cornerRadius: this.expanded || position ? '$radius.md' : '$radius.pill'
    });

    const left = frame.x + 10;
    const right = frame.x + frame.width - 10;
    let y = frame.y + (this.expanded ? 8 : 5);

    this.#row(left, y, 'fps', `${fps}`, fpsColour(fps));
    this.#value(right, y, msText(this.#frameTimes(TYPICAL_FRAMES)?.median), '$color.debug.label', 'right');
    y += this.lineHeight;

    // Right-aligned, as wide as three signed coordinates need.
    if (position) {
      this.#value(left, y, 'pos', '$color.debug.label', 'left');
      this.#value(right, y, position, '$color.debug.value', 'right');
      y += this.lineHeight;
    }

    if (!this.expanded) return;

    const stats = renderer.getStats() as Stats3D;
    for (const [label, read] of this.rows) {
      this.#row(left, y, label, format(read(stats)), '$color.debug.value');
      y += this.lineHeight;
    }

    const net = this.#net;
    if (net) {
      this.#value(left, y, 'net', '$color.debug.label', 'left');
      y += this.lineHeight;
      for (const [label, read] of NET_ROWS) {
        let value = '—';
        try {
          value = read(net);
        } catch {
          // A connection that has just gone is not worth a broken frame.
        }
        this.#row(left, y, label, value, '$color.debug.value');
        y += this.lineHeight;
      }
    }

    if (this.graph) this.#drawGraph(left, y + 4, frame.width - 20, this.graphHeight);
  }

  /** One `label   value` line. */
  #row(x: number, y: number, label: string, value: string, valueColour: string): void {
    this.#value(x, y, label, '$color.debug.label', 'left');
    this.#value(x + this.labelWidth, y, value, valueColour, 'left');
  }

  #value(x: number, y: number, text: string, fillStyle: string, textAlign: TextAlign): void {
    this.paint.drawText({
      text,
      x,
      y,
      fillStyle,
      fontSize: '$font.size.micro',
      fontFamily: this.theme?.get('font.mono') as string | undefined,
      textAlign,
      textBaseline: 'top'
    });
  }

  /**
   * One bar a frame, its true length, against a fixed scale with lines at
   * 60 and 30 fps. An average hides a stutter: a 90 ms frame beside a 5 ms
   * one is a steady 20 fps by the count, and a hitch to the eye.
   */
  #drawGraph(x: number, y: number, width: number, height: number): void {
    this.paint.drawRect({ x, y, width, height, fillStyle: '$color.surface.sunken', cornerRadius: '$radius.sm' });
    const times = this.game!.profiler.frameTimes().slice(-GRAPH_FRAMES);
    const barWidth = width / GRAPH_FRAMES;
    const heightOf = (ms: number) => Math.min(ms, GRAPH_CEILING_MS) / GRAPH_CEILING_MS * height;
    times.forEach((ms, i) => {
      const bar = heightOf(ms);
      this.paint.drawRect({
        x: x + (GRAPH_FRAMES - times.length + i) * barWidth, y: y + height - bar, width: Math.max(barWidth - 0.5, 0.5), height: bar,
        fillStyle: fpsColour(1000 / ms)
      });
    });
    for (const ms of [1000 / 60, 1000 / 30]) {
      const lineY = y + height - heightOf(ms);
      this.paint.drawPath({ points: [{ x, y: lineY }, { x: x + width, y: lineY }], strokeStyle: '$color.debug.label', lineWidth: 0.5 });
    }
  }
}

/** Green while the frame budget is being met, amber when it slips, red when it is gone. */
function fpsColour(fps: number): string {
  if (fps >= FPS_GOOD) return '$color.debug.good';
  if (fps >= FPS_FAIR) return '$color.debug.warn';
  return '$color.debug.bad';
}

function msText(ms: number | undefined): string {
  return ms === undefined ? '-- ms' : `${ms.toFixed(1)} ms`;
}

function gpuText(times: GpuTimes | 'unavailable' | null): string {
  if (times === null) return '—';
  return times === 'unavailable' ? times : `${times.totalMs.toFixed(2)} ms`;
}

function format(value: string | number | null): string {
  if (value === null) return '—';
  return typeof value === 'number' ? value.toLocaleString() : String(value);
}
