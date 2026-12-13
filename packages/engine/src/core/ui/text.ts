import { UIElement, ANCHOR_ORIGINS } from './uiElement.ts';
import type { AnchorName, UIElementOptions } from './uiElement.ts';
import type { Tokened } from './painter.ts';
import type { Elevation } from './theme.ts';
import type { TextStyle } from '../renderers/baseRenderer.ts';

/** Where a label's position sits across its glyphs. */
export type TextAlign = 'left' | 'center' | 'right';

/** Where a label's position sits down its glyphs. */
export type TextBaseline = 'top' | 'middle' | 'bottom';

export interface UITextOptions extends UIElementOptions {
  /** Default `''`. */
  text?: string;
  /** Default `'$color.text.primary'`. */
  color?: string;
  /** Default `'$font.size.body'`. */
  fontSize?: string | number;
  /** Defaults to the theme's UI face. */
  fontFamily?: string;
  /** Default `'$font.weight.regular'`. */
  fontWeight?: string;
  /** Default `'normal'`. */
  fontStyle?: 'normal' | 'italic';
  /** Tracking, in units or a token. Counted in the measured width. */
  letterSpacing?: number | string;
  /** Default `'left'`. */
  align?: TextAlign;
  /** Default `'top'`. */
  baseline?: TextBaseline;
  /** Drawn behind the fill, for text over busy art. */
  outlineColor?: string;
  /** Default `3`. */
  outlineWidth?: number;
  /** Default `'none'`. */
  elevation?: Elevation;
  /**
   * Take part in hit testing. Off by default: a caption that swallowed
   * clicks would be a bug. Default `false`.
   */
  interactive?: boolean;
}

/**
 * A line of text.
 *
 * ## Why it measures itself
 *
 * Text used to have no size at all: it drew at its position and reported a
 * zero box, so it could not be hit-tested, could not be centred inside
 * anything, and could not take part in a layout. It now measures itself
 * through the renderer and keeps `width`/`height` current, which is what
 * lets a label be a real box in a tree.
 *
 * Measuring costs a `measureText` per label, so the result is cached and
 * recomputed only when the text or the font that would render it changes.
 *
 * ## Alignment and the pivot
 *
 * `align` and `baseline` are the *renderer's* notion of where the position
 * sits relative to the glyphs, and the element's `pivot` is the equivalent
 * notion for its box. Setting one without the other is how a label ends up
 * drawn centred while reporting a left-aligned frame, so the two are kept in
 * step: changing `align` or `baseline` moves the pivot to match, unless the
 * caller pinned a pivot explicitly.
 */
export class UIText extends UIElement {
  text: string;
  color: string;
  fontSize: string | number;
  fontFamily: string | undefined;
  fontWeight: string;
  fontStyle: 'normal' | 'italic';
  letterSpacing: number | string | undefined;
  outlineColor: string | null;
  outlineWidth: number;
  elevation: Elevation;
  interactive: boolean;
  /** Whether the caller pinned a pivot, in which case alignment leaves it alone. */
  pivotLocked: boolean;
  _align: TextAlign;
  _baseline: TextBaseline;
  /** Cache key the current measurement was taken under. */
  measuredKey: string | null;
  /** A halo in the text's own colour, 0..1; a scene's `glow` select effect drives it. */
  glow?: number;

  constructor(options: UITextOptions = {}) {
    super(options);

    this.text = options.text ?? '';
    this.color = options.color ?? '$color.text.primary';
    this.fontSize = options.fontSize ?? '$font.size.body';
    this.fontFamily = options.fontFamily;
    this.fontWeight = options.fontWeight ?? '$font.weight.regular';
    this.fontStyle = options.fontStyle ?? 'normal';
    this.letterSpacing = options.letterSpacing ?? undefined;
    this.outlineColor = options.outlineColor ?? null;
    this.outlineWidth = options.outlineWidth ?? 3;
    this.elevation = options.elevation ?? 'none';
    this.interactive = options.interactive ?? false;

    this.pivotLocked = options.pivot != null;
    this._align = options.align ?? 'left';
    this._baseline = options.baseline ?? 'top';
    if (!this.pivotLocked) this.pivot = pivotFor(this._align, this._baseline);

    this.measuredKey = null;
  }

  get align(): TextAlign { return this._align; }

  set align(value) {
    this._align = value;
    if (!this.pivotLocked) this.pivot = pivotFor(this._align, this._baseline);
  }

  get baseline(): TextBaseline { return this._baseline; }

  set baseline(value) {
    this._baseline = value;
    if (!this.pivotLocked) this.pivot = pivotFor(this._align, this._baseline);
  }

  /**
   * The draw options that decide both the metrics and the rendering.
   * Tracking belongs here too: it changes how wide the label is, so a
   * measurement taken without it would lay the text out short.
   */
  get fontStyleOptions(): Tokened<TextStyle> {
    return {
      fontSize: this.fontSize,
      fontFamily: this.fontFamily,
      fontWeight: this.fontWeight,
      fontStyle: this.fontStyle,
      letterSpacing: this.letterSpacing
    };
  }

  /**
   * Re-measure if the text or font changed, and write the result into
   * `width`/`height`.
   *
   * Called from `update` so the box is current before anything reads it this
   * frame, and again at the top of `draw` for elements drawn without an
   * update pass (an overlay, a one-off draw in a test).
   */
  measure(): void {
    if (!this.game) return;
    const key = `${this.text}\u0001${this.fontSize}\u0001${this.fontFamily}` +
      `\u0001${this.fontWeight}\u0001${this.fontStyle}\u0001${this.letterSpacing}`;
    if (key === this.measuredKey) return;

    const metrics = this.paint.measureText(this.text, this.fontStyleOptions);
    this.width = metrics.width;
    this.height = metrics.height;
    this.measuredKey = key;
  }

  override update(_deltaTime?: number): void {
    this.measure();
  }

  override draw(): void {
    if (!this.game) return;
    this.measure();

    // Derived from the frame rather than taken as the position, because a
    // layout may have stretched this label to its container's width. For an
    // unstretched label the two are identical — the pivot tracks `align`,
    // so `frame.x + fraction * width` *is* the position.
    const frame = this.frame;
    const [fx, fy] = ALIGN_FRACTIONS[this._align] !== undefined
      ? [ALIGN_FRACTIONS[this._align], BASELINE_FRACTIONS[this._baseline] ?? 0]
      : [0, 0];

    this.paint.drawText({
      text: this.text,
      x: frame.x + fx * frame.width,
      y: frame.y + fy * frame.height,
      fillStyle: this.color,
      ...this.fontStyleOptions,
      textAlign: this._align,
      textBaseline: this._baseline,
      ...(this.outlineColor
        ? { strokeStyle: this.outlineColor, lineWidth: this.outlineWidth }
        : {}),
      ...(this.elevation !== 'none' ? { shadow: `$elevation.${this.elevation}` as const } : {}),
      // A scene's glow effect: a halo in the text's own colour.
      ...(this.glow && this.glow > 0.01 ? { shadow: { color: this.color, blur: 18 * this.glow, offsetX: 0, offsetY: 0 } } : {})
    });
  }

  override contains(x: number, y: number): boolean {
    if (!this.interactive) return false;
    return super.contains(x, y);
  }
}

/** Where along the box each alignment puts the text's origin. */
const ALIGN_FRACTIONS = Object.freeze({ left: 0, center: 0.5, right: 1 });
const BASELINE_FRACTIONS = Object.freeze({ top: 0, middle: 0.5, bottom: 1 });

/**
 * The pivot that puts an element's box where `align`/`baseline` put its
 * glyphs. Falls back to the top-left for anything unrecognized, which is
 * also what the renderer's text defaults do.
 */
function pivotFor(align: TextAlign, baseline: TextBaseline): AnchorName {
  const horizontal = ({ left: 'left', center: 'center', right: 'right' } as const)[align] ?? 'left';
  const vertical = ({ top: 'top', middle: 'middle', bottom: 'bottom' } as const)[baseline] ?? 'top';
  if (vertical === 'middle') return horizontal === 'center' ? 'center' : horizontal;
  const name = horizontal === 'center' ? vertical : `${vertical}-${horizontal}`;
  return name in ANCHOR_ORIGINS ? name as AnchorName : 'top-left';
}
