import { Entity, type ActorBody, type ActorOptions, type ActorSprite, type Camera, type CameraBounds, type M2D } from 'm2d-engine';
import type { BaseRenderer, TextureSource } from 'm2d-engine/renderers';
import { s } from 'm2d-engine/schema';
import { makeRng, range, type Rng } from 'm2d-kit/random';

/**
 * Beeline's meadow, in depth and in time.
 *
 * Six planes, each sliding at its own fraction of the camera's travel:
 *
 *   0.0   the sky        a gradient that keeps the run's time: golden hour
 *                        at the gate, violet dusk at the hive. The sun sets
 *                        over the length of the lane, with god rays while
 *                        it is high and a swollen red disc as it lands
 *   0.06  the treeline   hazed violet-grey crowns past the fields
 *   0.15  far verge      pale honey clumps, behind a band of aerial haze
 *   0.45  mid verge      olive-gold grasses and flower stands
 *   1.0   the verge      the green bank the flowers grow from
 *   1.3   foreground     deep blades sweeping past, fireflies once the
 *                        light goes, and the dusk itself as a scrim
 *
 * `Meadow` draws under every actor (zIndex 0, depth -Infinity);
 * `ForeMeadow` over them (zIndex 6). Both read the camera and the wall
 * clock freely: presentation only, nothing the simulation sees.
 */

/** Where the run is, 0 at the gate to 1 with the camera parked at the hive at the lane's end. */
export function progress(game: M2D): number {
  const length = game.options.worldWidth;
  return Math.min(1, Math.max(0, ((game.camera as Camera).x - 480) / (length - 960)));
}

/** Lerp two hex colours; cheap enough to run per frame. */
export function mixColor(a: string, b: string, t: number): string {
  const ah = parseInt(a.slice(1), 16), bh = parseInt(b.slice(1), 16);
  const channel = (shift: number) => Math.round(((ah >> shift) & 255) + (((bh >> shift) & 255) - ((ah >> shift) & 255)) * t);
  return `rgb(${channel(16)}, ${channel(8)}, ${channel(0)})`;
}

/** The sky's three stops, by time of day. */
const SKY = {
  top: ['#8fc0d8', '#39355e'],
  mid: ['#ffe2a6', '#a35a84'],
  low: ['#ffd98f', '#ff9e5e']
} as const;

/** One silhouette of a strip. */
interface Clump { x: number; size: number; sprite: TextureSource | null | undefined; sway: number }

interface Strip {
  clumps: Clump[];
  period: number;
  parallax: number;
  baseY: number;
  floor: number;
  swayAmount?: number;
  alpha?: number;
  contactShadow?: number;
  shadowLean?: number;
}

/** A parallax plane's world shift: where its point q lands, given the camera. */
function shift(camera: Camera, parallax: number): number {
  return camera.x * (1 - parallax);
}

/**
 * Lay a periodic strip of clumps: seeded sizes and spacing, one period.
 * `sprites` are the plane's silhouettes, as the scene handed them over
 * (and nulls in a headless game, which never draws).
 */
function makeStrip(
  rng: Rng, period: number, sprites: readonly (TextureSource | null)[], minSize: number, maxSize: number, spacingMin = 0.45, spacingMax = 0.8
): Clump[] {
  const clumps: Clump[] = [];
  for (let x = 0; x < period;) {
    const size = range(rng, minSize, maxSize);
    clumps.push({ x, size, sprite: sprites[Math.floor(range(rng, 0, sprites.length)) % sprites.length], sway: range(rng, 0, Math.PI * 2) });
    x += size * range(rng, spacingMin, spacingMax);
  }
  return clumps;
}

/** Draw one strip, repeated across the view at its parallax. */
function drawStrip(
  renderer: BaseRenderer, camera: Camera, area: CameraBounds, time: number,
  { clumps, period, parallax, baseY, floor, swayAmount = 0.03, alpha = 1, contactShadow = 0, shadowLean = 0 }: Strip
): void {
  const offset = shift(camera, parallax);
  const left = area.left - offset;
  const first = Math.floor((left - 400) / period) * period;
  for (let px = first; px < left + (area.right - area.left) + 400; px += period) {
    for (const clump of clumps) {
      const x = px + clump.x + offset;
      if (x < area.left - clump.size || x > area.right + clump.size) continue;
      const image = clump.sprite;
      if (!image) continue;
      const sway = Math.sin(time * 0.7 + clump.sway) * swayAmount;
      // The clump's shadow pools at its roots and leans away from the sun,
      // longer as it sets.
      if (contactShadow > 0) {
        renderer.pushTransform({ x: x - clump.size * 0.1 - shadowLean, y: Math.min(baseY, floor - 6), scaleX: 1, scaleY: 0.22 });
        renderer.drawArc({
          x: 0, y: 0, radius: clump.size * (0.3 + shadowLean * 0.004),
          fillStyle: `rgba(26, 36, 18, ${contactShadow})`
        });
        renderer.popTransform();
      }
      renderer.pushTransform({ x, y: baseY, rotation: sway });
      renderer.drawSprite({
        image, x: 0, y: -clump.size / 2,
        tileWidth: image.width, tileHeight: image.height,
        width: clump.size, height: clump.size,
        globalAlpha: alpha
      });
      renderer.popTransform();
    }
  }
}

/** The silhouettes a parallax plane is populated from: a list of images the scene names. */
const plane = (description: string) => s.array(s.ref('image'), { description });

export class Meadow extends Entity {
  /** It paints the view, not its body: never culled (core/viewCull.js). */
  override get drawBounds(): null {
    return null;
  }

  static override properties = {
    trees: plane('The treeline past the fields'),
    far: plane('The far grass and bushes'),
    mid: plane('The middle distance'),
    verge: plane('The verge the flowers grow from'),
    seed: s.integer({ min: 0, initial: 0x5eed5, description: 'Which scatter of clumps' })
  };

  override name = 'Meadow';
  treePeriod: number;
  trees: Clump[];
  farPeriod: number;
  far: Clump[];
  midPeriod: number;
  mid: Clump[];
  vergePeriod: number;
  verge: Clump[];
  clouds: Array<{ y: number; scale: number; speed: number; at: number }>;
  seeds: Array<{ phase: number; speed: number; y: number; wobble: number }>;
  /** The first stars, pinned to the view, out once the sun is low. */
  stars: Array<{ at: number; y: number; size: number; twinkle: number }>;

  constructor(body: ActorBody, sprite: ActorSprite, game: M2D, options: ActorOptions<typeof Meadow> = {}) {
    super(body, sprite, game);
    body.setCollisionFilter({ category: 0, mask: 0 });
    this.zIndex = 0;
    this.depth = -Infinity;

    const rng = makeRng(options.seed ?? 0x5eed5);
    this.treePeriod = 3000;
    this.trees = makeStrip(rng, this.treePeriod, options.trees ?? [], 140, 240, 0.5, 1);
    this.farPeriod = 2400;
    this.far = makeStrip(rng, this.farPeriod, options.far ?? [], 80, 150);
    this.midPeriod = 1800;
    this.mid = makeStrip(rng, this.midPeriod, options.mid ?? [], 90, 160, 0.6, 1.1);
    this.vergePeriod = 1400;
    this.verge = makeStrip(rng, this.vergePeriod, options.verge ?? [], 56, 100, 0.55, 1);

    this.clouds = Array.from({ length: 3 }, (_, i) => ({
      y: 48 + i * 52 + range(rng, -14, 14),
      scale: range(rng, 0.8, 1.5),
      speed: range(rng, 5, 11),
      at: range(rng, 0, 1)
    }));
    this.seeds = Array.from({ length: 10 }, () => ({
      phase: range(rng, 0, Math.PI * 2),
      speed: range(rng, 10, 22),
      y: range(rng, 90, 420),
      wobble: range(rng, 14, 30)
    }));
    this.stars = Array.from({ length: 42 }, () => ({
      at: rng(),
      y: range(rng, 0.03, 0.5),
      size: range(rng, 0.7, 1.5),
      twinkle: range(rng, 0, Math.PI * 2)
    }));
  }

  override draw(): void {
    const floor = this.game.options.worldHeight;
    const game = this.game;
    const renderer = game.renderer;
    const camera = game.camera as Camera;
    const area = camera.getVisibleArea();
    const time = game.time.elapsed;
    const width = area.right - area.left;
    const t = progress(this.game);

    // The sky keeps the run's time: gold at the gate, violet at the hive.
    renderer.drawRect({
      x: area.left, y: area.top, width, height: floor,
      fillStyle: {
        type: 'linear', x0: 0, y0: area.top, x1: 0, y1: floor,
        stops: [
          { offset: 0, color: mixColor(SKY.top[0], SKY.top[1], t) },
          { offset: 0.55, color: mixColor(SKY.mid[0], SKY.mid[1], t) },
          { offset: 1, color: mixColor(SKY.low[0], SKY.low[1], t) }
        ]
      }
    });

    // The sun goes down over the lane: higher, whiter and raying at the
    // start; swollen, red and half into the verge by the hive.
    const sunX = area.left + width * 0.74;
    const sunY = area.top + 104 + t * 300;
    const sunR = 34 + t * 26;
    const sunColor = mixColor('#fff8e2', '#ffac60', t);
    renderer.drawArc({
      x: sunX, y: sunY, radius: sunR * 4.2,
      fillStyle: {
        type: 'radial', x: sunX, y: sunY, r0: sunR * 0.8, r1: sunR * 4.2,
        stops: [
          { offset: 0, color: `rgba(255, ${210 - t * 60}, ${150 - t * 60}, 0.55)` },
          { offset: 1, color: 'rgba(255, 200, 140, 0)' }
        ]
      },
      blend: 'additive'
    });
    // God rays while the sun is high, swinging slowly.
    const rayAlpha = 0.07 * (1 - t * 0.8);
    if (rayAlpha > 0.015) {
      for (let i = 0; i < 6; i++) {
        const angle = time * 0.03 + i * (Math.PI / 3);
        const reach = width * 0.9;
        renderer.drawPath({
          points: [
            { x: sunX, y: sunY },
            { x: sunX + Math.cos(angle) * reach, y: sunY + Math.sin(angle) * reach },
            { x: sunX + Math.cos(angle + 0.1) * reach, y: sunY + Math.sin(angle + 0.1) * reach }
          ],
          fillStyle: `rgba(255, 236, 190, ${rayAlpha})`,
          blend: 'additive'
        });
      }
    }
    renderer.drawArc({ x: sunX, y: sunY, radius: sunR, fillStyle: sunColor });

    // The first stars through the fading blue.
    const starAlpha = Math.max(0, (t - 0.5) / 0.5);
    if (starAlpha > 0) {
      for (const star of this.stars) {
        const twinkle = 0.55 + 0.45 * Math.sin(time * 1.3 + star.twinkle);
        renderer.drawArc({
          x: area.left + star.at * width, y: area.top + star.y * floor,
          radius: star.size,
          fillStyle: '#fff6e8',
          globalAlpha: starAlpha * twinkle * (0.9 - star.y)
        });
      }
    }

    // Clouds, under-lit as the light lowers.
    for (const cloud of this.clouds) {
      const span = width + 500;
      const x = area.left - 250 + (((cloud.at * span) + time * cloud.speed) % span + span) % span;
      renderer.pushTransform({ x, y: area.top + cloud.y, scaleX: cloud.scale, scaleY: cloud.scale * 0.42 });
      const tone = mixColor('#fffcf0', '#f0a87e', t);
      for (const [dx, r, a] of [[0, 90, 0.75], [70, 60, 0.65], [-75, 55, 0.6]] as const) {
        renderer.drawArc({ x: dx, y: 0, radius: r, fillStyle: tone, globalAlpha: a * (1 - t * 0.25) });
      }
      renderer.popTransform();
    }

    // The treeline past the fields, sunk in haze.
    drawStrip(renderer, camera, area, time, {
      floor,
      clumps: this.trees, period: this.treePeriod, parallax: 0.06, baseY: floor - 118, swayAmount: 0.008, alpha: 0.85
    });
    // Aerial perspective: the sky laid thinly back over the distance.
    renderer.drawRect({
      x: area.left, y: floor - 230, width, height: 230,
      fillStyle: {
        type: 'linear', x0: 0, y0: floor - 230, x1: 0, y1: floor - 40,
        stops: [
          { offset: 0, color: 'rgba(255, 220, 160, 0)' },
          { offset: 1, color: mixColor('#ffdfa2', '#b06a6e', t).replace('rgb', 'rgba').replace(')', ', 0.42)') }
        ]
      }
    });

    drawStrip(renderer, camera, area, time, {
      floor,
      clumps: this.far, period: this.farPeriod, parallax: 0.15, baseY: floor - 86, swayAmount: 0.015, alpha: 0.92
    });
    drawStrip(renderer, camera, area, time, {
      floor,
      clumps: this.mid, period: this.midPeriod, parallax: 0.45, baseY: floor - 38, swayAmount: 0.02,
      contactShadow: 0.16, shadowLean: 4 + t * 10
    });

    // The verge the flowers grow from, its lip catching the low sun.
    renderer.drawRect({
      x: area.left, y: floor - 34, width, height: 34,
      fillStyle: {
        type: 'linear', x0: 0, y0: floor - 34, x1: 0, y1: floor,
        stops: [{ offset: 0, color: '#6aa14a' }, { offset: 1, color: '#41712c' }]
      }
    });
    renderer.drawRect({
      x: area.left, y: floor - 35, width, height: 2.5,
      fillStyle: mixColor('#b8d87e', '#8a6a9a', t), globalAlpha: 0.8
    });
    drawStrip(renderer, camera, area, time, {
      floor,
      clumps: this.verge, period: this.vergePeriod, parallax: 1, baseY: floor + 4,
      contactShadow: 0.28, shadowLean: 6 + t * 16
    });

    // Dandelion seeds on the air, backlit.
    for (const seed of this.seeds) {
      const span = width + 160;
      const x = area.left - 80 + ((seed.phase * 300 + time * seed.speed) % span + span) % span;
      const y = seed.y + Math.sin(time * 0.8 + seed.phase) * seed.wobble;
      renderer.drawArc({ x, y, radius: 2.2, fillStyle: 'rgba(255, 253, 244, 0.85)', blend: 'additive' });
      renderer.drawArc({ x, y: y + 3.4, radius: 1, fillStyle: 'rgba(120, 110, 80, 0.5)' });
    }
  }
}

export class ForeMeadow extends Entity {
  /** It paints the view, not its body: never culled (core/viewCull.js). */
  override get drawBounds(): null {
    return null;
  }

  static override properties = {
    fore: plane('The grass and bushes the lane is seen through'),
    seed: s.integer({ min: 0, initial: 0x0f0e, description: 'Which scatter of clumps' })
  };

  override name = 'ForeMeadow';
  period: number;
  clumps: Clump[];
  fireflies: Array<{ at: number; y: number; fx: number; fy: number; phase: number; blinkRate: number }>;

  constructor(body: ActorBody, sprite: ActorSprite, game: M2D, options: ActorOptions<typeof ForeMeadow> = {}) {
    super(body, sprite, game);
    body.setCollisionFilter({ category: 0, mask: 0 });
    this.zIndex = 6;
    this.depth = Infinity;
    const rng = makeRng(options.seed ?? 0x0f0e);
    this.period = 2600;
    this.clumps = makeStrip(rng, this.period, options.fore ?? [], 150, 260, 1.8, 3.2);
    this.fireflies = Array.from({ length: 14 }, (_, i) => ({
      at: range(rng, 0, 1),
      y: range(rng, 220, 480),
      fx: range(rng, 0.06, 0.14),
      fy: range(rng, 0.1, 0.2),
      phase: range(rng, 0, Math.PI * 2),
      blinkRate: range(rng, 0.6, 1.4)
    }));
  }

  override draw(): void {
    const floor = this.game.options.worldHeight;
    const game = this.game;
    const renderer = game.renderer;
    const camera = game.camera as Camera;
    const area = camera.getVisibleArea();
    const time = game.time.elapsed;
    const width = area.right - area.left;
    const t = progress(this.game);

    drawStrip(renderer, camera, area, time, {
      floor,
      clumps: this.clumps, period: this.period, parallax: 1.3, baseY: floor + 56, swayAmount: 0.04
    });

    // The dusk itself: a violet scrim rising with the run, under the HUD
    // and over the world.
    if (t > 0.02) {
      renderer.drawRect({
        x: area.left, y: area.top, width, height: floor,
        fillStyle: `rgba(44, 34, 84, ${0.26 * t})`
      });
      renderer.drawRect({
        x: area.left, y: area.top, width, height: floor,
        fillStyle: `rgba(255, 120, 60, ${0.05 * t})`, blend: 'additive'
      });
    }

    // Fireflies, out once the light goes, drifting over the verge.
    const glow = Math.max(0, (t - 0.55) / 0.45);
    if (glow > 0) {
      for (const fly of this.fireflies) {
        const x = area.left + ((fly.at + time * fly.fx * 0.05) % 1 + 1) % 1 * width;
        const y = fly.y + Math.sin(time * fly.fy * Math.PI * 2 + fly.phase) * 30;
        const blink = 0.4 + 0.6 * Math.max(0, Math.sin(time * fly.blinkRate + fly.phase));
        const alpha = glow * blink;
        renderer.drawArc({
          x, y, radius: 7,
          fillStyle: {
            type: 'radial', x, y, r0: 0, r1: 7,
            stops: [{ offset: 0, color: `rgba(200, 255, 140, ${0.5 * alpha})` }, { offset: 1, color: 'rgba(200, 255, 140, 0)' }]
          },
          blend: 'additive'
        });
        renderer.drawArc({ x, y, radius: 1.6, fillStyle: `rgba(226, 255, 170, ${alpha})` });
        if (blink > 0.7) {
          renderer.drawLight({ x, y, radius: 46, color: '#c8ff8c', intensity: 0.5 * alpha });
        }
      }
    }
  }
}
