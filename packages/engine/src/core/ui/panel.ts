import { UIElement } from './uiElement.ts';
import type { UIElementOptions } from './uiElement.ts';
import type { Elevation, Token } from './theme.ts';
import type { Style } from '../renderers/baseRenderer.ts';

/** Which surface token fills a panel. */
export type PanelSurface = 'default' | 'raised' | 'sunken' | 'none';

export interface UIPanelOptions extends UIElementOptions {
  /** Which surface token fills the panel; `'none'` draws no fill. Default `'default'`. */
  surface?: PanelSurface;
  /** Explicit fill, overriding `surface`. Takes a colour, a token, or a gradient descriptor. */
  background?: Style;
  /** `null` for no border. Default `'$color.border.subtle'`. */
  borderColor?: string | null;
  /** Default `'$border.hairline'`. */
  borderWidth?: number | Token;
  /** Default `'$radius.lg'`. */
  cornerRadius?: number | Token;
  /** Drop shadow preset. Default `'none'`. */
  elevation?: Elevation;
  /**
   * Take part in hit testing. Off by default so a decorative panel does not
   * swallow clicks meant for the world; a modal's backing panel turns it
   * on. Default `false`.
   */
  interactive?: boolean;
  /** Size to the children plus padding. Default `false`. */
  fitContent?: boolean;
}

/**
 * A themed surface: the box every other piece of chrome sits on.
 *
 * Panels are why the settings menu, the debug readout and a game's own
 * dialogs can look like one product. Each of those used to draw its own
 * rounded rectangle with its own colour, border and radius literals, so
 * "the panel look" existed three times and matched nowhere. Here it is one
 * component reading `$color.surface.*`, `$radius.*` and `$elevation.*`.
 *
 * A panel is also a container in the ordinary sense — it has padding, and
 * children anchor against its content box — so building a dialog is adding
 * children to one rather than positioning everything against the screen and
 * hoping the numbers stay in agreement.
 */
export class UIPanel extends UIElement {
  surface: PanelSurface;
  background: Style | null;
  borderColor: string | null;
  borderWidth: number | Token;
  cornerRadius: number | Token;
  elevation: Elevation;
  interactive: boolean;
  /**
   * Size to the bounding box of the children plus padding. A dialog is
   * then exactly as big as what is in it, which is the only way a row
   * added or removed at runtime keeps the panel honest.
   */
  fitContent: boolean;

  constructor(options: UIPanelOptions = {}) {
    super({ pivot: 'center', ...options });
    this.surface = options.surface ?? 'default';
    this.background = options.background ?? null;
    this.borderColor = options.borderColor === undefined ? '$color.border.subtle' : options.borderColor;
    this.borderWidth = options.borderWidth ?? '$border.hairline';
    this.cornerRadius = options.cornerRadius ?? '$radius.lg';
    this.elevation = options.elevation ?? 'none';
    this.interactive = options.interactive ?? false;
    this.fitContent = options.fitContent ?? false;
  }

  /**
   * Runs after the children have laid themselves out, so a content-sized
   * stack inside has already resolved its own size. Positions resolve on
   * read, so resizing here still lands correctly in the same frame's draw.
   */
  override layout(): void {
    if (!this.fitContent) return;
    const pad = this.padding;
    let width = 0;
    let height = 0;
    for (const child of this.children) {
      if (!child.visible) continue;
      width = Math.max(width, Number.isFinite(child.width) ? child.width! : 0);
      height = Math.max(height, Number.isFinite(child.height) ? child.height! : 0);
    }
    this.width = width + pad.left + pad.right;
    this.height = height + pad.top + pad.bottom;
  }

  /** The fill, from the explicit background or the named surface token. */
  get fillStyle(): Style | null {
    if (this.background !== null) return this.background;
    if (this.surface === 'none') return null;
    return `$color.surface.${this.surface}`;
  }

  override draw(): void {
    const fillStyle = this.fillStyle;
    if (!fillStyle && !this.borderColor) return;

    this.paint.drawRect({
      ...this.frame,
      ...(fillStyle ? { fillStyle } : { fill: false }),
      ...(this.borderColor ? { strokeStyle: this.borderColor, lineWidth: this.borderWidth } : {}),
      cornerRadius: this.cornerRadius,
      ...(this.elevation !== 'none' ? { shadow: `$elevation.${this.elevation}` as const } : {})
    });
  }

  override contains(x: number, y: number): boolean {
    if (!this.interactive) return false;
    return super.contains(x, y);
  }
}
