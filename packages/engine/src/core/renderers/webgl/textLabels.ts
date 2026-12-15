import { createTexture, deleteTexture } from './device.ts';
import { buildFontString, fontSizePx, applyLetterSpacing, type FontOptions } from '../geometry/font.ts';
import type { Style, TextOptions } from '../baseRenderer.ts';
import type { WebGLSources } from './sources.ts';

/** A rasterized label: its texture, its size in coordinate units, and where
 * the draw call's (x, y) lands inside it. */
export interface Label {
  texture: WebGLTexture;
  width: number;
  height: number;
  anchorX: number;
  anchorY: number;
  /** Its blurred silhouette in white, `margin` larger on every side. */
  shadow: { texture: WebGLTexture; margin: number } | null;
  lastUsed: number;
}

/** What a label is measured with: a font, and optionally a built shorthand. */
export interface MeasureStyle extends FontOptions {
  letterSpacing?: number | string;
}

/**
 * Text for the GPU backend: each unique (text, style) is rasterized once by
 * the browser's own text engine into a small 2D canvas, uploaded as a
 * texture, and drawn as a quad. Using the 2D text engine means glyph shapes,
 * alignment and baselines are the browser's own.
 *
 * Labels not drawn for a while are evicted (dynamic text such as an FPS
 * counter changes every frame).
 */
export class TextLabels {
  gl: WebGL2RenderingContext;
  scratch: HTMLCanvasElement;
  measureContext: CanvasRenderingContext2D;
  cache: Map<string, Label>;
  sources: WebGLSources;

  constructor(gl: WebGL2RenderingContext, sources: WebGLSources) {
    this.gl = gl;
    this.sources = sources;
    this.scratch = document.createElement('canvas');
    this.scratch.width = 1;
    this.scratch.height = 1;
    const context = this.scratch.getContext('2d');
    if (!context) throw new Error('WebGLRenderer: no 2D context for measuring text');
    this.measureContext = context;
    this.cache = new Map();
  }

  destroy(): void {
    for (const entry of this.cache.values()) this.#delete(entry);
    this.cache.clear();
  }

  #delete({ texture, shadow }: Label): void {
    deleteTexture(this.gl, texture);
    if (shadow) deleteTexture(this.gl, shadow.texture);
  }

  /** The one font string, so measuring and rasterizing agree. */
  static font(options: FontOptions): string {
    return buildFontString(options);
  }

  static fontSizePx(options: FontOptions): number {
    return fontSizePx(options);
  }

  measure(text: string, style: MeasureStyle = {}): { width: number; height: number } {
    const ctx = this.measureContext;
    ctx.font = style.font || TextLabels.font(style);
    applyLetterSpacing(ctx, style.letterSpacing);
    const width = ctx.measureText(text).width;
    // Reset, or the tracking leaks into the next caller's measurement — this
    // context is shared and long-lived, unlike a saved/restored draw context.
    applyLetterSpacing(ctx, 0);
    return { width, height: TextLabels.fontSizePx(style) };
  }

  /**
   * The label for a drawText call, rasterized on first use. Draw it at
   * (x - anchorX, y - anchorY).
   * @param frame - Current frame index, for eviction.
   * @param scale - Texels per coordinate unit, so text stays sharp at high
   *   resolutions.
   * @param shadowBlur - Make its shadow too, this blurred, in coordinate units.
   */
  get(options: TextOptions, frame: number, scale = 1, shadowBlur: number | null = null): Label | null {
    // Round so a continuously changing scale cannot thrash the cache.
    const quantized = Math.max(0.25, Math.min(4, Math.round(scale * 4) / 4));
    const key = `${labelKey(options)}\u0001${quantized}\u0001${shadowBlur}`;
    let entry: Label | null | undefined = this.cache.get(key);
    if (!entry) {
      const { profiler, rasterizeText, labels } = this.sources;
      entry = profiler.measure(rasterizeText, () => this.#rasterize(options, quantized, shadowBlur));
      if (!entry) return null;
      profiler.count(labels);
      this.cache.set(key, entry);
    }
    entry.lastUsed = frame;
    return entry;
  }

  evict(frame: number, maxAge = 60): void {
    if (this.cache.size < 32) return;
    for (const [key, entry] of this.cache) {
      if (frame - entry.lastUsed > maxAge) {
        this.#delete(entry);
        this.cache.delete(key);
      }
    }
  }

  #rasterize(options: TextOptions, scale: number, shadowBlur: number | null): Label | null {
    const text = String(options.text ?? '');
    const font = TextLabels.font(options);
    const size = TextLabels.fontSizePx(options);
    const stroke = !!options.strokeStyle;
    const lineWidth = stroke ? (options.lineWidth || 3) : 0;
    const pad = Math.ceil(lineWidth) + 2;

    const ctx = this.measureContext;
    ctx.font = font;
    applyLetterSpacing(ctx, options.letterSpacing);
    const textWidth = ctx.measureText(text).width;
    applyLetterSpacing(ctx, 0);
    if (textWidth <= 0 && !text.trim()) return null;

    const width = Math.max(1, Math.ceil(textWidth + 2 * pad));
    const height = Math.max(1, Math.ceil(size * 2 + 2 * pad));

    const align: CanvasTextAlign = options.textAlign || 'left';
    const baseline: CanvasTextBaseline = options.textBaseline || 'top';
    const anchorX = align === 'center' ? pad + textWidth / 2
      : (align === 'right' || align === 'end') ? pad + textWidth
      : pad;
    const anchorY = (baseline === 'top' || baseline === 'hanging') ? pad
      : baseline === 'middle' ? pad + size
      : pad + size * 1.5; // alphabetic / bottom / ideographic: room for descenders

    // The texture carries `scale` texels per coordinate unit; the quad the
    // renderer draws stays `width` x `height` units, so only sharpness changes.
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.ceil(width * scale));
    canvas.height = Math.max(1, Math.ceil(height * scale));
    const c = canvas.getContext('2d');
    if (!c) throw new Error('WebGLRenderer: no 2D context for rasterizing text');
    c.scale(scale, scale);
    c.font = font;
    applyLetterSpacing(c, options.letterSpacing);
    c.textAlign = align;
    c.textBaseline = baseline;

    // Gradient descriptors are in draw-call space; shift them into label space.
    const dx = anchorX - (options.x || 0);
    const dy = anchorY - (options.y || 0);

    if (stroke) {
      c.strokeStyle = resolveStyle(c, options.strokeStyle, dx, dy) ?? '#000';
      c.lineWidth = lineWidth;
      c.lineJoin = 'round';
      c.strokeText(text, anchorX, anchorY);
    }
    c.fillStyle = resolveStyle(c, options.fillStyle || '#000', dx, dy) ?? '#000';
    c.fillText(text, anchorX, anchorY);

    const texture = createTexture(this.gl, { source: canvas, smooth: true, label: `text "${text}"` });
    this.sources.uploaded(canvas.width * canvas.height * 4);
    const shadow = shadowBlur === null ? null : this.#shadowOf(canvas, shadowBlur, scale);
    return { texture, width, height, anchorX, anchorY, shadow, lastUsed: 0 };
  }

  #shadowOf(label: HTMLCanvasElement, blur: number, scale: number): NonNullable<Label['shadow']> {
    const margin = Math.ceil(blur * 1.5) + 1;
    const canvas = document.createElement('canvas');
    canvas.width = label.width + Math.ceil(2 * margin * scale);
    canvas.height = label.height + Math.ceil(2 * margin * scale);
    const c = canvas.getContext('2d');
    if (!c) throw new Error('WebGLRenderer: no 2D context for a text shadow');
    // The label is drawn outside the canvas, so only its shadow lands inside.
    c.shadowColor = '#fff';
    c.shadowBlur = blur * scale;
    c.shadowOffsetX = canvas.width;
    c.drawImage(label, margin * scale - canvas.width, margin * scale);
    this.sources.uploaded(canvas.width * canvas.height * 4);
    return { texture: createTexture(this.gl, { source: canvas, smooth: true, label: 'text shadow' }), margin };
  }
}

function resolveStyle(
  ctx: CanvasRenderingContext2D, style: Style | undefined, dx: number, dy: number
): string | CanvasGradient | undefined {
  if (!style || typeof style !== 'object' || !style.type) return style;
  let gradient: CanvasGradient;
  if (style.type === 'linear') {
    gradient = ctx.createLinearGradient(style.x0 + dx, style.y0 + dy, style.x1 + dx, style.y1 + dy);
  } else if (style.type === 'radial') {
    gradient = ctx.createRadialGradient(style.x + dx, style.y + dy, style.r0 ?? 0, style.x + dx, style.y + dy, style.r1);
  } else {
    return '#000';
  }
  for (const stop of style.stops || []) gradient.addColorStop(stop.offset, stop.color);
  return gradient;
}

function styleKey(style: Style | undefined): string {
  return typeof style === 'object' && style ? JSON.stringify(style) : String(style ?? '');
}

function labelKey(options: TextOptions): string {
  return [
    options.text, TextLabels.font(options), options.letterSpacing ?? '',
    styleKey(options.fillStyle), styleKey(options.strokeStyle), options.lineWidth ?? '',
    options.textAlign || 'left', options.textBaseline || 'top',
    // Gradient coordinates are relative to the call position.
    (typeof options.fillStyle === 'object' || typeof options.strokeStyle === 'object') ? `${options.x},${options.y}` : ''
  ].join('\u0001');
}
