import type { SpriteSheet } from 'm2d-engine';
import type { BaseRenderer } from 'm2d-engine/renderers';

/** The size of the world, which starts at 0, 0. */
export interface Bounds { width: number; height: number }

/** What a layer of the showcase is built from. */
export interface LayerOptions {
  renderer: BaseRenderer;
  bounds: Bounds;
  /** Seeds the layer's layout, the same on every run. */
  seed?: number;
}

/** A layer drawn from one sprite sheet. */
export interface SpriteLayerOptions extends LayerOptions {
  sheet: SpriteSheet;
}
