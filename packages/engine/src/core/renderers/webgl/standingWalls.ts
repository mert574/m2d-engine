/**
 * What one light does to walls that stand up out of the ground plane.
 *
 * The light map is flat, but the picture it multiplies is not: a wall drawn
 * standing covers ground behind it with its sides and its top, and each of
 * those meets the light its own way. A side is lit when the light is in front
 * of it and nothing on the ground is between them; a top is lit when the light
 * hangs above it.
 *
 * Positions are in the light map's own space, and `up` is the screen's way up
 * in it.
 */

export interface StandingWall {
  /** Its foot on the ground: a convex outline, x and y in turn. */
  points: Float32Array | number[];
  /** From a point of the foot to the same point of the top. */
  rise: readonly [number, number];
}

/** A light over the ground: where its foot is, and how far up it hangs. */
export interface StandingLight {
  x: number;
  y: number;
  rise: number;
  radius: number;
}

/**
 * Walls that can be marked together: every `dark` triangle first, then every
 * `lit` one. Batches go back to front, so a near wall covers a far one.
 */
export interface WallBatch {
  dark: number[];
  lit: number[];
}

interface Box { minX: number; minY: number; maxX: number; maxY: number }

/** How far off a face's own line a point must be to stand in front of it. */
const IN_FRONT = 0.01;

/** Whether a point is inside an outline. */
export function insideOutline(points: ArrayLike<number>, x: number, y: number): boolean {
  let inside = false;
  for (let i = 0, j = points.length - 2; i < points.length; j = i, i += 2) {
    const ax = points[i]!, ay = points[i + 1]!, bx = points[j]!, by = points[j + 1]!;
    if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
  }
  return inside;
}

/** Whichever way round an outline goes, 1 or -1. */
function winding(points: ArrayLike<number>): number {
  let area = 0;
  for (let i = 0, j = points.length - 2; i < points.length; j = i, i += 2) {
    area += points[j]! * points[i + 1]! - points[i]! * points[j + 1]!;
  }
  return area < 0 ? -1 : 1;
}

/**
 * The part of a face's foot that `blocker` hides from the light, as distances
 * along it, or null. `along` and `out` are the face's own axes: along the foot
 * and away from the wall.
 */
function hiddenSpan(
  blocker: ArrayLike<number>, originX: number, originY: number,
  along: readonly [number, number], out: readonly [number, number],
  lightAlong: number, lightOut: number
): [number, number] | null {
  const far = lightOut - IN_FRONT;
  let from = Infinity;
  let to = -Infinity;
  const cast = (u: number, v: number): void => {
    const hit = lightAlong + ((u - lightAlong) * lightOut) / (lightOut - v);
    from = Math.min(from, hit);
    to = Math.max(to, hit);
  };
  for (let i = 0, j = blocker.length - 2; i < blocker.length; j = i, i += 2) {
    const ax = blocker[j]! - originX, ay = blocker[j + 1]! - originY;
    const bx = blocker[i]! - originX, by = blocker[i + 1]! - originY;
    const au = ax * along[0] + ay * along[1], av = ax * out[0] + ay * out[1];
    const bu = bx * along[0] + by * along[1], bv = bx * out[0] + by * out[1];
    // Only what lies between the face and the light can hide one from the other.
    if (Math.max(av, bv) < IN_FRONT || Math.min(av, bv) > far) continue;
    const slope = bv === av ? 0 : (bu - au) / (bv - av);
    const start = Math.min(far, Math.max(IN_FRONT, av));
    const end = Math.min(far, Math.max(IN_FRONT, bv));
    cast(au + (start - av) * slope, start);
    cast(bu + (end - bv) * slope, end);
  }
  return from < to ? [from, to] : null;
}

/** Whether a disc reaches into a box. */
const reaches = (x: number, y: number, radius: number, box: Box): boolean =>
  Math.hypot(Math.max(box.minX - x, 0, x - box.maxX), Math.max(box.minY - y, 0, y - box.maxY)) < radius;

/** What is left of `0..length` once every hidden span is taken out. */
function litSpans(length: number, hidden: Array<[number, number]>): Array<[number, number]> {
  hidden.sort((a, b) => a[0] - b[0]);
  const lit: Array<[number, number]> = [];
  let at = 0;
  for (const [from, to] of hidden) {
    if (from > at) lit.push([at, Math.min(from, length)]);
    at = Math.max(at, to);
    if (at >= length) return lit;
  }
  lit.push([at, length]);
  return lit;
}

function pushQuad(out: number[], ax: number, ay: number, bx: number, by: number, rise: readonly [number, number]): void {
  const [rx, ry] = rise;
  out.push(ax, ay, bx, by, bx + rx, by + ry, ax, ay, bx + rx, by + ry, ax + rx, ay + ry);
}

function boxOf(triangles: number[]): Box {
  const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (let i = 0; i < triangles.length; i += 2) {
    box.minX = Math.min(box.minX, triangles[i]!);
    box.maxX = Math.max(box.maxX, triangles[i]!);
    box.minY = Math.min(box.minY, triangles[i + 1]!);
    box.maxY = Math.max(box.maxY, triangles[i + 1]!);
  }
  return box;
}

/** Boxes that only share an edge do not overlap; neighbours in a run do that. */
const overlap = (a: Box, b: Box): boolean =>
  a.minX < b.maxX - IN_FRONT && b.minX < a.maxX - IN_FRONT && a.minY < b.maxY - IN_FRONT && b.minY < a.maxY - IN_FRONT;

/**
 * The marks `light` leaves on `walls`: what each covers, and which of that it
 * reaches.
 *
 * @param blockers - Outlines on the ground that can hide a wall from the light
 * @param up - The screen's way up, a unit vector
 */
export function markWalls(
  light: StandingLight, walls: StandingWall[], blockers: Array<ArrayLike<number>>, up: readonly [number, number]
): WallBatch[] {
  const nearness = (wall: StandingWall): number => {
    let nearest = -Infinity;
    for (let i = 0; i < wall.points.length; i += 2) {
      nearest = Math.max(nearest, -(wall.points[i]! * up[0] + wall.points[i + 1]! * up[1]));
    }
    return nearest;
  };
  const ordered = walls.map(wall => ({ wall, near: nearness(wall) })).sort((a, b) => a.near - b.near);

  const hungX = light.x + up[0] * light.rise;
  const hungY = light.y + up[1] * light.rise;
  const batches: WallBatch[] = [];
  let litBoxes: Box[] = [];
  for (const { wall } of ordered) {
    const { points, rise } = wall;
    const dark: number[] = [];
    const lit: number[][] = [];

    const top: number[] = [];
    for (let i = 2; i + 3 < points.length; i += 2) {
      for (const p of [0, i, i + 2]) top.push(points[p]! + rise[0], points[p + 1]! + rise[1]);
    }
    if (light.rise > Math.hypot(rise[0], rise[1])) lit.push(top);
    dark.push(...top);

    const turn = winding(points);
    for (let i = 0, j = points.length - 2; i < points.length; j = i, i += 2) {
      const ax = points[j]!, ay = points[j + 1]!, bx = points[i]!, by = points[i + 1]!;
      const length = Math.hypot(bx - ax, by - ay);
      if (length === 0) continue;
      const along = [(bx - ax) / length, (by - ay) / length] as const;
      const out = [along[1] * turn, -along[0] * turn] as const;
      // A side that faces up the screen is behind its own wall.
      if (out[0] * up[0] + out[1] * up[1] > -1e-6) continue;
      const side: number[] = [];
      pushQuad(side, ax, ay, bx, by, rise);
      dark.push(...side);

      const lightOut = (light.x - ax) * out[0] + (light.y - ay) * out[1];
      if (lightOut <= 2 * IN_FRONT || !reaches(hungX, hungY, light.radius, boxOf(side))) continue;
      const lightAlong = (light.x - ax) * along[0] + (light.y - ay) * along[1];
      const hidden: Array<[number, number]> = [];
      for (const blocker of blockers) {
        if (blocker === points) continue;
        const span = hiddenSpan(blocker, ax, ay, along, out, lightAlong, lightOut);
        if (!span) continue;
        hidden.push(span);
        if (span[0] <= 0 && span[1] >= length) break;
      }
      for (const [from, to] of litSpans(length, hidden)) {
        const quad: number[] = [];
        pushQuad(quad, ax + along[0] * from, ay + along[1] * from, ax + along[0] * to, ay + along[1] * to, rise);
        lit.push(quad);
      }
    }

    const box = boxOf(dark);
    let batch = batches.at(-1);
    if (!batch || litBoxes.some(other => overlap(box, other))) {
      batch = { dark: [], lit: [] };
      batches.push(batch);
      litBoxes = [];
    }
    batch.dark.push(...dark);
    for (const quad of lit) {
      batch.lit.push(...quad);
      litBoxes.push(boxOf(quad));
    }
  }
  return batches;
}
