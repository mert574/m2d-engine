/**
 * Track geometry: a closed centreline spline with a width at every point.
 *
 * A map authors a loop of control points `{x, y, w}` (w = half-width of the
 * asphalt). This resamples it into dense, evenly spaced samples carrying
 * position, tangent, normal, width and cumulative distance, and derives
 * everything the game needs from that one source: the road surface to draw,
 * the walls to collide with, where a prop at "60% around, left shoulder"
 * actually sits, and which pieces are near the camera this frame.
 *
 * Everything here is plain geometry computed once per map load — nothing
 * random, nothing per-frame — so a track is identical on every machine,
 * which the replays depend on.
 *
 * The control points are the scene's `road` path (see `trackFor`), so the
 * road a circuit drives is the one its file draws and the editor edits.
 */

import type { Scene } from 'm2d-engine';

/** A control point of the road: where it is, and the half-width of the asphalt there. */
export interface RoadPoint { x: number; y: number; w?: number }
type WidePoint = Required<RoadPoint>;

/** A point of the centreline: its width, its distance along the lap, and the road's tangent and normal there. */
export interface Sample {
  x: number; y: number; w: number; s: number;
  tx: number; ty: number;
  nx: number; ny: number;
}

/** A straight piece of barrier, by its centre. `side` is 1 on the right of the driving direction. */
export interface Wall { x: number; y: number; angle: number; length: number; side: number }

/** A pose on the track; see `Track.pose`. */
export interface TrackPose { x: number; y: number; angle: number; width: number; sample: Sample }

/** Indices into a track's samples or walls, by culling cell. */
type Buckets = Map<string, number[]>;

/** Distance between samples along the centreline, px. */
const SAMPLE_SPACING = 22;
/** One wall piece per this many px of edge. */
const WALL_SPACING = 56;
/** Wall collision thickness, px. */
const WALL_THICKNESS = 18;
/** Culling grid cell, px. */
const BUCKET = 256;
/** Half-width of the asphalt when no point of the road gives one, px. */
const DEFAULT_WIDTH = 100;

/** The loop with a half-width on every point: a point without one blends its nearest neighbours' that have one. */
function withWidths(controls: RoadPoint[]): WidePoint[] {
  const n = controls.length;
  const known = (i: number) => Number.isFinite(controls[((i % n) + n) % n]!.w);
  if (!controls.some((_, i) => known(i))) return controls.map((point) => ({ ...point, w: DEFAULT_WIDTH }));
  return controls.map((point, i) => {
    if (known(i)) return { ...point } as WidePoint;
    let back = 1;
    while (!known(i - back)) back++;
    let ahead = 1;
    while (!known(i + ahead)) ahead++;
    const from = controls[(i - back + n) % n]!.w!;
    const to = controls[(i + ahead) % n]!.w!;
    return { ...point, w: from + (to - from) * (back / (back + ahead)) };
  });
}

/** Catmull-Rom point for segment p1→p2 at parameter u. */
function catmullRom(p0: WidePoint, p1: WidePoint, p2: WidePoint, p3: WidePoint, u: number): WidePoint {
  const u2 = u * u;
  const u3 = u2 * u;
  const f = (a: number, b: number, c: number, d: number) =>
    0.5 * ((2 * b) + (-a + c) * u + (2 * a - 5 * b + 4 * c - d) * u2 + (-a + 3 * b - 3 * c + d) * u3);
  return {
    x: f(p0.x, p1.x, p2.x, p3.x),
    y: f(p0.y, p1.y, p2.y, p3.y),
    w: f(p0.w, p1.w, p2.w, p3.w)
  };
}

export class Track {
  /** The control points, each with its width: the scene's road path, kept for anyone redrawing it. */
  controls: WidePoint[];
  samples: Sample[];
  /** The lap, px. */
  length: number;
  walls: Wall[];
  buckets: { samples: Buckets; walls: Buckets };
  bounds: { left: number; top: number; right: number; bottom: number };

  /**
   * @param controls - The closed loop, in driving order. The lap runs from
   *   the first point; a point without a width takes its neighbours'.
   */
  constructor(controls: RoadPoint[]) {
    this.controls = withWidths(controls);
    this.samples = this.#sample(this.controls);
    this.length = this.samples[this.samples.length - 1]!.s +
      Math.hypot(this.samples[0]!.x - this.samples[this.samples.length - 1]!.x,
        this.samples[0]!.y - this.samples[this.samples.length - 1]!.y);

    this.walls = this.#buildWalls();
    this.buckets = this.#bucketize();

    const xs = this.samples.map((p) => p.x);
    const ys = this.samples.map((p) => p.y);
    const w = Math.max(...this.samples.map((p) => p.w));
    this.bounds = {
      left: Math.min(...xs) - w - 400,
      top: Math.min(...ys) - w - 400,
      right: Math.max(...xs) + w + 400,
      bottom: Math.max(...ys) + w + 400
    };
  }

  #sample(controls: WidePoint[]): Sample[] {
    const n = controls.length;
    const samples: Sample[] = [];
    let s = 0;
    let prev: WidePoint | null = null;
    for (let i = 0; i < n; i++) {
      const p0 = controls[(i - 1 + n) % n]!;
      const p1 = controls[i]!;
      const p2 = controls[(i + 1) % n]!;
      const p3 = controls[(i + 2) % n]!;
      const segLength = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      const steps = Math.max(2, Math.ceil(segLength / SAMPLE_SPACING));
      for (let k = 0; k < steps; k++) {
        const point = catmullRom(p0, p1, p2, p3, k / steps);
        if (prev) s += Math.hypot(point.x - prev.x, point.y - prev.y);
        samples.push({ ...point, s } as Sample);
        prev = point;
      }
    }
    // Tangents from neighbours, wrapping; normals point to the right of the
    // driving direction (y-down world, so right of travel is +90°).
    const m = samples.length;
    for (let i = 0; i < m; i++) {
      const a = samples[(i - 1 + m) % m]!;
      const b = samples[(i + 1) % m]!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      const sample = samples[i]!;
      sample.tx = dx / len;
      sample.ty = dy / len;
      sample.nx = -sample.ty;
      sample.ny = sample.tx;
    }
    return samples;
  }

  /** The sample nearest to `s` along the lap, wrapping. */
  at(s: number): Sample {
    const wrapped = ((s % this.length) + this.length) % this.length;
    // Samples are even enough that a proportional guess lands within a few
    // entries; walk from there.
    let i = Math.min(this.samples.length - 1,
      Math.floor((wrapped / this.length) * this.samples.length));
    while (i > 0 && this.samples[i]!.s > wrapped) i--;
    while (i < this.samples.length - 1 && this.samples[i + 1]!.s <= wrapped) i++;
    return this.samples[i]!;
  }

  /**
   * A world pose on the track: `t` is the lap fraction (0..1 from the start
   * line), `offset` px to the right of the driving direction (negative =
   * left). Props, lamps, gates and grids are all placed with this.
   */
  pose(t: number, offset = 0): TrackPose {
    const sample = this.at(t * this.length);
    return {
      x: sample.x + sample.nx * offset,
      y: sample.y + sample.ny * offset,
      angle: Math.atan2(sample.ty, sample.tx),
      width: sample.w,
      sample
    };
  }

  /** Index of the sample nearest a world point (coarse, bucketed). */
  nearest(x: number, y: number): number {
    const key = `${Math.floor(x / BUCKET)},${Math.floor(y / BUCKET)}`;
    let candidates = this.buckets.samples.get(key);
    if (!candidates) {
      // Off the grid (deep off-road): scan everything, it is rare.
      candidates = this.samples.map((_, i) => i);
    }
    let best = 0;
    let bestD = Infinity;
    for (const i of candidates) {
      const sample = this.samples[i]!;
      const d = (sample.x - x) ** 2 + (sample.y - y) ** 2;
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  /** Whether a world point is on the asphalt (within the width). */
  onRoad(x: number, y: number, margin = 0): boolean {
    const sample = this.samples[this.nearest(x, y)]!;
    const d = Math.hypot(sample.x - x, sample.y - y);
    return d <= sample.w + margin;
  }

  #buildWalls(): Wall[] {
    const walls: Wall[] = [];
    for (const side of [-1, 1]) {
      let run = 0;
      let start: { x: number; y: number } | null = null;
      const edge = (sample: Sample) => ({
        x: sample.x + sample.nx * side * (sample.w + WALL_THICKNESS / 2),
        y: sample.y + sample.ny * side * (sample.w + WALL_THICKNESS / 2)
      });
      for (let i = 0; i <= this.samples.length; i++) {
        const sample = this.samples[i % this.samples.length]!;
        const here = edge(sample);
        // A run carried across a bad sample never closes until the loop
        // does, as one piece spanning the road.
        if (!Number.isFinite(here.x) || !Number.isFinite(here.y)) { start = null; continue; }
        if (!start) { start = here; run = 0; continue; }
        run += Math.hypot(here.x - start.x, here.y - start.y);
        if (run >= WALL_SPACING || i === this.samples.length) {
          const cx = (start.x + here.x) / 2;
          const cy = (start.y + here.y) / 2;
          const length = Math.hypot(here.x - start.x, here.y - start.y);
          if (length > 4) {
            walls.push({
              x: cx, y: cy,
              angle: Math.atan2(here.y - start.y, here.x - start.x),
              // A little overlap so corners leave no gaps to escape through.
              length: length + 10,
              side
            });
          }
          start = here;
          run = 0;
        }
      }
    }
    return walls;
  }

  #bucketize(): { samples: Buckets; walls: Buckets } {
    const samples: Buckets = new Map();
    const walls: Buckets = new Map();
    const push = (map: Buckets, x: number, y: number, value: number) => {
      const key = `${Math.floor(x / BUCKET)},${Math.floor(y / BUCKET)}`;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(value);
    };
    // A sample is findable from any cell its width reaches into, so
    // `nearest` works from the shoulder and the walls, not just the line.
    this.samples.forEach((sample, i) => {
      const reach = sample.w + BUCKET / 2;
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          push(samples, sample.x + dx * reach, sample.y + dy * reach, i);
        }
      }
    });
    this.walls.forEach((wall, i) => push(walls, wall.x, wall.y, i));
    return { samples, walls };
  }

  /** Indices of samples within `radius` of a point — the draw cull. */
  samplesNear(x: number, y: number, radius: number): Set<number> {
    const result = new Set<number>();
    const r = Math.ceil(radius / BUCKET);
    const cx = Math.floor(x / BUCKET);
    const cy = Math.floor(y / BUCKET);
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -r; dy <= r; dy++) {
        const cell = this.buckets.samples.get(`${cx + dx},${cy + dy}`);
        if (cell) for (const i of cell) result.add(i);
      }
    }
    return result;
  }

  /** Walls within `radius` of a point — collision visuals and shadow casters. */
  wallsNear(x: number, y: number, radius: number): Wall[] {
    const result: Wall[] = [];
    const r = Math.ceil(radius / BUCKET) + 1;
    const cx = Math.floor(x / BUCKET);
    const cy = Math.floor(y / BUCKET);
    const r2 = radius * radius;
    for (let dx = -r; dx <= r; dx++) {
      for (let dy = -r; dy <= r; dy++) {
        const cell = this.buckets.walls.get(`${cx + dx},${cy + dy}`);
        if (!cell) continue;
        for (const i of cell) {
          const wall = this.walls[i]!;
          const d2 = (wall.x - x) ** 2 + (wall.y - y) ** 2;
          if (d2 <= r2) result.push(wall);
        }
      }
    }
    return result;
  }
}

export { WALL_THICKNESS, WALL_SPACING };

/** Each scene's tracks, one per path name, built once. */
const tracks = new WeakMap<Scene, Map<string, Track>>();

/**
 * The track of a loaded scene: its `road` path, whose points carry the
 * half-width of the asphalt. Built on the first ask and kept for the
 * scene's life, so the director, the road and the car all measure against
 * one piece of geometry.
 *
 * @param name - Which of the scene's paths is the road
 */
export function trackFor(scene: Scene, name = 'road'): Track {
  if (!tracks.has(scene)) tracks.set(scene, new Map());
  const byName = tracks.get(scene)!;
  if (!byName.has(name)) {
    const road = scene.paths.get(name);
    if (!road) throw new Error(`Night Circuit: scene '${scene.config.name}' has no '${name}' path`);
    byName.set(name, new Track(road.points));
  }
  return byName.get(name)!;
}
