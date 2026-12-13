import { UIElement } from './uiElement.ts';
import type { UIElementOptions } from './uiElement.ts';
import type { Token } from './theme.ts';
import type { Style } from '../renderers/baseRenderer.ts';

export interface UIRectangleOptions extends UIElementOptions {
  /** Fill colour, token, or gradient descriptor. Default `'$color.surface.default'`. */
  color?: Style;
  /**
   * Stretch over the whole UI space every draw, ignoring position and size.
   * For backgrounds: UI space grows with the display's aspect ratio, so no
   * fixed design-sized rect can be relied on to cover it. Default `false`.
   */
  fill?: boolean;
  /** Take part in hit testing. Default `false`. */
  interactive?: boolean;
  /** Default `null`. */
  borderColor?: string | null;
  /** Default `'$border.hairline'`. */
  borderWidth?: number | Token;
  /** Default `0`. */
  cornerRadius?: number | Token;
}

/**
 * A plain rectangle: a backdrop, a divider, a bar.
 *
 * For anything that is *chrome* — a dialog, a card, a readout — reach for
 * `UIPanel` instead, which carries the theme's surface, border, radius and
 * elevation. This is the primitive underneath that, for when a flat shape is
 * genuinely all that is wanted.
 */
export class UIRectangle extends UIElement {
  color: Style;
  fill: boolean;
  interactive: boolean;
  borderColor: string | null;
  borderWidth: number | Token;
  cornerRadius: number | Token;

  constructor(options: UIRectangleOptions = {}) {
    super({ pivot: 'center', ...options });
    this.color = options.color ?? '$color.surface.default';
    this.fill = options.fill ?? false;
    this.interactive = options.interactive ?? false;
    this.borderColor = options.borderColor ?? null;
    this.borderWidth = options.borderWidth ?? '$border.hairline';
    this.cornerRadius = options.cornerRadius ?? 0;
  }

  override draw(): void {
    if (!this.game) return;

    const border = this.borderColor
      ? { strokeStyle: this.borderColor, lineWidth: this.borderWidth }
      : {};

    if (this.fill) {
      const ui = this.paint;
      this.paint.drawRect({
        x: 0, y: 0, width: ui.width, height: ui.height, fillStyle: this.color, ...border
      });
      return;
    }

    this.paint.drawRect({
      ...this.frame,
      fillStyle: this.color,
      cornerRadius: this.cornerRadius,
      ...border
    });
  }

  override contains(x: number, y: number): boolean {
    if (!this.interactive) return false;
    // A full-bleed rectangle covers the display however big it is, so its
    // own frame is not what it occupies.
    if (this.fill) {
      const ui = this.game?.uiRenderer;
      return !!ui && x >= 0 && y >= 0 && x <= ui.width && y <= ui.height;
    }
    return super.contains(x, y);
  }
}
