import type { BaseRenderer } from 'm2d-engine/renderers';
import { makeRng, range, type Rng } from 'm2d-kit/random';
import type { Bounds, LayerOptions } from './layer.ts';

/**
 * A storm of floating damage numbers.
 *
 * Text is the layer with a cache to exercise. The WebGL backend rasterises
 * each distinct string once into a cached label texture and then draws it as
 * a textured quad. Labels are therefore drawn from a small fixed vocabulary —
 * exactly the pattern a real game produces, and the one the cache is built
 * for.
 */
const VOCABULARY = [
  '12', '27', '41', '68', '94', '115', '203', '377',
  'CRIT!', 'MISS', 'BLOCK', 'PARRY', '+5 HP', 'COMBO x3'
];

const COLORS = ['#ffe082', '#ff8a65', '#80deea', '#c5e1a5', '#f48fb1', '#ffffff'];

interface Label {
  x: number;
  y: number;
  rise: number;
  /** 1 when it appears, 0 when it is gone. */
  life: number;
  decay: number;
  fontSize: number;
  text: string;
  color: string;
}

export class LabelStorm {
  renderer: BaseRenderer;
  bounds: Bounds;
  seed: number;
  labels: Label[];
  count: number;
  /** The stream the labels came from, which respawns go on drawing from. */
  declare rng?: Rng;

  constructor({ renderer, bounds, seed = 909 }: LayerOptions) {
    this.renderer = renderer;
    this.bounds = bounds;
    this.seed = seed;
    this.labels = [];
    this.count = 0;
  }

  /**
   * @param count - Desired label count
   */
  setCount(count: number): void {
    const target = Math.max(0, Math.floor(count));
    const rng = makeRng(this.seed);

    this.labels = [];
    for (let i = 0; i < target; i++) {
      this.labels.push({
        x: range(rng, 0, this.bounds.width),
        y: range(rng, 0, this.bounds.height),
        rise: range(rng, 18, 54),
        life: range(rng, 0, 1),
        decay: range(rng, 0.18, 0.5),
        fontSize: Math.round(range(rng, 13, 24)),
        text: VOCABULARY[Math.floor(range(rng, 0, VOCABULARY.length))]!,
        color: COLORS[Math.floor(range(rng, 0, COLORS.length))]!
      });
    }

    this.count = this.labels.length;
    this.rng = rng;
  }

  /**
   * @param deltaTime - Seconds since the last frame
   */
  update(deltaTime: number): void {
    const rng = this.rng;
    if (!rng) return;

    for (const label of this.labels) {
      label.y -= label.rise * deltaTime;
      label.life -= label.decay * deltaTime;

      if (label.life <= 0) {
        // Respawn in place rather than allocating: the workload stays flat.
        label.life = 1;
        label.x = range(rng, 0, this.bounds.width);
        label.y = range(rng, 0, this.bounds.height);
        label.text = VOCABULARY[Math.floor(range(rng, 0, VOCABULARY.length))]!;
        label.color = COLORS[Math.floor(range(rng, 0, COLORS.length))]!;
      }
    }
  }

  draw(): void {
    for (const label of this.labels) {
      this.renderer.drawText({
        text: label.text,
        x: label.x,
        y: label.y,
        fillStyle: label.color,
        strokeStyle: 'rgba(0, 0, 0, 0.85)',
        lineWidth: 3,
        fontSize: `${label.fontSize}px`,
        fontFamily: 'monospace',
        fontWeight: 'bold',
        textAlign: 'center',
        textBaseline: 'middle',
        globalAlpha: Math.min(1, label.life)
      });
    }
  }
}
