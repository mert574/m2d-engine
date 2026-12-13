import { UIElement, ANCHOR_ORIGINS } from './uiElement.ts';
import type { Box, UIElementOptions } from './uiElement.ts';
import type { TextureSource } from '../renderers/baseRenderer.ts';

export interface UIImageOptions extends UIElementOptions {
  image?: TextureSource;
  /** Defaults to the image's width. */
  width?: number;
  /** Defaults to the image's height. */
  height?: number;
  /**
   * Multiplier on the drawn size. Distinct from `UIElement`'s `scale`,
   * which is a *transform* applied to the element and everything under it.
   * Default `1`.
   */
  imageScale?: number;
  /** Colour multiplied into every texel. */
  tint?: string;
  /** Take part in hit testing. Default `false`. */
  interactive?: boolean;
}

/**
 * An image drawn in screen space: a logo, an icon, a portrait.
 *
 * Sized from the image unless told otherwise, and scaled about its pivot, so
 * the natural thing to do — drop an image in and position it — needs no
 * measurements from the caller.
 */
export class UIImage extends UIElement {
  image: TextureSource | undefined;
  imageScale: number;
  tint: string | null;
  interactive: boolean;

  constructor(options: UIImageOptions = {}) {
    const image = options.image;
    super({
      pivot: 'center',
      width: options.width ?? image?.width,
      height: options.height ?? image?.height,
      ...options
    });

    this.image = image;
    this.imageScale = options.imageScale ?? 1;
    this.tint = options.tint ?? null;
    this.interactive = options.interactive ?? false;
  }

  /** The drawn box: the frame scaled about the pivot. */
  get drawnFrame(): Box {
    const width = (this.width ?? 0) * this.imageScale;
    const height = (this.height ?? 0) * this.imageScale;
    const [px, py] = ANCHOR_ORIGINS[this.pivot] ?? ANCHOR_ORIGINS['top-left'];
    return { x: this.x - px * width, y: this.y - py * height, width, height };
  }

  override draw(): void {
    if (!this.game || !this.image) return;
    this.paint.drawImage({
      image: this.image,
      ...this.drawnFrame,
      ...(this.tint ? { tint: this.tint } : {})
    });
  }

  override contains(x: number, y: number): boolean {
    if (!this.interactive) return false;
    return super.contains(x, y);
  }
}
