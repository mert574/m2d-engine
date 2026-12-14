import { expect } from 'vitest';
import { createPhysicsWorld } from '../core/physics/index.ts';
import type { PhysicsBody2D, PhysicsWorld2D } from '../core/physics/index.ts';
import { RecordingRenderer } from './recordingRenderer.ts';
import { UIRenderer } from '../core/renderers/uiRenderer.ts';
import { WorldOverlay } from '../core/ui/worldOverlay.ts';
import { WorldEvents } from '../core/events.ts';
import { Camera } from '../core/camera.ts';
import { InputManager } from '../core/input/index.ts';
import { viewToUI } from '../core/viewport.ts';
import { createTheme } from '../core/ui/theme.ts';
import { ScreenStack } from '../core/ui/screenStack.ts';
import { MotionManager } from '../core/ui/motion.ts';
import { CVarRegistry } from '../core/console/cvars.ts';
import { CollisionLayers } from '../core/collisionLayers.ts';
import { CommandRegistry } from '../core/console/commands.ts';
import { Time } from '../core/time.ts';
import { Profiler } from '../core/profiler/profiler.ts';
import { engineCounters, engineZones } from '../core/profiler/engineSources.ts';
import { Rng } from '../core/rng.ts';
import type { Entity } from '../core/entity.ts';
import type { M2D, M2DOptions } from '../core/m2d.ts';

/** A game's options, with the theme as the overrides `createTheme` takes. */
export type TestGameOptions = Partial<Omit<M2DOptions, 'theme'>> & { theme?: Parameters<typeof createTheme>[0] };

/** The stand-in as a test holds it: a 2D game on a `RecordingRenderer`. It has only what the function below gives it. */
export type TestGame = M2D & { renderer: RecordingRenderer; camera: Camera; physics: PhysicsWorld2D };

/**
 * A minimal stand-in for the M2D instance that entities, constraints and UI
 * elements need, backed by a RecordingRenderer so tests can assert on the
 * abstract draw calls that engine code emits.
 */
export function makeTestGame(options: TestGameOptions = {}): TestGame {
  const renderer = new RecordingRenderer();
  const { theme: themeOverrides, ...engineOptions } = options;

  const profiler = new Profiler();

  const game = {
    renderer,
    uiRenderer: new UIRenderer(renderer),
    // The real theme, so assertions see the colours components actually
    // resolve rather than a stand-in that could drift from the defaults.
    theme: createTheme(themeOverrides),
    // The real clock, shared with physics as in the engine, so a test can
    // advance game time by hand with `game.time.tick(dt)`.
    time: new Time({ maxDelta: Infinity, maxSubSteps: Infinity }),
    rng: new Rng(1),
    profiler,
    zones: engineZones(profiler),
    profilerCounters: engineCounters(profiler),
    physics: null,
    // No layers declared, as a game that declares none: one implicit layer.
    collisionLayers: new CollisionLayers([]),
    entities: new Set(),
    player: null,
    players: { isAvatar: (entity: Entity | null) => Boolean(entity) && entity === game.player, nearestAvatar: () => game.player ?? null },
    // No event target and no bounding rect: the input system attaches
    // nothing here and tests drive it through `game.input.push` instead
    // (see input.js).
    canvas: {
      width: 800,
      height: 600,
      style: {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 })
    },
    soundManager: { playSound() {}, stopMusic() {} },
    entitiesById: new Map(),
    entityById(this: TestGame, id: number) {
      const entity = this.entitiesById.get(id);
      return entity && this.entities.has(entity) ? entity : null;
    },
    /** As the engine's: out of the set and the world, then destroyed. */
    removeEntity(this: TestGame, entity: Entity) {
      if (!this.entities.delete(entity)) return;
      this.physics.remove(entity.body);
      entity.destroy();
    },
    paused: false,
    // As a played game: entities outside the view issue no draws.
    cullEntities: true,
    sceneManager: { switchTo() {} },
    // Camera centred on the view, so world (0..800, 0..600) is on screen and
    // worldToUI is the identity under the recording renderer's 800x600
    // identity viewport — assertions can reason in plain world numbers.
    camera: new Camera(800, 600),
    options: { width: 800, height: 600, worldWidth: 1600, worldHeight: 1200, ...engineOptions },
    get viewport() {
      return renderer.viewport;
    },
    projection: null,
    worldToUI(this: TestGame, x: number, y: number) {
      const render = this.projection ? this.projection.toScreen(x, y) : { x, y };
      const view = this.camera.worldToScreen(render.x, render.y);
      return viewToUI({ x: view.x, y: view.y, viewport: this.viewport });
    }
  } as unknown as TestGame;
  game.physics = createPhysicsWorld({ clock: game.time }) as PhysicsWorld2D;
  game.camera.x = 400;
  game.camera.y = 300;
  // The real motion driver and UI band. The router asks the latter before
  // the scene's UI, so tests that route input need a real one.
  game.motion = new MotionManager(game);
  game.ui = new ScreenStack(game);
  // Real registries with persistence off; tests register what they need.
  game.cvars = new CVarRegistry({ storage: null });
  game.commands = new CommandRegistry(game.cvars);
  game.worldOverlay = new WorldOverlay(game);
  // The real input system, minus a DOM to listen to. Pointer lock stays off:
  // on, it would switch the virtual cursor on and make every
  // synthesized position relative.
  game.input = new InputManager(game, { pointerLock: false, gamepad: engineOptions.gamepad });
  // The real event bus, so a test sees what a game sees: simulation raises
  // events, presentation hears them when they are delivered.
  game.events = new WorldEvents(game);
  return game;
}

/**
 * A physics body positioned and sized for entity tests. Belongs to `game`'s
 * world but is not added to it — tests that need simulation call
 * `game.physics.add(body)`.
 */
export function makeBody(
  game: { physics: M2D['physics'] }, x: number, y: number, width: number, height: number,
  bodyOptions: Partial<Parameters<PhysicsWorld2D['createBox']>[0]> & { shape?: 'box' | 'circle' } = {}
): PhysicsBody2D {
  return (game.physics as PhysicsWorld2D).createBox({ x, y, width, height, ...bodyOptions });
}

/**
 * Assert that pushTransform/popTransform and pushClip/popClip calls are
 * balanced and never pop below zero. Unbalanced stacks leak transform state
 * into unrelated entities, which is invisible until something far away
 * renders in the wrong place.
 */
export function expectBalancedStacks(renderer: RecordingRenderer): void {
  for (const [push, pop] of [['pushTransform', 'popTransform'], ['pushClip', 'popClip']]) {
    let depth = 0;
    for (const method of renderer.sequence()) {
      if (method === push) depth++;
      if (method === pop) depth--;
      expect(depth, `${pop} called more often than ${push}`).toBeGreaterThanOrEqual(0);
    }
    expect(depth, `${push} left ${depth} unbalanced entries`).toBe(0);
  }
}
