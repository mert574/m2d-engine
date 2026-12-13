import { Camera } from './camera.ts';
import type { Camera3D } from './camera3d.ts';
import type { Point } from './camera.ts';
import type { M2D } from './m2d.ts';
import type { CameraConfig } from './sceneSchema.ts';

/**
 * The camera controls a scene asks for in `world.camera`: the mouse wheel
 * zooming within limits (`wheelZoom`), a drag turning a 3D orbit
 * (`orbitDrag`), and a 2D view pulling out as what it follows speeds up
 * (`speedZoom`). What the examples' hooks each did with their own input
 * listeners and per-frame code, as data.
 *
 * Presentation: attached when the scene shows, never in edit mode (the
 * editor's camera is its own) and never headless. It listens through the
 * input manager, after the UI, so a menu over the level still takes the
 * wheel first.
 */
export class CameraControls {
  game: M2D;
  /** The scene's `world.camera`. */
  config: CameraConfig;
  /** The zoom the wheel sets and speed pulls out from. */
  baseZoom: number;

  constructor(game: M2D, config: CameraConfig) {
    this.game = game;
    this.config = config;
    this.baseZoom = typeof game.camera.zoom === 'number' ? game.camera.zoom : 1;
    this.#off = [];
  }

  #off: Array<() => void>;

  /** Whether the config asks for any control at all. */
  static wanted(config: CameraConfig | null | undefined): boolean {
    return !!(config?.wheelZoom || config?.orbitDrag || config?.speedZoom);
  }

  attach(): void {
    const input = this.game.input;
    const { wheelZoom, orbitDrag } = this.config;
    const orbit = this.game.physics.dimensions === 3 ? this.game.camera as Camera3D : null;
    if (wheelZoom) {
      const speed = wheelZoom.speed ?? 0.0015;
      this.#off.push(input.on('scroll', (event) => {
        if (event.consumed) return;
        if (orbit) orbit.zoom(Math.exp(event.scroll!.y * speed));
        else {
          const min = wheelZoom.min ?? 0.25;
          const max = wheelZoom.max ?? 4;
          this.baseZoom = Math.min(max, Math.max(min, this.baseZoom * Math.exp(-event.scroll!.y * speed)));
          if (!this.config.speedZoom) (this.game.camera as Camera).zoom = this.baseZoom;
        }
        event.consume();
      }));
    }
    if (orbitDrag && orbit) {
      const yaw = orbitDrag.yaw ?? 0.005;
      const pitch = orbitDrag.pitch ?? 0.004;
      this.#off.push(input.on('drag', (event) => {
        if (event.consumed) return;
        const { ui } = event.delta as { ui: Point };
        orbit.orbit(-ui.x * yaw, ui.y * pitch);
        event.consume();
      }));
    }
  }

  /** One frame: the speed zoom eases toward its pull. */
  update(deltaTime: number): void {
    const speedZoom = this.config.speedZoom;
    if (!speedZoom || this.game.physics.dimensions === 3) return;
    const camera = this.game.camera as Camera;
    const target = camera.target as { velocity?: Point; body?: { velocity?: Point } | null } | null;
    const velocity = target?.velocity ?? target?.body?.velocity;
    const speed = velocity ? Math.hypot(velocity.x, velocity.y) : 0;
    const pull = (speedZoom.out ?? 0.2) * Math.min(1, speed / (speedZoom.at ?? 600));
    const wanted = this.baseZoom * (1 - pull);
    camera.zoom += (wanted - camera.zoom) * Camera.smoothing(speedZoom.ease ?? 0.05, deltaTime);
  }

  detach(): void {
    for (const off of this.#off) off();
    this.#off = [];
  }
}

/** The `world.camera` keys that configure these controls rather than the camera itself. */
export const CONTROL_KEYS: readonly string[] = ['wheelZoom', 'orbitDrag', 'speedZoom'];
