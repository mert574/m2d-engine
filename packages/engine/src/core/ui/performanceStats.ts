import { UIElement } from './uiElement.ts';
import type { UIElementOptions } from './uiElement.ts';
import type { TextAlign } from './text.ts';
import type { Stats3D } from '../renderers/webgpuRenderer.ts';
import type { NetClient } from '../../net/client.ts';
import type { GpuAsker } from '../profiler/profiler.ts';

/**
 * The frame-rate and draw-call readout.
 *
 * ## Why it looks like the rest of the UI now
 *
 * This used to be one line of `#00ff00` monospace with `·` separators,
 * pasted across the bottom of the screen. It was the only piece of engine
 * UI that did not sit on a surface, did not use the theme's type, and did
 * not agree with the settings menu about what a panel looks like — which is
 * exactly what "the debug line does not follow the UI standard" meant. It
 * now reads from the same tokens as everything else, so restyling the game
 * restyles the readout.
 *
 * ## Two sizes
 *
 * Collapsed, it is a pill with the only two numbers that matter while you
 * are playing: frame rate and frame time. Expanded, it adds the counters the
 * renderer tracks and a frame-time trace, which is what you want while you
 * are optimizing and emphatically not what you want behind a boss fight.
 *
 * A hotkey to toggle between them, and a home outside the scene's own UI
 * container, arrive with the debug layer.
 */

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

/**
 * Rows added when the game is a client, below the renderer's. The
 * connection's health is the other half of "why does this not feel right",
 * and reading it off the console while playing is not the same as seeing it
 * move. Each reads from `game.net`.
 */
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
type StatRow = [label: string, read: (stats: Stats3D) => string | number];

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
 * submitted, drawn after culling, shadow casters, triangles drawn, and
 * the GPU's own frame time where the adapter reports it.
 */
const DETAIL_ROWS_3D: StatRow[] = [
  ['instances', (s) => s.instances],
  ['drawn', (s) => s.drawn],
  ['casters', (s) => s.casters],
  ['triangles', (s) => s.triangles],
  ['draw calls', (s) => s.drawCalls],
  ['state chg', (s) => s.stateChanges],
  ['gpu', (s) => (s.gpuMs > 0 ? `${s.gpuMs.toFixed(2)} ms` : '—')]
];

export interface PerformanceStatsOptions extends UIElementOptions {
  /** Show the full counter list. Default `false`. */
  expanded?: boolean;
  /** Draw the frame-time trace when expanded. Default `true`. */
  graph?: boolean;
  /** A line with the player's position. Default `true`. */
  showPosition?: boolean;
}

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

  constructor(options: PerformanceStatsOptions = {}) {
    super({ pivot: 'top-left', ...options });
    this.expanded = options.expanded ?? false;
    this.graph = options.graph ?? true;
    this.showPosition = options.showPosition ?? true;

    this.lineHeight = 15;
    this.labelWidth = 78;
    this.panelWidth = 168;
    this.graphHeight = 28;
  }

  /** The full list has a GPU row; the pill has none. */
  get wantsGpuTimes(): boolean {
    return this.visible && this.expanded;
  }

  /** Toggle between the pill and the full list. */
  toggle(): boolean {
    this.expanded = !this.expanded;
    return this.expanded;
  }

  /** Whether there is a connection to report on. */
  get #net(): NetClient | null {
    return this.game?.net ?? null;
  }

  /** The rows for the renderer in use: a 3D renderer counts differently. */
  get rows(): StatRow[] {
    return this.game?.renderer?.dimensions === 3 ? DETAIL_ROWS_3D : DETAIL_ROWS;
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
    // Keep the box current so the element can be anchored, nested and — once
    // layout lands — measured like anything else.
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
    this.#value(right, y, `${frameMs(fps)} ms`, '$color.debug.label', 'right');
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
   * The frame-rate trace. Drawn against a fixed ceiling rather than the
   * window's own maximum, so a dip is a dip and not a rescaled flat line.
   */
  #drawGraph(x: number, y: number, width: number, height: number): void {
    const history = this.game!.renderer.getFPSHistory();
    if (!history?.length) return;

    const ceiling = 120;
    const step = width / (history.length - 1);
    const points = history.map((value, index) => ({
      x: x + index * step,
      y: y + height - Math.min(value, ceiling) / ceiling * height
    }));

    this.paint.drawRect({
      x, y, width, height,
      fillStyle: '$color.surface.sunken',
      cornerRadius: '$radius.sm'
    });
    this.paint.drawPath({
      points,
      strokeStyle: '$color.debug.graph',
      lineWidth: 1
    });
  }
}

/** Green while the frame budget is being met, amber when it slips, red when it is gone. */
function fpsColour(fps: number): string {
  if (fps >= FPS_GOOD) return '$color.debug.good';
  if (fps >= FPS_FAIR) return '$color.debug.warn';
  return '$color.debug.bad';
}

/** Milliseconds per frame at a given rate, to one decimal. */
function frameMs(fps: number): string {
  return fps > 0 ? (1000 / fps).toFixed(1) : '--';
}

function format(value: string | number): string {
  return typeof value === 'number' ? value.toLocaleString() : String(value);
}
