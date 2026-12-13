import { UIElement } from './uiElement.ts';
import type { UIElementOptions } from './uiElement.ts';
import type { Camera } from '../camera.ts';
import type { Entity } from '../entity.ts';
import type { M2D } from '../m2d.js';

/** A point in the world the map covers. */
interface MapPoint {
  x: number;
  y: number;
}

/** How an entity is plotted. */
export interface MinimapMark {
  shape?: 'dot' | 'square' | 'ring' | 'area' | 'rect' | 'trail';
  color?: string;
  /** In UI units: a mark's radius, or a trail's width. */
  size?: number;
  /** An `area`'s radius in the world; half the entity's width by default. */
  radius?: number;
  /** A `trail`'s points in the world; the entity's own `trail` by default. */
  points?: MapPoint[];
}

/** An entity that keeps the points it passed, for a `trail` mark. */
type Trailing = Entity & { trail?: MapPoint[] };

export interface UIMinimapOptions extends UIElementOptions {
  /** World size to map. */
  bounds: { width: number; height: number };
  /** Width; the height follows the bounds' aspect. Default `200`. */
  size?: number;
  plot?: (entity: Entity) => MinimapMark | null;
  paths?: MapPoint[][];
  background?: string;
  borderColor?: string;
  pathColor?: string;
}

/**
 * The world in miniature.
 *
 * Maps a world rectangle onto the element's box and asks the game how to
 * plot each entity: `plot(entity)` returns `null` to skip it or
 * `{ shape: 'dot'|'square'|'ring'|'area'|'trail', color, size }`; a trail
 * draws the entity's own `trail` (points in world coordinates) as a line. The player is drawn as
 * a heading arrow, the camera's view as a rectangle, and `target` (an
 * entity or `{ position }`) as a pulsing ring, for an objective. Optional
 * `paths` are polylines in world coordinates.
 */
export class UIMinimap extends UIElement {
  declare game: M2D;
  bounds: { width: number; height: number };
  plot: (entity: Entity) => MinimapMark | null;
  paths: MapPoint[][];
  background: string;
  borderColor: string;
  pathColor: string;
  /** An objective to ring, by entity or by position. */
  target: MapPoint | { position: MapPoint } | null;
  time: number;

  constructor(game: M2D, options: UIMinimapOptions) {
    const { bounds, size = 200, plot, paths, background, ...rest } = options;
    super({ anchor: 'top-right', pivot: 'top-right', x: -16, y: 16, width: size, height: Math.round(size * bounds.height / bounds.width), ...rest });
    this.game = game;
    this.bounds = bounds;
    this.plot = plot ?? (() => null);
    this.paths = paths ?? [];
    this.background = background ?? 'rgba(24, 40, 26, 0.9)';
    this.borderColor = options.borderColor ?? '$color.border.subtle';
    this.pathColor = options.pathColor ?? 'rgba(150, 126, 82, 0.8)';
    this.target = null;
    this.time = 0;
  }

  override update(deltaTime: number): void {
    super.update(deltaTime);
    this.time += deltaTime;
  }

  /** World to map coordinates. */
  map(x: number, y: number): MapPoint {
    const f = this.frame;
    return { x: f.x + x * f.width / this.bounds.width, y: f.y + y * f.height / this.bounds.height };
  }

  override draw(): void {
    const f = this.frame;
    const paint = this.paint;
    const sx = f.width / this.bounds.width;
    const sy = f.height / this.bounds.height;

    paint.drawRect({ x: f.x, y: f.y, width: f.width, height: f.height, fillStyle: this.background, strokeStyle: this.borderColor, lineWidth: 1.5, cornerRadius: 8 });
    paint.pushClip({ x: f.x, y: f.y, width: f.width, height: f.height, cornerRadius: 8 });

    for (const path of this.paths) {
      if (path.length > 1) paint.drawPath({ points: path.map(p => this.map(p.x, p.y)), strokeStyle: this.pathColor, lineWidth: 3 });
    }
    for (const entity of this.game.entities) {
      if (entity.dead) continue;
      const mark = this.plot(entity);
      if (!mark) continue;
      const p = this.map(entity.position.x, entity.position.y);
      const size = mark.size ?? 2.5;
      if (mark.shape === 'square') {
        paint.drawRect({ x: p.x - size, y: p.y - size, width: size * 2, height: size * 2, fillStyle: mark.color, cornerRadius: 1 });
      } else if (mark.shape === 'ring') {
        paint.drawArc({ x: p.x, y: p.y, radius: size, strokeStyle: mark.color, lineWidth: 1.5 });
      } else if (mark.shape === 'trail') {
        const points = mark.points ?? (entity as Trailing).trail;
        if (points && points.length > 1) paint.drawPath({ points: points.map((q) => this.map(q.x, q.y)), strokeStyle: mark.color, lineWidth: mark.size ?? 3 });
      } else if (mark.shape === 'area') {
        paint.drawArc({ x: p.x, y: p.y, radius: (mark.radius ?? entity.size.x / 2) * sx, fillStyle: mark.color });
      } else if (mark.shape === 'rect') {
        // The entity's own footprint, to scale: what draws a level's walls
        // and floors as a plan instead of a scatter of dots. Never thinner
        // than a hairline, or a wall would vanish on a small map.
        const width = Math.max(1, entity.size.x * sx);
        const height = Math.max(1, entity.size.y * sy);
        paint.drawRect({ x: p.x - width / 2, y: p.y - height / 2, width, height, fillStyle: mark.color });
      } else {
        paint.drawArc({ x: p.x, y: p.y, radius: size, fillStyle: mark.color });
      }
    }
    if (this.target) {
      const pos = 'position' in this.target ? this.target.position : this.target;
      const p = this.map(pos.x, pos.y);
      paint.drawArc({ x: p.x, y: p.y, radius: 6 + Math.sin(this.time * 4) * 3, strokeStyle: '$color.text.accent', lineWidth: 1.5 });
    }
    const player = this.game.player;
    if (player && !player.dead) {
      const p = this.map(player.position.x, player.position.y);
      const h = player.heading ?? 0;
      paint.drawPath({
        points: [
          { x: p.x + Math.cos(h) * 7, y: p.y + Math.sin(h) * 7 },
          { x: p.x + Math.cos(h + 2.5) * 5, y: p.y + Math.sin(h + 2.5) * 5 },
          { x: p.x + Math.cos(h - 2.5) * 5, y: p.y + Math.sin(h - 2.5) * 5 }
        ],
        closed: true, fillStyle: '#ffffff'
      });
    }
    // The view, on the ground. The camera lives on the render plane, so
    // under a projection its rectangle is a quadrilateral on the map.
    const area = (this.game.camera as Camera).getVisibleArea();
    const projection = this.game.projection;
    const corners: Array<[number, number]> = [[area.left, area.top], [area.right, area.top], [area.right, area.bottom], [area.left, area.bottom]];
    const view = corners
      .map(([x, y]) => (projection ? projection.toWorld(x, y) : { x, y }))
      .map((p) => this.map(p.x, p.y));
    paint.drawPath({ points: view, closed: true, strokeStyle: 'rgba(255, 255, 255, 0.35)', lineWidth: 1 });
    paint.popClip();
  }
}
