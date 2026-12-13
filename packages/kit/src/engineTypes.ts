/** The engine's side of the kit's types, taken from the engine so they cannot drift from it. */
export type { ActorBody, ActorSprite } from 'm2d-engine';

/** A point or a direction on the ground plane. */
export interface Vec2 {
  x: number;
  y: number;
}

/** The 2D camera's visible rectangle, for scenery that only paints flat levels. */
export type VisibleArea2D = ReturnType<import('m2d-engine').Camera['getVisibleArea']>;

/** The visible world as either camera's `getVisibleArea` reports it, taken from the cameras themselves. */
export type VisibleArea =
  | ReturnType<import('m2d-engine').Camera['getVisibleArea']>
  | ReturnType<import('m2d-engine').Camera3D['getVisibleArea']>;
