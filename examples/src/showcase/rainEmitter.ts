import type { SpriteSheet } from 'm2d-engine';
import { makeRng, range } from 'm2d-kit/random';
import { PARTICLE_STRIDE, type BaseRenderer } from 'm2d-engine/renderers';
import type { Bounds, SpriteLayerOptions } from './layer.ts';

/**
 * Rain over the harbour, submitted as one particle buffer.
 *
 * This is the `particles` layer. Every drop is eight floats in a single
 * Float32Array that goes to the backend in one `drawParticles` call, which
 * the backend turns into a handful of draw calls.
 *
 * Positions are pure functions of time, not integrated. A drop's fall is
 * `(time * speed + phase) mod span`, so two runs at different frame rates
 * still show the identical sky at the same moment — which is what makes
 * the frame-time numbers comparable.
 */

/** Static per-drop parameters: spawnX, speed, phase, size, alpha. */
const PARAM_STRIDE = 5;

export interface RainEmitterOptions extends SpriteLayerOptions {
  /** World Y the rain falls to. */
  waterline: number;
}

export class RainEmitter {
  renderer: BaseRenderer;
  sheet: SpriteSheet;
  bounds: Bounds;
  waterline: number;
  seed: number;
  time: number;
  /** Wind as a horizontal drift per unit of fall. */
  wind: number;
  slant: number;
  /** How much of the fall is visible: 0 dry, 1 the full downpour. */
  opacity: number;
  data: Float32Array;
  params: Float32Array;
  count: number;

  constructor({ renderer, sheet, bounds, waterline, seed = 777 }: RainEmitterOptions) {
    this.renderer = renderer;
    this.sheet = sheet;
    this.bounds = bounds;
    this.waterline = waterline;
    this.seed = seed;
    this.time = 0;
    this.wind = 0.18;
    this.slant = Math.atan(this.wind);
    this.opacity = 1;
    this.data = new Float32Array(0);
    this.params = new Float32Array(0);
    this.count = 0;
  }

  /**
   * @param count - Desired drop count
   */
  setCount(count: number): void {
    const target = Math.max(0, Math.floor(count));
    const rng = makeRng(this.seed);

    this.params = new Float32Array(target * PARAM_STRIDE);
    this.data = new Float32Array(target * PARTICLE_STRIDE);

    for (let i = 0; i < target; i++) {
      const p = i * PARAM_STRIDE;
      // Nearer drops are bigger, faster and more opaque; one draw drives all
      // three so a drop never looks big-and-slow.
      const nearness = rng();
      this.params[p] = range(rng, -this.bounds.width * 0.1, this.bounds.width * 1.1);
      this.params[p + 1] = 520 + nearness * 780;
      this.params[p + 2] = rng();
      this.params[p + 3] = 10 + nearness * 22;
      this.params[p + 4] = 0.16 + nearness * 0.34;

      // Rotation and colour never change; write them once.
      const d = i * PARTICLE_STRIDE;
      this.data[d + 3] = this.slant;
      this.data[d + 4] = 0.78;
      this.data[d + 5] = 0.88;
      this.data[d + 6] = 1;
    }

    this.count = target;
  }

  /**
   * Set how hard it is raining and which way.
   * @param wind - Horizontal drift per unit of fall
   * @param opacity - 0 dry, 1 the full downpour. The drops are
   *   always all there: a stress test may not quietly draw fewer of them
   *   because the weather turned.
   */
  setWeather(wind: number, opacity: number): void {
    this.wind = wind;
    this.slant = Math.atan(wind);
    this.opacity = opacity;
  }

  /**
   * @param deltaTime - Seconds since the last frame
   */
  update(deltaTime: number): void {
    this.time += deltaTime;

    const span = this.waterline + 40;
    const data = this.data;
    const params = this.params;
    const time = this.time;
    const wind = this.wind;

    for (let i = 0; i < this.count; i++) {
      const p = i * PARAM_STRIDE;
      const d = i * PARTICLE_STRIDE;
      const speed = params[p + 1]!;
      const fall = (time * speed + params[p + 2]! * span) % span;

      data[d] = params[p]! + fall * wind;
      data[d + 1] = fall - 20;
      data[d + 2] = params[p + 3]!;
      // Fade in over the first stretch so respawns do not pop at the top.
      data[d + 7] = params[p + 4]! * Math.min(1, fall / 80) * this.opacity;
    }
  }

  draw(): void {
    if (this.count === 0) return;

    this.renderer.drawParticles({
      image: this.sheet.image,
      tileX: 0,
      tileY: 0,
      tileWidth: this.sheet.tileW,
      tileHeight: this.sheet.tileH,
      data: this.data,
      count: this.count,
      blend: 'screen'
    });
  }
}
