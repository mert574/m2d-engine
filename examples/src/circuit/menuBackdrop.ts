/**
 * The circuit's menu: a lap already running.
 *
 * A ribbon of road winds across the frame at night. One car runs it on a
 * loop, headlight cones sweeping the asphalt, lamps dropping pools of warm
 * light, a second car trailing far behind. The composition keeps the road
 * in the right two thirds, under the menu column's clear side.
 */
import type { BackdropFrame, BackdropLayer, UIPainter } from 'm2d-engine/ui';
import { makeRng, range, type Rng } from 'm2d-kit/random';

const ASPHALT = 'rgba(56, 61, 78, 0.95)';
const EDGE = 'rgba(214, 220, 234, 0.35)';
const DASH = 'rgba(255, 211, 77, 0.4)';

interface Point { x: number; y: number }
/** A point of the ribbon, with the way the road runs there. */
interface RoadPoint extends Point { angle: number }
/** Where a car is on the ribbon, and how visible: it fades at the ends. */
interface Pose extends RoadPoint { alpha: number }

export class NightLap implements BackdropLayer {
  rng: Rng;
  size: { width: number; height: number };
  path: RoadPoint[];
  declare lamps?: Point[];
  /** How far along the ribbon the two cars are, in lengths of it. */
  t: number;
  chaser: number;

  constructor(seed = 9) {
    this.rng = makeRng(seed);
    this.size = { width: 0, height: 0 };
    this.path = [];
    this.t = 0.15;
    this.chaser = -0.12;
  }

  /** The ribbon, rebuilt when the frame changes size. */
  #layout(width: number, height: number): void {
    if (this.size.width === width && this.size.height === height && this.path.length) return;
    this.size = { width, height };
    this.path = [];
    const n = 160;
    for (let i = 0; i <= n; i++) {
      const u = i / n;
      const x = width * (0.3 + u * 0.78);
      const y = height * (0.78 - 0.42 * u)
        + Math.sin(u * 9.5) * height * 0.075
        + Math.sin(u * 3.7 + 1.2) * height * 0.11;
      this.path.push({ x, y } as RoadPoint);
    }
    for (let i = 0; i <= n; i++) {
      const a = this.path[Math.max(0, i - 1)]!;
      const b = this.path[Math.min(n, i + 1)]!;
      this.path[i]!.angle = Math.atan2(b.y - a.y, b.x - a.x);
    }
    this.lamps = [];
    for (let i = 12; i < n; i += 26) {
      const p = this.path[i]!;
      this.lamps.push({ x: p.x, y: p.y - height * 0.035 });
    }
  }

  /** Where a car `t` of the way along is: between two path points, facing along the road. */
  #pose(t: number): Pose {
    const n = this.path.length - 1;
    const wrapped = ((t % 1) + 1) % 1;
    const at = wrapped * n;
    const i = Math.min(n - 1, Math.floor(at));
    const a = this.path[i]!;
    const b = this.path[i + 1]!;
    const f = at - i;
    // Seen arriving and leaving rather than appearing at the ribbon's ends.
    const edge = Math.min(wrapped, 1 - wrapped) / 0.06;
    return {
      x: a.x + (b.x - a.x) * f,
      y: a.y + (b.y - a.y) * f,
      angle: Math.atan2(b.y - a.y, b.x - a.x),
      alpha: Math.min(1, edge)
    };
  }

  update(deltaTime: number): void {
    this.t += deltaTime * 0.055;
    this.chaser += deltaTime * 0.051;
  }

  draw(paint: UIPainter, { width, height }: BackdropFrame): void {
    if (!(width > 0) || !(height > 0)) return;
    this.#layout(width, height);
    const roadWidth = height * 0.055;

    // Skyline: a few dark slabs against the gradient.
    const rng = makeRng(31);
    for (let i = 0; i < 14; i++) {
      const w = range(rng, 0.03, 0.09) * width;
      const h = range(rng, 0.08, 0.3) * height;
      const x = range(rng, 0.25, 1) * width;
      paint.drawRect({
        x, y: height * 0.46 - h, width: w, height: h,
        fillStyle: `rgba(18, 20, 34, ${range(rng, 0.5, 0.85)})`
      });
      for (let k = 0; k < 5; k++) {
        if (rng() < 0.4) continue;
        paint.drawRect({
          x: x + range(rng, 0.1, 0.8) * w, y: height * 0.46 - h + range(rng, 0.1, 0.9) * h,
          width: 2, height: 3, fillStyle: 'rgba(255, 214, 140, 0.5)'
        });
      }
    }

    // The ribbon.
    this.#road(paint, roadWidth);
    for (let i = 0; i < this.path.length - 1; i++) {
      const a = this.path[i]!;
      const b = this.path[i + 1]!;
      if ((i >> 2) % 2 === 0) {
        paint.drawLine({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, strokeStyle: DASH, lineWidth: 1.5 });
      }
      const nx = -Math.sin(a.angle) * roadWidth * 0.46;
      const ny = Math.cos(a.angle) * roadWidth * 0.46;
      if (i % 3 === 0) {
        paint.drawLine({ x1: a.x + nx, y1: a.y + ny, x2: b.x + nx, y2: b.y + ny, strokeStyle: EDGE, lineWidth: 1 });
        paint.drawLine({ x1: a.x - nx, y1: a.y - ny, x2: b.x - nx, y2: b.y - ny, strokeStyle: EDGE, lineWidth: 1 });
      }
    }

    for (const lamp of this.lamps!) {
      paint.drawArc({
        x: lamp.x, y: lamp.y + height * 0.03, radius: roadWidth * 1.4,
        fillStyle: {
          type: 'radial', x: lamp.x, y: lamp.y + height * 0.03, r0: 0, r1: roadWidth * 1.4,
          stops: [
            { offset: 0, color: 'rgba(255, 214, 150, 0.22)' },
            { offset: 1, color: 'rgba(255, 214, 150, 0)' }
          ]
        }
      });
      paint.drawArc({ x: lamp.x, y: lamp.y, radius: 1.6, fillStyle: '#ffd996' });
    }

    this.#car(paint, this.#pose(this.t), '#ff5a4e', roadWidth, true);
    this.#car(paint, this.#pose(this.chaser), '#ffc94e', roadWidth, false);
  }

  #road(paint: UIPainter, roadWidth: number): void {
    for (let i = 0; i < this.path.length - 1; i++) {
      const a = this.path[i]!;
      const b = this.path[i + 1]!;
      paint.drawLine({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, strokeStyle: ASPHALT, lineWidth: roadWidth });
    }
  }

  #car(paint: UIPainter, pose: Pose, color: string, roadWidth: number, beams: boolean): void {
    const size = roadWidth * 0.42;
    const cos = Math.cos(pose.angle);
    const sin = Math.sin(pose.angle);
    const at = (along: number, across: number) => ({ x: pose.x + cos * along - sin * across, y: pose.y + sin * along + cos * across });
    if (beams) {
      for (const side of [-0.35, 0.35]) {
        const origin = at(size * 0.9, size * side);
        const reach = roadWidth * 3.4;
        const spread = 0.28;
        paint.drawPath({
          points: [
            origin,
            { x: origin.x + Math.cos(pose.angle - spread) * reach, y: origin.y + Math.sin(pose.angle - spread) * reach },
            { x: origin.x + Math.cos(pose.angle + spread) * reach, y: origin.y + Math.sin(pose.angle + spread) * reach }
          ],
          closed: true,
          fillStyle: 'rgba(255, 238, 190, 0.14)',
          globalAlpha: pose.alpha
        });
      }
    }
    paint.drawPath({
      points: [at(size, -size * 0.55), at(size, size * 0.55), at(-size, size * 0.55), at(-size, -size * 0.55)],
      closed: true, fillStyle: color, globalAlpha: pose.alpha
    });
    const nose = at(size, 0);
    paint.drawArc({ x: nose.x, y: nose.y, radius: size * 0.3, fillStyle: '#fff2cf', globalAlpha: pose.alpha });
  }
}
