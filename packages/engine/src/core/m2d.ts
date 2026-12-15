import { createPhysicsWorld } from './physics/index.ts';
import type { PhysicsBody, PhysicsWorld } from './physics/index.ts';
import { Registry, BUILTIN_ACTORS, BUILTIN_CONSTRAINTS } from './builtins.ts';

import { CollisionLayers } from './collisionLayers.ts';
import { Nav } from './nav/nav.ts';
import { Time } from './time.ts';
import { Profiler, PROFILER_LEVELS } from './profiler/profiler.ts';
import type { ProfilerLevel } from './profiler/profiler.ts';
import { ClassCosts } from './profiler/classCosts.ts';
import { engineCounters, engineZones } from './profiler/engineSources.ts';
import type { EngineCounters, EngineZones } from './profiler/engineSources.ts';
import { Rng } from './rng.ts';
import { InputManager } from './input/index.ts';
import { InputActions } from './input/actions.ts';
import { Choices } from './choices.ts';
import { LayerManager } from './layerManager.ts';
import { AssetDatabase } from './assets.ts';
import { SceneManager } from './sceneManager.ts';
import { Camera } from './camera.ts';
import { Camera3D } from './camera3d.ts';
import { meshFor, lightFor } from './presentation3d.ts';
import { SoundManager } from './soundManager.ts';
import { ImageCache } from './imageCache.ts';
import { createRenderer, UIRenderer, DEFAULT_RENDERER, DEFAULT_RENDERER_3D } from './renderers/index.ts';
import { computeViewport, sameViewport, viewToUI } from './viewport.ts';
import { showUnsupported } from './unsupported.ts';
import { WorldOverlay } from './ui/worldOverlay.ts';
import { Theme, createTheme } from './ui/theme.ts';
import { loadUIFonts } from './ui/fonts.ts';
import { ScreenStack } from './ui/screenStack.ts';
import { MotionManager } from './ui/motion.ts';
import { CVarRegistry } from './console/cvars.ts';
import { CommandRegistry, registerBuiltins } from './console/commands.ts';
import { DevConsole } from './console/devConsole.ts';
import { PerformanceStats } from './ui/performanceStats.ts';
import type { ProfilerOverlay } from './ui/profilerOverlay.ts';
import { presentationGuard, createHeadlessInput, createSilentSound } from './headless.ts';
import { WorldEvents } from './events.ts';
import { baselineOf } from '../net/replication.ts';
import { Players } from './players.ts';
import { takeSnapshot, restoreSnapshot } from './snapshot.ts';
import { Quality } from './quality.ts';
import type { ActorClass, ConstraintClass, RegistryOrigin } from './builtins.ts';
import type { ChoiceSpec } from './choices.ts';
import type { Entity } from './entity.ts';
import type { NavAgent } from './nav/stamp.ts';
import type { Projection } from './projection.ts';
import type { QualityAxis, QualityDeclaration } from './quality.ts';
import type { EntitySpec, Scene, UIComponentFactory } from './scene.ts';
import { checkActorProperties } from './sceneSchema.ts';
import type { PrefabConfig } from './sceneSchema.ts';
import type { GameSnapshot, TrackedState } from './snapshot.ts';
import type { ClipSpec } from './soundManager.ts';
import type { SpriteSheet } from './spriteSheet.ts';
import type { AspectMode, Point, Resolution, Viewport } from './viewport.ts';
import type { BaseRenderer, Filter } from './renderers/baseRenderer.ts';
import type { RendererClass } from './renderers/index.ts';
import type { View3D, WebGPURenderer } from './renderers/webgpuRenderer.ts';
import type { BackdropLayer } from './ui/backdrop.ts';
import type { UIFontsResult } from './ui/fonts.ts';
import type { SettingsMenu } from './ui/settingsMenu.ts';
import type { Token, TokenTree } from './ui/theme.ts';
import type { NetClient } from '../net/client.ts';
import type { IntentSet } from '../net/intents.ts';
import type { Baseline } from '../net/replication.ts';
import { renderSwitch, switchCvar } from './renderers/switches.ts';
import { measureCosts } from './profiler/costs.ts';
import type { CostOptions, CostTable } from './profiler/costs.ts';
import type { RenderSwitch } from './renderers/switches.ts';

/** Restart and menu keys on the game-over screen, by physical key code. */
const KEY_RESTART = 'KeyR';
const KEY_MENU = 'KeyM';

/**
 * Longest frame the loop will simulate, in seconds. A tab coming back from
 * the background reports one huge delta; clamping it keeps that from
 * becoming a single enormous step. Matches `maxSubSteps` × `fixedTimestep`
 * at the defaults, so an ordinary slow frame is still simulated in full.
 */
const MAX_FRAME_DELTA = 0.1;

/** What `new M2D(canvas, options)` takes. Every option has a default or may be left out. */
export interface M2DOptions {
  /** The backend: a registered name, a class or an instance. WebGL, or WebGPU for a 3D game, when not given. */
  renderer?: string | RendererClass | BaseRenderer;
  /**
   * The line shown in the canvas's place when the browser lacks the GPU
   * API the renderer needs. Null for the engine's own wording; `false` to
   * leave the page as it is and only throw.
   */
  unsupportedText?: string | false | null;
  /** Prefix for the scenes' asset URLs. */
  basePath?: string;
  /** The scene `start` switches to. */
  initialScene?: string | null;
  /**
   * The texture and model levels the game's models are built at: the
   * project's `quality` block (see core/quality.ts). Null for none.
   */
  quality?: QualityDeclaration | null;
  /**
   * Offer the quality levels as settings (`r_textures`, `r_models`). Off
   * pins the defaults: what a build that ships only the default files sets.
   */
  offerQuality?: boolean;
  /** Visible world, in world units. */
  width?: number;
  height?: number;
  /** World size; a level's own `world.width` and `height` replace it while it shows. */
  worldWidth?: number;
  worldHeight?: number;
  /**
   * What happens when the display's aspect ratio differs from width:height.
   * 'letterbox' keeps the designed view and adds bars, so nothing past the
   * edge of the designed view is ever revealed; 'expand' widens the view to
   * fill the display, showing more world. The UI fills the display either way.
   */
  aspectMode?: AspectMode;
  /**
   * World render resolution — a fidelity/performance setting, like a game's
   * resolution menu. 'native' matches the display. A number is a fraction
   * of native (0.5 is half the linear resolution this display would show);
   * a `{width, height}` names an absolute surface. Either renders the world
   * coarser or finer *without* changing how much world is visible. See
   * `setResolution`.
   */
  resolution?: Resolution;
  /** 'nearest' keeps pixel art crisp when the world is upscaled. */
  worldFilter?: Filter;
  /** How sprites and images are sampled when drawn at another size. */
  textureFilter?: Filter;
  /** Track the canvas's displayed size and follow it automatically. */
  autoResize?: boolean;
  /**
   * Confine the pointer to the canvas and draw a virtual cursor instead of
   * the system one. Off by default; a full-screen game that wants the
   * pointer kept inside the play area opts in. Locking needs a user
   * gesture, so the engine acquires it on a press and re-acquires after the
   * player presses Escape. See core/input/cursor.ts.
   */
  pointerLock?: boolean;
  /**
   * What each gamepad control stands for, as a key code, over the arcade
   * defaults (the d-pad and left stick are the arrows, A is Space, B and
   * Start are Escape...): `{ Y: 'Enter' }`. `false` reads no pads. A
   * project declares it in `m2d.project.json` (`input.gamepad`). See
   * core/input/gamepad.ts.
   */
  gamepad?: Record<string, string> | false;
  /**
   * Seconds per simulation tick. Every `fixedUpdate` and every physics step
   * sees exactly this dt no matter how long a frame took: the loop runs as
   * many ticks as the elapsed time paid for. That is what makes the game
   * play the same at any frame rate, and what keeps resting contacts from
   * jittering. Live at `game.time.fixedTimestep`.
   */
  fixedTimestep?: number;
  /**
   * Most ticks one frame may run. Bounds catch-up work after a stall so a
   * slow frame cannot cascade into slower ones. Six ticks of 1/60s is 0.1s —
   * exactly the cap the loop clamps a frame's delta to, so an ordinary
   * frame, however slow, is always simulated in full.
   */
  maxSubSteps?: number;
  /**
   * Seed for `game.rng`, the generator simulation code draws from. The
   * sequence restarts from it on every scene load and `reset()`, so a level
   * plays the same each time it is entered. Pass `Date.now()` for a game
   * that should differ between sessions.
   */
  seed?: number;
  /** Whether a level's player starts at a free spawn point; false leaves it where the scene places it. */
  startAtSpawnPoint?: boolean;
  /**
   * Multiplier on game time — 0.5 is slow motion, 2 runs the game at double
   * speed. Physics, entity updates and game-time timers all follow it; UI
   * and screen transitions do not. Live at `game.time.scale`; `g_timescale`
   * in the console. `physicsTimeScale` is accepted as an older spelling.
   */
  timeScale?: number;
  /**
   * Draw bodies blended between physics steps instead of snapping to the
   * latest one. Without this, a display faster than `fixedTimestep` shows
   * each solver position for several frames and motion visibly stair-steps.
   * Costs up to one step of render latency.
   */
  interpolatePhysics?: boolean;
  /**
   * Show the frame-rate and draw-call readout in the engine's debug layer.
   * Turn it off for a game that draws its own HUD or embeds in a page.
   */
  performanceStats?: boolean;
  /**
   * Physical key code that expands the readout into the full counter list,
   * and with Shift opens the profiler's overlay (`prof_overlay`). F3 by
   * convention, and the engine suppresses the browser's own handling of it
   * (find-in-page) because it consumes the press. `null` binds no key.
   */
  performanceStatsHotkey?: string | null;
  /**
   * Mount the developer console, toggled with backquote: cvars, commands,
   * history, completion, and the engine's own logs. `false` for a release
   * that should not ship a console; the cvar and command registries exist
   * either way, since the settings menu is a view onto them.
   */
  devConsole?: boolean;
  /**
   * Scope for persisted settings (cvars with `persist`), so two games on one
   * origin keep separate values. Defaults to the page's pathname.
   */
  saveId?: string | null;
  /**
   * Design tokens for every piece of UI — colours, type, spacing, radii,
   * motion. A partial token tree is merged over the engine's default, so
   * `{ color: { accent: { default: '#f60' } } }` restyles every button,
   * panel and readout without touching a component. Pass a `Theme` to
   * share one instance across games. See `ui/theme.ts`.
   */
  theme?: Theme | TokenTree | null;
  /** Clips by name, loaded in `start`. */
  sounds?: Record<string, ClipSpec>;
  /** Looping tracks by name, loaded in `start`. */
  music?: Record<string, ClipSpec>;
  /**
   * Named input actions: action name to the physical key codes that
   * perform it, `{ menu: ['Escape'], interact: ['KeyE'] }`. A project
   * declares them in `m2d.project.json` (`input.actions`). Live at
   * `game.actions`. See core/input/actions.ts.
   */
  actions?: Record<string, string[]>;
  /**
   * The colour the view is cleared to each frame, under everything. A
   * scene's `world.clearColor` wins while it shows.
   */
  clearColor?: string;
  /**
   * Edit mode: the scene is presentation without game. The world is built
   * from the scene document exactly as a load builds it — entities,
   * constraints, props, tiles, lights — but no game code runs against it:
   * scene lifecycle and draw hooks (`onEnter`, `onShow`, `onDraw`,
   * `onRender`, `onHide`, `onExit`, ...) are never called, the simulation
   * never ticks (`step` runs nothing, whoever calls it), the scene's UI
   * receives no input, `gameOver` is inert, and cvars do not persist, so
   * an editing session cannot overwrite a player's settings. This is what
   * an editor's viewport runs; playing in an editor is a *fresh* game
   * without this flag. See knowledge-base/projects/editor/editor-e0.md (E0.6).
   */
  editMode?: boolean;
  /** How many axes the simulation has: 2 when not given. Must match what `initPhysics` loaded. */
  dimensions?: 2 | 3;
  /** Build the simulation only, with no display: for a server or a test. The canvas must be null. */
  headless?: boolean;
  /** An older spelling of `timeScale`, which it wins over. */
  physicsTimeScale?: number;
  /** Key codes whose browser default is suppressed, in place of the built-in list. */
  preventDefaultKeys?: Iterable<string>;
  /** What the player picks on a screen and keeps. A project declares them. */
  choices?: Record<string, ChoiceSpec>;
  /** Collision layer names, in bit order. A project declares them. */
  layers?: string[];
  /** Nav areas by name. A project declares them. */
  navAreas?: Record<string, { cost?: number }>;
  /** Nav agent profiles by name. A project declares them. */
  navAgents?: Record<string, NavAgent>;
}

const defaultOptions = {
  renderer: DEFAULT_RENDERER,
  unsupportedText: null,
  basePath: '',
  initialScene: null,
  quality: null,
  offerQuality: true,
  width: 1280,
  height: 720,
  worldWidth: 1920,
  worldHeight: 1080,
  aspectMode: 'letterbox',
  resolution: 'native',
  worldFilter: 'linear',
  textureFilter: 'linear',
  autoResize: true,
  pointerLock: false,
  gamepad: {},
  fixedTimestep: 1 / 60,
  maxSubSteps: 6,
  seed: 1,
  startAtSpawnPoint: true,
  timeScale: 1,
  interpolatePhysics: true,
  performanceStats: true,
  performanceStatsHotkey: 'F3',
  devConsole: true,
  saveId: null,
  theme: null,
  sounds: {},
  music: {},
  actions: {},
  clearColor: '#000',
  editMode: false
} satisfies M2DOptions;

/** `game.options`: the game's own over the defaults. */
export type ResolvedOptions = M2DOptions & Required<Pick<M2DOptions, keyof typeof defaultOptions>>;

/**
 * The renderer as the game drives it. The members of a 3D backend are
 * optional: a 2D one has none of them.
 */
export type GameRenderer = BaseRenderer & Partial<Pick<WebGPURenderer,
  'uiBackend' | 'effects' | 'shadowQuality' | 'setShadowQuality' | 'lodDistance' | 'framesDone' | 'fullscreenElement' | 'transcodeTarget' |
  'createFrame' | 'render' | 'createView' | 'resizeView' | 'removeView' | 'unloadModel' | 'unloadMaterials'>>;

/** A rendering feature the cvar `cvar` switches off. See `M2D.renderSwitches`. */
export interface GameSwitch {
  cvar: string;
  description: string;
  /** The cvars of the switches that go off with it. */
  takes: readonly string[];
}

/** A live view of the world beside the game's own canvas. See `M2D.addView`. */
export type GameView =
  | { dimensions: 2; canvas: HTMLCanvasElement; camera: Camera; renderer: BaseRenderer }
  | { dimensions: 3; canvas: HTMLCanvasElement; camera: Camera3D; handle: View3D };

/** What `game.spawn` takes: `createEntity`'s recipe with the sheet by name, and who it belongs to. */
export interface SpawnSpec extends Omit<EntitySpec, 'spritesheet'> {
  /** A sprite sheet key of the current scene. */
  sprite?: string | null;
  /** The animation to start in. */
  animation?: string | null;
  /** The owning player. */
  playerId?: string | null;
  /** Take this network id: a client replaying a server's spawn. */
  netId?: number;
}

/** Either dimension's camera: what both answer is called as it is, and the rest after narrowing by class. */
export type GameCamera = (Camera | Camera3D) & SharedCamera;

interface SharedCamera {
  screenToWorld(x: number, y: number): Point3;
  worldToScreen(x: number, y: number, z?: number): Point3;
}

/** A point in either dimension. */
interface Point3 {
  x: number;
  y: number;
  z?: number;
}

/** A ready-made `prefabs` entry the editor offers. See `M2D.registerPrefabTemplate`. */
export interface PrefabTemplate {
  description: string;
  /** The one dimension it fits; left out for one that fits both. */
  dimensions?: 2 | 3;
  /** Exactly what would stand under the scene's `prefabs`. */
  prefab: PrefabConfig;
}

/** Who is registering a class or a template, for the editor's catalog. */
interface Registration {
  origin?: RegistryOrigin;
}

/** The fields a headless game has a guard in place of. */
const PRESENTATION = ['viewport', 'renderer', 'uiRenderer', 'theme', 'motion', 'ui', 'camera',
  'worldOverlay', 'layers', 'cvars', 'commands', 'console', 'onResizeHandlers'] as const;

/** `game.resolution` as console text: 'native', a scale, or 'WxH'. */
function serializeResolution(resolution: Resolution): string {
  if (resolution === 'native' || resolution == null) return 'native';
  if (typeof resolution === 'object') return `${resolution.width ?? '?'}x${resolution.height}`;
  return String(resolution);
}

/** Console text back into what `setResolution` takes. Throws on nonsense. */
function parseResolution(text: string): Resolution {
  const value = String(text).trim().toLowerCase();
  if (value === 'native') return 'native';
  const preset = value.match(/^(\d+)x(\d+)$/);
  if (preset) return { width: Number(preset[1]), height: Number(preset[2]) };
  const scale = Number(value);
  if (Number.isFinite(scale) && scale > 0 && scale <= 2) return scale;
  throw new Error(`r_resolution: expected native, a scale (0..2], or WxH — got '${text}'`);
}

/** Settings scope when the game gives none: the page, not the whole origin. */
function defaultSaveId(): string {
  return typeof location !== 'undefined' ? location.pathname : '';
}

export class M2D {
  /**
   * How often an edit-mode game redraws when nothing invalidated it: often
   * enough that an asset landing or a renderer's history settling shows
   * at once to the eye, a third of a 60 Hz display's work at rest.
   */
  static EDIT_IDLE_FPS = 20;

  options: ResolvedOptions;
  constructorOptions: M2DOptions;
  /** The world size the game was made with, which a scene without its own falls back to. */
  defaultWorldSize: { width: number; height: number };
  /**
   * True for a game with no display: the simulation only. See
   * core/headless.ts and `#initHeadless`.
   */
  headless: boolean;
  /** The levels the models are built at, and the one shown. See core/quality.ts. */
  quality: Quality;
  /**
   * True when the world is being edited rather than played. One
   * authoritative flag the tick, the hooks, input routing and cvar
   * persistence all consult; see the `editMode` option.
   */
  editMode: boolean;
  /** Whether tool entities (triggers, spawn points) draw in play: the `r_showtools` cvar. The editor always shows them. */
  showTools: boolean;
  /** Whether the baked navmesh draws over the ground: the `r_shownav` cvar. */
  showNav: boolean;
  /** Whether entities outside the view are skipped in the 2D draw pass: the `r_cull` cvar. See core/viewCull.ts. */
  cullEntities: boolean;
  /**
   * Edit mode draws on demand: when something said the picture changed
   * (`invalidate`), and otherwise at `EDIT_IDLE_FPS`. See `update`.
   */
  invalidated: boolean;
  lastEditDraw: number;
  /**
   * Whether edit mode draws on demand (the default) or every frame like
   * play — an editor's power-saving switch.
   */
  drawOnDemand: boolean;
  /** Null in a headless game. */
  canvas!: HTMLCanvasElement | null;
  /** What the world is rendered at. */
  resolution!: Resolution;
  aspectMode!: AspectMode;
  /** Listeners registered on window/document, torn down by destroy(). */
  resizeListeners!: Array<() => void>;
  /** Callbacks invoked after every viewport change. */
  onResizeHandlers!: Set<(width: number, height: number, viewport: Viewport) => void>;
  /** Set by a resize event, applied at the top of the next frame. */
  pendingResize!: boolean;
  /**
   * The sizes everything renders at. A headless game's is a guard that
   * throws on read, as every presentation field here is; see
   * `#initHeadless`.
   */
  viewport!: Viewport;
  renderer!: GameRenderer;
  uiRenderer!: UIRenderer;
  /**
   * Design tokens every UI element resolves against. Elements reach it by
   * walking to the root rather than holding a copy, so replacing this
   * restyles the whole game on the next frame.
   */
  theme!: Theme;
  /**
   * UI tweens: screen transitions, staggered menus, per-state micro
   * animation. Ticked outside the pause gate, so a menu over a frozen
   * game still animates. See `ui/motion.ts`.
   */
  motion!: MotionManager;
  /**
   * Engine-level UI above the scene: a stack of screens (pause, settings,
   * dialogs) plus a debug layer that outlives scene switches. Push a
   * screen over a live game rather than switching to a menu scene, which
   * would unload it. See `ui/screenStack.ts`.
   */
  ui!: ScreenStack;
  /** The frame-rate readout in the debug layer, or null when the game shows none. */
  stats!: PerformanceStats | null;
  /** The profiler's panel, loaded the first time `prof_overlay` opens it. */
  profilerOverlay: ProfilerOverlay | null = null;
  #overlayRaisedProfiler = false;
  #destroyed = false;
  camera!: GameCamera;
  /**
   * Extra live views of the world from `addView`: an editor's side
   * viewports, each a canvas and a camera of its own over the same
   * running scene. Empty for a game that never asks.
   */
  views!: GameView[];
  /**
   * Annotations drawn *on* the world rather than in it: debug geometry
   * (ranges, target dots, facing vectors) and world-anchored readouts.
   * Submitted in world coordinates, rasterized in the overlay pass at
   * display resolution, so they stay sharp however coarse the world's
   * render resolution is. See ui/worldOverlay.ts.
   */
  worldOverlay!: WorldOverlay;
  /**
   * Keyboard, mouse, touch and pen, and everything derived from them:
   * gestures, hit testing and the pointer-lock cursor. The engine
   * registers no other input listener anywhere. See core/input/.
   */
  input!: InputManager;
  /**
   * Decoded images by URL, kept for the game's life: a level entered a
   * second time pays for its art once. See core/imageCache.ts.
   */
  imageCache!: ImageCache;
  soundManager!: SoundManager;
  /**
   * Console variables: every engine knob with a name, a type and a
   * description, plus whatever the game registers. The settings menu reads
   * and writes these; so does the developer console. See console/cvars.ts.
   */
  cvars!: CVarRegistry;
  /** Console commands over those cvars and the engine. */
  commands!: CommandRegistry;
  /**
   * The developer console, mounted in the debug layer. Opens with
   * backquote.
   */
  console!: DevConsole | null;
  statsHotkey?: () => void;
  layers!: LayerManager;
  #hud = renderSwitch('HUD', "The scene's UI; menus, the readout and other overlays stay");
  /** Every rendering feature that can be switched off to see its cost, by cvar. None is ever saved. */
  renderSwitches: readonly GameSwitch[] = [];
  #frameWaiters: Array<{ left: number; resolve: () => void }> = [];
  fonts?: UIFontsResult;
  /** Game time (pauses, scales), wall time (does neither) and the timers on both. */
  time!: Time;
  /** Records what each frame spent its time on. Simulation code may write to it and never reads it. */
  profiler!: Profiler;
  zones!: EngineZones;
  profilerCounters!: EngineCounters;
  classCosts!: ClassCosts;
  /** Random numbers for simulation code, reseeded on every scene load and `reset()`. */
  rng!: Rng;
  /**
   * The game's own UI widgets, by name: what a level's `hud` or a UI
   * scene's `elements` place with `{ "type": "component", "component":
   * name }`. See `registerUIComponent`.
   */
  uiComponents!: Map<string, UIComponentFactory>;
  /**
   * Painting of the game's own behind a UI scene, by name: what a
   * `backdrop` element's `layers` list. See `registerBackdropLayer`.
   */
  backdropLayers!: Map<string, () => BackdropLayer>;
  /**
   * Named input actions (`menu`, `interact`) to the keys that perform
   * them, from the project's `input.actions`: what rules fire on and
   * the settings menu rebinds. Read against a tick's snapshot. See
   * core/input/actions.ts.
   */
  actions!: InputActions;
  /** The player's choices, from the project's `choices`. See core/choices.ts. */
  choices!: Choices;
  /**
   * The simulation. Games and actors reach physics only through this; see
   * core/physics/index.ts for the contract it implements. It shares the
   * engine clock: the step settings, the time scale and the accumulator
   * are `game.time`'s, and the loop steps it once per tick from
   * `fixedUpdate`.
   */
  physics!: PhysicsWorld;
  /**
   * The project's collision layers (the `layers` option), name to bit;
   * `none` is the engine's own and is 0. See core/collisionLayers.ts.
   */
  collisionLayers!: CollisionLayers;
  /**
   * Navigation over the scene's baked navmesh: `findPath` for the player
   * and NPCs alike, per project-declared agent profile. Empty until a
   * level with `assets.navmeshes` loads. See core/nav/nav.ts.
   */
  nav!: Nav;
  entities!: Set<Entity>;
  /** The entity the scene calls its player, or null. */
  player!: Entity | null;
  actors!: Registry<ActorClass>;
  /** Ready-made prefab entries games and kits offer; see registerPrefabTemplate. */
  prefabTemplates!: Registry<PrefabTemplate>;
  /**
   * Constraint classes a scene may attach by name: what the game
   * registered with `registerConstraint`, and behind them the engine's own
   * (`core/builtins.ts`), so a scene may name `Hover` without the game
   * having to know. The game's registration wins for a shared name.
   */
  constraintTypes!: Registry<ConstraintClass>;
  /**
   * Assets the game owns, by uid. Empty until `loadAssets`; a game whose
   * scenes declare everything inline never needs it. See `assets.ts`.
   */
  assets!: AssetDatabase;
  isGameOver!: boolean;
  /**
   * Network ids: one per entity, in creation order, reset with the scene.
   * `entityById` looks one up among the live entities.
   */
  nextNetId!: number;
  entitiesById!: Map<number, Entity>;
  /** A network id the next entity constructed takes instead of the next free one. See `spawn`. */
  pendingNetId!: number | null;
  /** Ids a replica hands to entities only it has (negative, so they never meet the server's). */
  nextLocalNetId!: number;
  /**
   * The network ids the scene's own objects were built with, and a hash of
   * their actor names in order. A client checks the server's against its
   * own: the same scene module must build the same entities.
   */
  sceneNetIds!: number[];
  sceneSignature!: number;
  sceneBuilt!: boolean;
  /**
   * Each scene-built entity's replicated state as it was built, by id.
   * A joining client is seeded with it rather than sent the level it has
   * just built itself.
   */
  sceneBaseline!: Map<number, Baseline> | null;
  /**
   * A replica shows a simulation it does not run: a client of a server.
   * Set by `NetClient`. Its ticks sample input and hand it to the
   * connection; entities, scene simulation hooks and physics do not run.
   */
  replica!: boolean;
  /** The connection, while this game is a client. */
  net!: NetClient | null;
  /**
   * How much the net layer logs: the `net_log` cvar's home, kept on the
   * game so it survives connecting and disconnecting.
   */
  netLogLevel!: number;
  /**
   * The players: the local one, and on a server one per connection. See
   * core/players.ts.
   */
  players!: Players;
  /**
   * Things the simulation says happened that presentation should show: a
   * hit, a death, a footstep. Raised in `fixedUpdate`, delivered after
   * the frame's ticks, and on a server sent to the clients they concern.
   * See core/events.ts.
   */
  events!: WorldEvents;
  /**
   * State outside entities that snapshots carry, by key. Belongs to the
   * scene: cleared whenever one loads. See `trackState`.
   */
  trackedState!: Map<string, TrackedState>;
  /**
   * While true the engine loop stops simulating — no physics, no entity or
   * camera updates — but keeps drawing, so the frozen frame stays visible
   * under overlays like the settings menu. Toggle it directly; the settings
   * menu's Paused row does. A game that replaces the engine loop honours it
   * itself.
   */
  paused!: boolean;
  /**
   * The mounted settings menu, if the game created one. Set by the menu's
   * constructor; scene UI reaches it through the 'settings' button action.
   */
  settings!: SettingsMenu | null;
  /**
   * The scene's ground-to-render projection, or null for a view straight
   * down at the plane. Set from `world.projection` when a scene loads.
   */
  projection!: Projection | null;
  sceneManager!: SceneManager;
  lastTime!: number;
  /** rAF handle, so the loop can be cancelled by destroy(). */
  frameHandle!: number | null;
  /** See `r_framepacing`. */
  framePacing = true;
  running!: boolean;

  constructor(canvas: HTMLCanvasElement | null, options: M2DOptions = {}) {
    this.options = { ...defaultOptions, ...options };
    this.constructorOptions = options;
    this.defaultWorldSize = { width: this.options.worldWidth, height: this.options.worldHeight };
    this.headless = this.options.headless === true;
    this.quality = new Quality(this.options.quality);
    this.editMode = this.options.editMode === true;
    this.showTools = false;
    this.showNav = false;
    this.cullEntities = true;
    this.invalidated = true;
    this.lastEditDraw = -Infinity;
    this.drawOnDemand = true;
    if (this.headless) {
      if (canvas) throw new Error('M2D headless: pass null for the canvas; a headless game has no display');
      this.#initSimulation();
      this.#initHeadless();
      return;
    }

    if (!canvas) throw new Error('M2D: a game needs a canvas to draw on, unless it is headless');
    // Initialize renderer backend and its screen-space (UI) view.
    this.canvas = canvas;
    // A 3D frame is many passes over many pixels; half of native is the
    // sane default and the menu is right there for more. 2D keeps native.
    if (!('resolution' in options) && (this.options.dimensions ?? 2) === 3) this.options.resolution = 0.5;
    this.resolution = this.options.resolution;
    this.aspectMode = this.options.aspectMode;
    this.resizeListeners = [];
    this.onResizeHandlers = new Set();
    this.pendingResize = false;

    this.viewport = this.#computeViewport();
    this.renderer = this.#initRenderer(canvas, this.#rendererOption());
    // A 3D renderer draws the HUD through a 2D backend of its own, on a
    // canvas laid over the world; see WebGPURenderer.
    this.uiRenderer = new UIRenderer(this.renderer.uiBackend ?? this.renderer);

    this.theme = this.options.theme instanceof Theme
      ? this.options.theme
      : createTheme(this.options.theme ?? {});

    this.motion = new MotionManager(this);

    this.ui = new ScreenStack(this);

    // The debug layer, not the scene's container: a readout cleared and
    // rebuilt on every scene switch, and hit-tested alongside game UI,
    // was never what anyone wanted.
    this.stats = this.options.performanceStats !== false
      ? this.ui.debug.add(new PerformanceStats({ x: 16, y: -16, anchor: 'bottom-left', pivot: 'bottom-left' }))
      : null;

    // A 3D game looks through a different camera: an eye and a projection
    // rather than a window onto a plane. Same lifecycle, same call sites.
    this.camera = this.renderer.dimensions === 3
      ? new Camera3D(this.viewport.viewWidth, this.viewport.viewHeight)
      : new Camera(this.viewport.viewWidth, this.viewport.viewHeight, { lerp: 0.1 });

    this.views = [];

    this.worldOverlay = new WorldOverlay(this);

    if (this.options.autoResize) this.#watchDisplaySize();

    this.#initSimulation();
    this.#watchPageVisibility();
    this.renderer.attachProfiler(this.profiler);
    this.renderer.gpuAskers.add(this.profiler);
    if (this.stats) this.renderer.gpuAskers.add(this.stats);

    this.input = new InputManager(this, {
      pointerLock: this.options.pointerLock,
      preventDefault: this.options.preventDefaultKeys,
      gamepad: this.options.gamepad
    });

    this.imageCache = new ImageCache();

    // Before the cvars: `s_music` and `s_effects` are the view onto its
    // live volumes, and a saved volume is replayed as they are registered.
    this.soundManager = new SoundManager();

    this.cvars = new CVarRegistry({
      saveId: this.options.saveId ?? defaultSaveId(),
      // Editing is not playing: cvar changes made while editing live for
      // the session and never reach the player's persisted settings.
      ...(this.editMode && { storage: null })
    });
    this.commands = new CommandRegistry(this.cvars);
    registerBuiltins(this.commands, this);
    this.#registerEngineCvars();

    this.console = this.options.devConsole !== false ? new DevConsole(this) : null;

    // The readout's own hotkey, registered once the input system exists.
    // Consuming the press is also what keeps the browser from acting on it:
    // bare F3 opens the find bar otherwise. See core/input/keyboard.ts.
    const statsKey = this.options.performanceStatsHotkey;
    const stats = this.stats;
    if (stats && statsKey) {
      this.statsHotkey = this.input.on('keydown', (event) => {
        if (event.code !== statsKey) return;
        if (event.modifiers?.shift) this.cvars.set('prof_overlay', String(!this.cvars.get('prof_overlay')));
        else stats.toggle();
        event.consume();
      }, { band: 'overlay' });
    }

    this.layers = new LayerManager();
    this.#registerSwitchCvars();
    this.layers.setGame(this);
  }

  /**
   * Everything the simulation is made of, and nothing that shows it: the
   * clocks, the generator, physics, the entity set and the scenes. Shared
   * by a displayed game and a headless one, so the two cannot drift apart.
   */
  #initSimulation(): void {
    this.profiler = new Profiler();
    this.zones = engineZones(this.profiler);
    this.profilerCounters = engineCounters(this.profiler);
    this.classCosts = new ClassCosts(this);

    this.time = new Time({
      scale: this.constructorOptions.physicsTimeScale ?? this.options.timeScale,
      fixedTimestep: this.options.fixedTimestep,
      maxSubSteps: this.options.maxSubSteps,
      maxDelta: MAX_FRAME_DELTA
    });

    this.rng = new Rng(this.options.seed);

    this.uiComponents = new Map();

    this.backdropLayers = new Map();

    this.actions = new InputActions(this.options.actions ?? {}, {
      // A player's rebinding is theirs, per game; an edited or headless game keeps none.
      storageKey: this.editMode || this.headless ? null : `m2d.actions:${this.options.saveId ?? defaultSaveId()}`
    });

    this.choices = new Choices(this.options.choices ?? {}, {
      storageKey: this.editMode || this.headless ? null : `m2d.choices:${this.options.saveId ?? defaultSaveId()}`,
      onChange: (name, value) => {
        // Offline the choice is the player's at once; connected, it is the
        // server's answer that writes their state, so a refusal is not
        // something the client goes on believing.
        if (this.net) this.net.choose({ [name]: value });
        else if (this.players?.local) this.players.local.state[name] = value;
      }
    });

    this.physics = createPhysicsWorld({
      clock: this.time,
      interpolate: this.options.interpolatePhysics,
      dimensions: this.options.dimensions ?? 2
    });
    this.collisionLayers = new CollisionLayers(this.options.layers ?? []);
    this.nav = new Nav(this, { navAreas: this.options.navAreas, navAgents: this.options.navAgents });

    this.entities = new Set();
    this.player = null;
    this.actors = new Registry(BUILTIN_ACTORS);
    this.prefabTemplates = new Registry();
    this.constraintTypes = new Registry(BUILTIN_CONSTRAINTS);
    this.assets = new AssetDatabase();
    this.isGameOver = false;
    this.nextNetId = 1;
    this.entitiesById = new Map();
    this.pendingNetId = null;
    this.nextLocalNetId = -1;
    this.sceneNetIds = [];
    this.sceneSignature = 0;
    this.sceneBuilt = false;
    this.sceneBaseline = null;
    this.replica = false;
    this.net = null;
    this.netLogLevel = 1;
    this.players = new Players(this);
    this.events = new WorldEvents(this);
    this.trackedState = new Map();
    this.paused = false;
    this.settings = null;
    this.projection = null;
    this.sceneManager = new SceneManager(this);

    this.update = this.update.bind(this);
    this.fixedUpdate = this.fixedUpdate.bind(this);
    this.lastTime = 0;
    this.frameHandle = null;
    this.running = false;
  }

  /**
   * A headless game's stand-ins for presentation. Each guard throws on
   * first use, naming itself; sound is silent; input is fed by a snapshot
   * source. See core/headless.ts.
   */
  #initHeadless(): void {
    this.canvas = null;
    this.resizeListeners = [];
    this.pendingResize = false;
    Object.assign(this, Object.fromEntries(PRESENTATION.map((name) => [name, presentationGuard(`game.${name}`)])));
    this.stats = null;
    this.input = createHeadlessInput();
    this.soundManager = createSilentSound();
  }

  /** The `renderer` option, defaulting by dimension when the game did not choose. */
  #rendererOption(): string | RendererClass | BaseRenderer {
    if ('renderer' in (this.constructorOptions || {})) return this.options.renderer;
    return (this.options.dimensions ?? 2) === 3 ? DEFAULT_RENDERER_3D : DEFAULT_RENDERER;
  }

  /**
   * A renderer must draw in the dimension the game simulates: the 2D
   * backends have no mesh and the 3D one has no sprite, so a mismatch is
   * caught here with the line that fixes it rather than at the first draw.
   */
  #checkRendererDimension(renderer: GameRenderer): void {
    const wanted = this.options.dimensions ?? 2;
    const has = renderer.dimensions ?? 2;
    if (has === wanted) return;
    const name = renderer.constructor.name.replace(/Renderer$/, '').toLowerCase();
    const fix = wanted === 3
      ? `use { renderer: '${DEFAULT_RENDERER_3D}' } and await initWebGPU()`
      : `use { renderer: '${DEFAULT_RENDERER}' } or drop { dimensions: 3 }`;
    throw new Error(`M2D: the '${name}' renderer draws in ${has}D but the game runs ${wanted}D physics — ${fix}`);
  }

  #initRenderer(canvas: HTMLCanvasElement, selection: string | RendererClass | BaseRenderer): GameRenderer {
    const size = {
      width: this.options.width,
      height: this.options.height,
      viewport: this.viewport,
      worldFilter: this.options.worldFilter,
      textureFilter: this.options.textureFilter
    };
    const renderer = createRenderer(selection);
    this.#checkRendererDimension(renderer);
    try {
      renderer.init(canvas, size);
    } catch (error) {
      showUnsupported(canvas, this.options.unsupportedText, renderer.dimensions === 3 ? 'WebGPU' : 'WebGL 2');
      throw error;
    }
    return renderer;
  }

  /**
   * The engine's own cvars. Each is an accessor over live state, so reading
   * asks the engine rather than a copy that can drift, and writing goes
   * through the same methods a menu would call. Prefixes follow the Quake
   * convention the completion is built around: `r_` render, `g_` game,
   * `cl_` client-side presentation, `net_` the connection.
   */
  #registerEngineCvars(): void {
    const cvars = this.cvars;

    cvars.register('r_resolution', {
      type: 'string',
      default: serializeResolution(this.options.resolution),
      persist: true,
      description: 'World render resolution: native, a fraction of native (0.5), or WxH (960x540)',
      get: () => serializeResolution(this.resolution),
      set: (value) => this.setResolution(parseResolution(value))
    });

    cvars.register('r_aspect', {
      type: 'string',
      choices: ['letterbox', 'expand'],
      default: this.options.aspectMode,
      persist: true,
      description: 'Letterbox keeps the designed view; expand reveals more world',
      get: () => this.aspectMode,
      set: (value) => this.setAspectMode(value as AspectMode)
    });

    cvars.register('r_worldfilter', {
      type: 'string',
      choices: ['linear', 'nearest'],
      default: this.options.worldFilter,
      persist: true,
      description: 'How the world is filtered when upscaled; nearest keeps pixel art crisp',
      get: () => this.worldFilter,
      set: (value) => this.setWorldFilter(value as Filter)
    });

    cvars.register('r_fullscreen', {
      type: 'boolean',
      default: false,
      description: 'Fullscreen on the canvas',
      get: () => this.isFullscreen,
      set: (value) => { value ? this.requestFullscreen() : this.exitFullscreen(); }
    });

    cvars.register('r_showtools', {
      type: 'boolean',
      default: false,
      description: 'Draw triggers, spawn points and other tool entities as colour-coded boxes in play, as the editor does',
      get: () => this.showTools,
      set: (value) => {
        this.showTools = value;
        this.invalidate();
      }
    });

    cvars.register('r_shownav', {
      type: 'boolean',
      default: false,
      description: "Draw the scene's baked navmesh over the ground, one colour per agent",
      get: () => this.showNav,
      set: (value) => {
        this.showNav = value;
        this.invalidate();
      }
    });

    cvars.register('r_cull', {
      type: 'boolean',
      default: true,
      description: 'Skip drawing entities outside the view (2D; a 3D frame is culled on the GPU)',
      get: () => this.cullEntities,
      set: (value) => {
        this.cullEntities = value;
        this.invalidate();
      }
    });

    cvars.register('r_debug', {
      type: 'boolean',
      default: false,
      description: "The renderer's debug overlay (entity annotations)",
      get: () => this.renderer.isDebugEnabled(),
      set: (value) => this.renderer.setDebugEnabled(value)
    });

    if (this.renderer.effects) {
      // The 3D post stack, one switch each; the scene sets the strengths.
      const effects = this.renderer.effects;
      const toggles: Array<[name: string, key: keyof typeof effects, description: string]> = [
        ['r_taa', 'taa', 'Temporal anti-aliasing'],
        ['r_ao', 'ao', 'Ambient occlusion'],
        ['r_dof', 'dof', 'Depth of field, where the scene focuses'],
        ['r_motionblur', 'motionBlur', 'Per-object motion blur'],
        ['r_autoexposure', 'autoExposure', 'Auto exposure, where the scene asks for it'],
        ['r_bloom', 'bloom', 'Bloom'],
        ['r_film', 'film', 'Vignette and film grain'],
        ['r_msaa', 'msaa', '4x multisampling of the 3D scene: smooth edges for GPU time']
      ];
      for (const [name, key, description] of toggles) {
        cvars.register(name, {
          type: 'boolean', default: true, persist: true, description,
          get: () => effects[key],
          set: (value) => { effects[key] = value; }
        });
      }
    }

    // How loud the game is, kept where the display settings are kept: the
    // sound manager holds the live value and these are the view onto it,
    // so the console, the settings menu and a game's own slider cannot
    // drift apart. Saved per game, like the display rows.
    cvars.register('s_music', {
      type: 'number', min: 0, max: 1, persist: true,
      description: 'Music volume, 0 to 1',
      get: () => this.soundManager.musicVolume,
      set: (value) => this.soundManager.setMusicVolume(value)
    });

    cvars.register('s_effects', {
      type: 'number', min: 0, max: 1, persist: true,
      description: 'Sound effects volume, 0 to 1',
      get: () => this.soundManager.soundVolume,
      set: (value) => this.soundManager.setSoundVolume(value)
    });

    if (this.quality.declared && this.options.offerQuality) {
      const axes: Array<[name: string, axis: QualityAxis, description: string]> = [['r_textures', 'textures', 'Texture quality: the largest texture a model keeps'], ['r_models', 'models', 'Model quality: the most triangles a model keeps up close']];
      for (const [name, axis, description] of axes.filter(([, axis]) => this.quality.levels(axis).length)) {
        cvars.register(name, {
          type: 'string',
          choices: this.quality.levels(axis),
          default: this.quality.choice[axis],
          persist: true,
          description,
          get: () => this.quality.choice[axis]!,
          set: (value) => {
            this.quality.set(axis, value);
            this.sceneManager?.currentScene?.props?.requality();
          }
        });
      }
    }

    if (typeof this.renderer.setShadowQuality === 'function') {
      cvars.register('r_shadows', {
        type: 'string',
        choices: ['off', 'low', 'medium', 'high'],
        default: 'medium',
        persist: true,
        description: 'Shadow quality: cascades and map sizes for the sun, how many spot lights cast',
        get: () => this.renderer.shadowQuality!,
        set: (value) => this.renderer.setShadowQuality!(value as NonNullable<GameRenderer['shadowQuality']>)
      });
    }

    if ('framesDone' in this.renderer) {
      cvars.register('r_framepacing', {
        type: 'boolean', default: true, persist: true,
        description: 'Start a frame only once the GPU has finished the last: even frames on a GPU that cannot keep up, for a little throughput',
        get: () => this.framePacing,
        set: (value) => { this.framePacing = value; }
      });
    }

    if (typeof this.renderer.lodDistance === 'number') {
      cvars.register('r_dbg_lod_distance', {
        type: 'number', min: 0.05, max: 4, default: 1,
        description: 'Debug: every level-of-detail switch distance times this; 0.2 brings each to a fifth',
        get: () => this.renderer.lodDistance!,
        set: (value) => { this.renderer.lodDistance = value; }
      });
    }

    cvars.register('g_paused', {
      type: 'boolean',
      default: false,
      description: 'Freeze the simulation; drawing and UI keep running',
      get: () => this.paused,
      set: (value) => { this.paused = value; }
    });

    cvars.register('g_timescale', {
      type: 'number',
      min: 0,
      max: 10,
      default: this.time.scale,
      description: 'Multiplier on game time: 0.5 is slow motion',
      get: () => this.time.scale,
      set: (value) => { this.time.scale = value; }
    });

    // The connection's knobs. They are registered whether or not this game
    // is online, so they can be set before connecting and read afterwards;
    // each one that needs a connection says so when there is none.
    cvars.register('net_log', {
      type: 'number',
      min: 0,
      max: 2,
      default: 1,
      persist: true,
      description: 'Net logging: 0 silent, 1 the connection\'s life, 2 leads, corrections and rates',
      get: () => this.netLogLevel,
      set: (value) => { this.netLogLevel = Math.round(value); }
    });

    cvars.register('net_predict', {
      type: 'boolean',
      default: true,
      description: 'Run the local avatar\'s movement early instead of waiting for the server',
      get: () => this.net?.predicts ?? true,
      set: (value) => {
        if (!this.net) throw new Error('net_predict: not connected to a server');
        this.net.setPredicting(value);
      }
    });

    cvars.register('net_interp', {
      type: 'number',
      min: 0,
      max: 30,
      default: 0,
      description: 'Extra ticks to draw remote entities behind the server, on top of the usual delay',
      get: () => this.net?.view?.extraDelay ?? 0,
      set: (value) => {
        if (!this.net?.view) throw new Error('net_interp: not connected to a server');
        this.net.view.extraDelay = Math.round(value);
      }
    });

    this.#registerProfilerCvars();

    const stats = this.stats;
    if (stats) {
      cvars.register('cl_showfps', {
        type: 'boolean',
        default: true,
        persist: true,
        description: 'The frame-rate readout',
        get: () => stats.visible,
        set: (value) => { stats.visible = value; }
      });

      cvars.register('cl_showpos', {
        type: 'boolean',
        default: true,
        persist: true,
        description: 'The player\'s position in the readout, as `teleport` takes it',
        get: () => stats.showPosition,
        set: (value) => { stats.showPosition = value; }
      });

      cvars.register('cl_statsexpanded', {
        type: 'boolean',
        default: false,
        persist: true,
        description: 'Expand the readout into the full counter list (F3)',
        get: () => stats.expanded,
        set: (value) => { stats.expanded = value; }
      });
    }
  }

  /** None persists: a game always starts unprofiled. */
  /**
   * An `r_dbg_` cvar for each switch of the renderer and the engine, and the
   * effect toggles the player also has. Debug switches are never saved and
   * never in the settings menu.
   */
  #registerSwitchCvars(): void {
    const own = [...this.renderer.switches, this.#hud, ...(this.renderer.dimensions === 2 ? [this.layers.switch] : [])];
    for (const each of own) {
      this.cvars.register(switchCvar(each.name), {
        type: 'boolean',
        default: true,
        description: `Debug: ${each.description}. Off skips its work, to measure what it costs`,
        get: () => each.on,
        set: (value) => {
          each.on = value;
          this.invalidate();
        }
      });
    }
    const effects = ['r_taa', 'r_ao', 'r_dof', 'r_motionblur', 'r_autoexposure', 'r_bloom', 'r_msaa'].filter((name) => this.cvars.has(name));
    this.renderSwitches = [
      ...own.map((each: RenderSwitch) => ({ cvar: switchCvar(each.name), description: each.description, takes: each.takes.map(switchCvar) })),
      ...effects.map((cvar) => ({ cvar, description: this.cvars.describe(cvar)!.description, takes: [] }))
    ];
  }

  #registerProfilerCvars(): void {
    const { cvars } = this;

    cvars.register('prof', {
      type: 'number',
      min: 0,
      max: PROFILER_LEVELS.at(-1),
      default: 0,
      description: 'Frame profiler: 0 off (frame times only), 1 records CPU zones, counters and GPU times, 2 also times each actor and constraint class and slows the frame',
      get: () => this.profiler.level,
      set: (value) => { this.profiler.level = Math.round(value) as ProfilerLevel; }
    });

    cvars.register('prof_freeze', {
      type: 'boolean',
      default: false,
      description: 'Keep the recorded frames and stop recording; off records again from empty',
      get: () => this.profiler.frozen !== null,
      set: (value) => {
        if (!value) return this.profiler.unfreeze();
        if (this.profiler.level === 0) throw new Error('prof_freeze: nothing is recorded; set prof 1 first');
        this.profiler.freeze();
      }
    });

    cvars.register('prof_overlay', {
      type: 'boolean',
      default: false,
      description: 'The profiler\'s panel (Shift+F3): a frame graph, what limits the frame, and where its time goes. Sets prof to 1 while open if it was 0',
      get: () => this.profilerOverlay?.visible ?? false,
      set: (value) => { void this.#showProfilerOverlay(value); }
    });

    cvars.register('prof_budget', {
      type: 'number',
      min: 0,
      default: 0,
      description: 'Freeze the recording when a frame takes longer than this many milliseconds; 0 is no budget',
      get: () => this.profiler.budgetMs,
      set: (value) => { this.profiler.budgetMs = value; }
    });
  }

  async #showProfilerOverlay(show: boolean): Promise<void> {
    if (show && this.profiler.level === 0) {
      this.profiler.level = 1;
      this.#overlayRaisedProfiler = true;
    }
    if (!show && this.#overlayRaisedProfiler) {
      this.profiler.level = 0;
      this.#overlayRaisedProfiler = false;
    }
    if (!show) {
      if (this.profilerOverlay) this.profilerOverlay.visible = false;
      this.net?.watchServer(false);
      return;
    }
    if (!this.profilerOverlay) {
      const { ProfilerOverlay } = await import('./ui/profilerOverlay.ts');
      if (this.#destroyed) return;
      this.profilerOverlay ??= this.ui.debug.add(new ProfilerOverlay());
    }
    this.profilerOverlay.visible = true;
    this.profilerOverlay.refresh();
  }

  // === Display lifecycle ===

  /** Keeps the wait behind a hidden page from being recorded as a slow frame. */
  #watchPageVisibility(): void {
    if (typeof document === 'undefined') return;
    const interrupt = () => this.profiler.interrupt();
    document.addEventListener('visibilitychange', interrupt);
    this.resizeListeners.push(() => document.removeEventListener('visibilitychange', interrupt));
  }

  /** Resolve the current display state into a viewport. */
  #computeViewport(): Viewport {
    const dpr = typeof window !== 'undefined' ? (window.devicePixelRatio || 1) : 1;
    return computeViewport({
      displayWidth: this.canvas!.clientWidth,
      displayHeight: this.canvas!.clientHeight,
      designWidth: this.options.width,
      designHeight: this.options.height,
      pixelRatio: dpr,
      aspectMode: this.aspectMode,
      resolution: this.resolution
    });
  }

  /**
   * Follow the canvas's displayed size, the device pixel ratio and fullscreen
   * transitions.
   *
   * A ResizeObserver is the precise signal (it catches layout changes that
   * never touch the window), with window `resize` as the fallback where it is
   * unavailable. `fullscreenchange` is observed too because entering
   * fullscreen can change the pixel ratio without changing the CSS size.
   */
  #watchDisplaySize(): void {
    if (typeof window === 'undefined') return;

    const schedule = () => { this.pendingResize = true; };

    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(schedule);
      observer.observe(this.canvas!);
      this.resizeListeners.push(() => observer.disconnect());
    } else {
      window.addEventListener('resize', schedule);
      this.resizeListeners.push(() => window.removeEventListener('resize', schedule));
    }

    document.addEventListener('fullscreenchange', schedule);
    this.resizeListeners.push(() => document.removeEventListener('fullscreenchange', schedule));

    // A matchMedia query on the current ratio fires exactly when the ratio
    // leaves it (moving the window to another monitor, zooming the page).
    if (typeof window.matchMedia === 'function') {
      let query: MediaQueryList | null = null;
      const watchRatio = () => {
        query?.removeEventListener?.('change', onChange);
        const dpr = window.devicePixelRatio || 1;
        query = window.matchMedia(`(resolution: ${dpr}dppx)`);
        query.addEventListener?.('change', onChange);
      };
      const onChange = () => { schedule(); watchRatio(); };
      watchRatio();
      this.resizeListeners.push(() => query?.removeEventListener?.('change', onChange));
    }
  }

  /**
   * Recompute the viewport and push it through the renderer and camera.
   *
   * Safe to call at any time; the engine coalesces display events and calls
   * this at the top of a frame so a resize never lands mid-draw.
   */
  resize(force = false): void {
    this.pendingResize = false;
    const viewport = this.#computeViewport();
    // Dropping no-op resizes also breaks the feedback loop a ResizeObserver
    // would otherwise form with the canvas attributes this sets.
    if (!force && sameViewport(viewport, this.viewport)) return;
    this.viewport = viewport;
    this.invalidated = true;
    this.renderer.setViewport(viewport);
    // The camera's size is the *view* in world units, so it only moves when
    // the aspect ratio does — never when the render resolution changes.
    this.camera.resize(viewport.viewWidth, viewport.viewHeight);
    // UI space just changed size; a virtual cursor parked at the old right
    // edge would otherwise sit outside the new one.
    this.input?.onResize();

    const scene = this.sceneManager?.getCurrentScene();
    scene?.config?.onResize?.(viewport.viewWidth, viewport.viewHeight, viewport);
    for (const handler of this.onResizeHandlers) {
      handler(viewport.viewWidth, viewport.viewHeight, viewport);
    }
  }

  /**
   * Subscribe to viewport changes, for HUD and layout code that has to
   * recompute positions itself. Returns the unsubscribe.
   */
  onResize(handler: (width: number, height: number, viewport: Viewport) => void): () => void {
    this.onResizeHandlers.add(handler);
    return () => this.onResizeHandlers.delete(handler);
  }

  /**
   * Set the world render resolution — the settings-menu knob.
   *
   * This changes only how many pixels the world is rasterized into. It does
   * *not* change how much world is visible: the camera's view is fixed by the
   * game's design size, so lowering the resolution makes the world coarser,
   * never wider. The UI is unaffected and stays at display resolution.
   *
   * @param resolution - 'native' to match the display, a `{width, height}` preset for an
   *   absolute surface, or a scale factor as a fraction of native (0.5
   *   renders at half the linear resolution this display would show).
   */
  setResolution(resolution: Resolution): void {
    this.resolution = resolution;
    this.resize(true);
  }

  /**
   * Choose how the world is filtered when it is upscaled from its render
   * resolution to the screen. `'nearest'` keeps pixel art crisp; `'linear'`
   * (the default) smooths it. Only visible below `'native'`, where there is
   * something to upscale.
   */
  setWorldFilter(filter: Filter): void {
    this.options.worldFilter = filter;
    this.renderer.setWorldFilter(filter);
  }

  /** The filter the world is upscaled with. */
  get worldFilter(): Filter {
    return this.renderer.worldFilter;
  }

  /**
   * Choose what happens when the display's aspect ratio differs from the
   * design aspect: 'letterbox' (bars, nothing extra revealed) or 'expand'
   * (the view widens and more world becomes visible).
   */
  setAspectMode(mode: AspectMode): void {
    this.aspectMode = mode;
    this.resize(true);
  }

  /**
   * The element fullscreen is requested on: the canvas, unless the renderer
   * names another. The 3D renderer draws the HUD on a sibling canvas, so it
   * asks for their parent; a canvas alone on the screen would leave the HUD
   * behind.
   */
  get fullscreenElement(): HTMLElement {
    return this.renderer.fullscreenElement ?? this.canvas!;
  }

  /** Whether the game is currently the fullscreen element. */
  get isFullscreen(): boolean {
    return typeof document !== 'undefined' && document.fullscreenElement === this.fullscreenElement;
  }

  /** Enter fullscreen. The resize lifecycle handles the rest. */
  async requestFullscreen(): Promise<void> {
    await this.fullscreenElement.requestFullscreen?.();
  }

  /** Leave fullscreen if this canvas is the fullscreen element. */
  async exitFullscreen(): Promise<void> {
    if (this.isFullscreen) await document.exitFullscreen?.();
  }

  /** Enter fullscreen if not in it, otherwise leave. */
  async toggleFullscreen(): Promise<void> {
    if (this.isFullscreen) await this.exitFullscreen();
    else await this.requestFullscreen();
  }

  /**
   * Stop the loop and release everything this instance registered: display
   * and input listeners, audio, the renderer's GPU resources and the current
   * scene. After this the instance is inert and holds nothing global.
   */
  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    if (this.headless) {
      this.running = false;
      this.time.clear();
      this.physics.destroy();
      this.sceneManager.getCurrentScene()?.unload?.();
      return;
    }
    if (this.frameHandle !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(this.frameHandle);
    }
    this.frameHandle = null;
    this.running = false;
    for (const remove of this.resizeListeners) remove();
    this.resizeListeners = [];
    this.onResizeHandlers.clear();
    // UI first: screens unregister their own input subscriptions, which
    // means reaching back into this.input while it still exists.
    this.statsHotkey?.();
    this.console?.destroy();
    this.settings?.destroy();
    this.ui?.destroy();
    this.motion?.destroy();
    // 2D views own a renderer each; 3D view resources go down with the
    // renderer itself below.
    for (const view of this.views.splice(0)) if (view.dimensions === 2) view.renderer.destroy();
    this.worldOverlay.destroy();
    this.input.destroy();
    this.soundManager.destroy();
    this.imageCache.clear();
    this.time.clear();
    this.physics.destroy();
    this.sceneManager?.getCurrentScene()?.unload?.();
    this.renderer.destroy();
  }

  /**
   * Register a UI widget of the game's own, which a level's `hud` or a UI
   * scene places by name: `{ "type": "component", "component": "satchel",
   * "x": ..., "properties": {...} }`. `make(scene, element)` returns the UI
   * element, positioned from the element's `x`, `y` and `anchor` (passed
   * in `element`). Presentation: a headless game never calls it. A scene
   * naming a component nobody registered is refused at load.
   */
  registerUIComponent(name: string, make: UIComponentFactory): void {
    this.uiComponents.set(name, make);
  }

  /** Alias of `registerUIComponent`, kept for published callers. */
  registerHudComponent(name: string, make: UIComponentFactory): void {
    this.registerUIComponent(name, make);
  }

  /** Alias of `uiComponents`, kept for published callers. */
  get hudComponents(): Map<string, UIComponentFactory> {
    return this.uiComponents;
  }

  /**
   * Register a painted layer for UI backdrops: a menu's skyline, a radar
   * sweep, a lap running behind the type. A `backdrop` element lists it
   * by name in `properties.layers`, drawn between the gradient and the
   * motes, in the editor too. `make()` returns a fresh layer,
   * `{ draw(paint, frame), update?(deltaTime, frame) }` (see
   * `ui/backdrop.ts`), so two scenes never share one's state. A scene
   * naming a layer nobody registered is refused at load.
   */
  registerBackdropLayer(name: string, make: () => BackdropLayer): void {
    this.backdropLayers.set(name, make);
  }

  /**
   * Make an actor available to scene files.
   * @param type - The name scenes use.
   * @param options.origin - Who is registering, for the editor's catalog; a
   *   library of reusable pieces passes 'kit'.
   */
  registerActor(type: string, ActorClass: ActorClass, { origin = 'game' }: Registration = {}): void {
    checkActorProperties(type, ActorClass);
    this.actors.set(type, ActorClass, origin);
  }

  /**
   * Offer a ready-made `prefabs` entry for the editor's component library
   * and `list_components` to copy into a scene. `template` is
   * `{ description, dimensions, prefab }`, where `prefab` is exactly what
   * would stand under the scene's `prefabs` and `dimensions` is the one
   * dimension it fits, left out for a template that fits both. The game
   * plays none of it: a scene that took the copy carries its own.
   */
  registerPrefabTemplate(name: string, template: PrefabTemplate, { origin = 'game' }: Registration = {}): void {
    this.prefabTemplates.set(name, template, origin);
  }

  /**
   * Make a constraint available to scene files by name, so a prefab or a
   * placed object can attach and tune it without an actor written for it.
   *
   * What the scene may set is the class's `static params`; the loader
   * validates against it and an editor reads it to draw an inspector. A
   * constraint's callbacks are not in `params` and stay the actor's job.
   *
   * @param type - The name scenes use, conventionally the class name.
   */
  registerConstraint(type: string, ConstraintClass: ConstraintClass, { origin = 'game' }: Registration = {}): void {
    this.constraintTypes.set(type, ConstraintClass, origin);
  }

  /**
   * Load an asset manifest: the sprite sheets and prefabs the game's
   * scenes may reach for by uid, through their `uses` block.
   *
   * Call it before loading a scene that uses one. Actors should be
   * registered first, so a prefab asset naming an unregistered actor
   * fails here rather than when some level eventually places one.
   *
   * @param manifest - A parsed manifest document; one that is not valid
   *   throws an `AssetManifestError`.
   */
  loadAssets(manifest: unknown): AssetDatabase {
    return this.assets.load(manifest, { actors: this.actors });
  }

  /**
   * Install the game's intents, declared with `defineIntents`. Every player
   * gets a queue; the local one sends through `game.players.local.send`.
   */
  registerIntents(intentSet: IntentSet | null): void {
    this.players.useIntents(intentSet);
  }

  /**
   * The whole simulation as it is now, to come back to with `restore`.
   * Taken between ticks. See core/snapshot.ts for what it holds.
   */
  snapshot(): GameSnapshot {
    return takeSnapshot(this);
  }

  /**
   * Put the simulation back to a snapshot taken in the current scene. The
   * ticks that follow, given the same input, are the ticks that followed
   * when it was taken.
   */
  restore(snapshot: GameSnapshot): void {
    restoreSnapshot(this, snapshot);
  }

  /**
   * Have snapshots carry state that lives outside entities: a scene's wave
   * counter, a director's queue. `save` returns a copy of it; `load` puts a
   * copy back. Registrations belong to the scene and are dropped when the
   * next one loads, so register in `onEnter`.
   */
  trackState(key: string, hooks: TrackedState): void {
    if (typeof hooks?.save !== 'function' || typeof hooks?.load !== 'function') {
      throw new Error('M2D trackState: needs { save, load } functions');
    }
    this.trackedState.set(key, hooks);
  }

  /** Hand out the next network id. The Entity constructor calls this. */
  allocateNetId(entity: Entity): number {
    let id: number;
    if (this.pendingNetId !== null) {
      id = this.pendingNetId;
      this.pendingNetId = null;
    } else if (this.replica && this.sceneBuilt) {
      id = this.nextLocalNetId--;
    } else {
      id = this.nextNetId++;
    }
    this.entitiesById.set(id, entity);
    return id;
  }

  /** The live entity with this network id, or null. */
  entityById(id: number): Entity | null {
    const entity = this.entitiesById.get(id);
    return entity && this.entities.has(entity) ? entity : null;
  }

  /** Start network ids over. Scene setup and `reset()` call this. */
  resetNetIds(): void {
    this.nextNetId = 1;
    this.nextLocalNetId = -1;
    this.entitiesById.clear();
    this.sceneBuilt = false;
    this.sceneNetIds = [];
    this.sceneSignature = 0;
    this.sceneBaseline = null;
  }

  /**
   * Record the scene's own entities once they are built: their ids, and a
   * hash of `id:name;` in id order (FNV-1a over UTF-16 units).
   */
  markSceneBuilt(): void {
    this.sceneBuilt = true;
    this.sceneNetIds = [...this.entitiesById.keys()].filter((id) => id > 0).sort((a, b) => a - b);
    // What the build produced, which is also what a client joining later
    // will have built for itself. See net/replication.ts.
    this.sceneBaseline = new Map();
    for (const id of this.sceneNetIds) {
      this.sceneBaseline.set(id, baselineOf(this.entitiesById.get(id)!));
    }
    let hash = 0x811c9dc5;
    for (const id of this.sceneNetIds) {
      const text = `${id}:${this.entitiesById.get(id)!.name};`;
      for (let i = 0; i < text.length; i++) {
        hash ^= text.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
      }
    }
    this.sceneSignature = hash;
  }

  /**
   * The collider a prefab's `shape` asks for, in the world's dimension.
   *
   * Prefabs size every actor as a box, so `shape` only chooses which
   * collider that box is filled with: a circle takes its diameter from the
   * width, a capsule is the box it fits inside. Width and height are left
   * off the circle spec on purpose — `createCircle` derives both from the
   * radius, and passing them too would let a non-square prefab end up with
   * a size that disagrees with its collider. A 3D box gains a `depth`,
   * defaulting to its width so a cube needs only two numbers.
   */
  #createBody({ x, y, z, width, height, depth }: { x: number; y: number; z: number; width: number; height: number; depth?: number },
    physics: NonNullable<EntitySpec['physics']>): PhysicsBody {
    const world = this.physics;
    const material = {
      bodyType: physics.bodyType || 'dynamic',
      lockRotation: physics.lockRotation || false,
      isSensor: physics.isSensor || false,
      friction: physics.friction || 0.1,
      frictionAir: physics.frictionAir || 0.01,
      restitution: physics.restitution || 0,
      ...(physics.density !== undefined && { density: physics.density }),
      ...(physics.mass !== undefined && { mass: physics.mass }),
      ...(physics.layer !== undefined && { category: this.collisionLayers.bit(physics.layer) }),
      ...(physics.collidesWith !== undefined && { mask: this.collisionLayers.mask(physics.collidesWith) })
    };

    if (world.dimensions === 3) {
      const spec = { x, y, z, ...(physics.rotation && { rotation: physics.rotation }), ...material };
      if (physics.shape === 'sphere') return world.createSphere({ ...spec, radius: width / 2 });
      if (physics.shape === 'capsule') return world.createCapsule({ ...spec, radius: width / 2, height });
      if (physics.shape === 'cylinder') return world.createCylinder({ ...spec, radius: width / 2, height });
      return world.createBox({ ...spec, width, height, depth: depth ?? width });
    }

    const spec = { x, y, angle: physics.angle || 0, ...material };
    if (physics.shape === 'circle') return world.createCircle({ ...spec, radius: width / 2 });
    if (physics.shape === 'capsule') return world.createCapsule({ ...spec, width, height });
    return world.createBox({ ...spec, width, height });
  }

  /**
   * Build an entity from a registered actor, without adding it to the
   * world. `game.spawn` is the one simulation code wants; this is the
   * lower-level half, for a scene building its objects.
   * Null when no actor is registered under `type`.
   */
  createEntity({
    type, x, y, z = 0, width, height, depth, spritesheet = null, mesh, light, options = {}, physics = {}
  }: EntitySpec): Entity | null {
    const ActorClass = this.actors.get(type);
    if (!ActorClass) {
      console.error(`Actor type not registered: ${type}`);
      return null;
    }

    // A footprint splits the collider from the drawn frame: the body is a
    // short box at the bottom of the object (the feet) and the sprite stands
    // above it. That is what lets a 3/4-view character walk behind a tree
    // whose trunk is the only solid part. `body.frame` carries the full
    // size and where it sits relative to the body, for the Entity
    // constructor to pick up. See Entity.frameOffset.
    let bodyY = y;
    let bodyWidth = width;
    let bodyHeight = height;
    let frame = null;
    if (physics.footprint) {
      bodyWidth = Math.min(width, physics.footprint.width ?? width);
      bodyHeight = Math.min(height, physics.footprint.height ?? height);
      bodyY = y + (height - bodyHeight) / 2;
      frame = { width, height, offsetX: 0, offsetY: -(height - bodyHeight) / 2, headroom: physics.footprint.headroom ?? 0 };
    }

    const body = this.#createBody({ x, y: bodyY, z, width: bodyWidth, height: bodyHeight, depth }, physics);
    if (frame) body.frame = frame;

    const entity = new ActorClass(
      body,
      spritesheet,
      this,
      options
    );

    body.entity = entity;
    /**
     * How a 3D entity is drawn: the prefab's `mesh` block with its colour
     * in linear light, or its collider's shape in grey. Null in 2D, where
     * the sprite is the presentation. `mesh.visible = false` hides it;
     * `entity.mesh = null` removes it from the frame entirely. An actor
     * that builds its own shape in code sets `entity.geometry` (positions,
     * normals, uvs and indices in its body's frame, at scale 1), drawn
     * with the mesh block's material instead of the collider's shape. A
     * tool entity (`static tool`) without a mesh block has none: its look
     * is its tool box, where tools are shown.
     */
    entity.mesh = this.physics.dimensions === 3 && (mesh || !ActorClass.tool) ? meshFor(mesh) : null;
    /**
     * A point or spot light this entity carries, following its body, or
     * null. The prefab's `light` block with its colour in linear light.
     */
    entity.light = light ? (this.physics.dimensions === 3 ? lightFor(light) : light) : null;
    /**
     * How this entity was made, for a server to tell clients to make the
     * same one. `options` must be plain data for that to work.
     */
    entity.spawnInfo = {
      type, x, y, width, height,
      ...(this.physics.dimensions === 3 && { z, depth, ...(mesh && { mesh }), ...(light && { light }) }),
      sprite: this.#sheetKey(spritesheet),
      animation: null,
      options: options ?? {},
      physics: physics ?? {}
    };
    return entity;
  }

  #sheetKey(sheet: SpriteSheet | null): string | null {
    if (!sheet || this.headless) return null;
    for (const [key, value] of this.sceneManager.getCurrentScene()?.spriteSheets ?? []) {
      if (value === sheet) return key;
    }
    return null;
  }

  /**
   * Create an entity from a registered actor and put it in the world: the
   * way simulation code adds something at runtime that clients must see.
   */
  spawn({
    type, x, y, z = 0, width, height, depth, mesh, light,
    sprite = null, animation, options = {}, physics = {}, playerId = null, netId
  }: SpawnSpec): Entity {
    const sheet = sprite && !this.headless ? this.sceneManager.getCurrentScene()?.spriteSheets.get(sprite) ?? null : null;
    if (netId !== undefined) this.pendingNetId = netId;
    let entity: Entity | null;
    try {
      entity = this.createEntity({
        type, x, y, z, width, height, depth, mesh, light, spritesheet: sheet, options, physics
      });
    } finally {
      this.pendingNetId = null;
    }
    if (!entity) throw new Error(`M2D spawn: actor '${type}' is not registered`);
    entity.spawnInfo!.sprite = sprite;
    entity.spawnInfo!.animation = animation ?? null;
    if (animation) entity.setAnimation(animation);
    entity.playerId = playerId;
    this.entities.add(entity);
    this.physics.add(entity.body);
    return entity;
  }

  /**
   * Take an entity out of the world during play: out of the entity set
   * and the physics world, and `destroy()`ed so it lets go of what it
   * started (a sound loop, an input registration). What a `remove` rule
   * and `Health.whenDead` do. Removing one that has gone already does
   * nothing.
   */
  removeEntity(entity: Entity): void {
    if (!this.entities.delete(entity)) return;
    this.physics.remove(entity.body);
    entity.destroy();
  }

  gameOver(): void {
    // Inert in edit mode, like every other transition: nothing may take
    // the editor's viewport to the game-over screen or on to 'mainMenu'.
    if (this.editMode) return;
    this.isGameOver = true;
    this.soundManager.playSound('gameOver');
  }

  /**
   * One simulation tick: the unit the game plays in, identical at every
   * frame rate.
   *
   * In order: the input state for this tick is sampled; the scene and
   * every entity run `fixedUpdate(dt)` (movement, cooldowns, damage,
   * spawning); the physics world steps once. Game-time timers due at this
   * tick have already fired, from `time.tick`, before this is called.
   *
   * The engine loop runs it through `game.time.tick`, as many times per
   * frame as the elapsed time paid for. A custom loop does the same, or
   * calls `game.time.stepOnce(game.fixedUpdate)` to run exactly one tick
   * (a debugger's step button). Not gated on `paused`: the caller decides
   * whether a tick happens, this decides what one is.
   *
   * @param dt - Seconds; always `game.time.fixedTimestep`.
   * @returns False once a scene switch is pending, which tells
   *   `time.tick` to run no further ticks this frame.
   */
  fixedUpdate(dt: number): boolean {
    // Edit mode never simulates: not from the frame loop, not from
    // `step()`, not from a custom loop. One gate here covers every caller,
    // so a world being edited cannot move however it is driven.
    if (this.editMode) return false;
    // A scene switch requested by one of this tick's timers: the scene
    // being left does not tick again.
    if (this.sceneManager.loading) return false;
    this.profiler.measure(this.zones.tick, () => {
      if (this.replica) this.#replicaTick();
      else this.#simulationTick(dt);
    });
    const switchRequested = this.sceneManager.loading;
    return this.replica || !switchRequested;
  }

  /** The server runs the world. A replica's tick is its input, sent. */
  #replicaTick(): void {
    const { profiler, zones } = this;
    profiler.measure(zones.tickInput, () => this.input.sample());
    profiler.measure(zones.network, () => this.net?.tick(this.input.snapshot));
  }

  #simulationTick(dt: number): void {
    const { profiler, zones } = this;
    profiler.measure(zones.tickInput, () => {
      this.input.sample();
      this.players.sample();
    });

    // Before anything moves: an entity sees a request's result in the tick a press would land.
    profiler.measure(zones.intents, () => this.players.applyIntents(this.time.steps));

    // Last tick's obstacle cuts land before this tick's constraints route.
    profiler.measure(zones.navigation, () => this.nav.tick());

    if (!this.isGameOver) this.sceneManager.getCurrentScene()?.fixedUpdate?.(dt);

    profiler.measure(zones.physics, () => this.physics.step(dt));
  }

  /**
   * Run whole ticks now, outside any frame loop: what a server's clock
   * calls, headless or not. Not gated on `paused`, like `fixedUpdate`.
   * Stops early once a tick requests a scene switch, since the next scene
   * is not built until the switch has run; await it and step on. Returns
   * the ticks run.
   */
  step(ticks = 1): number {
    if (!Number.isInteger(ticks) || ticks < 0) {
      throw new Error(`M2D step: ticks must be a whole number from 0 up, got ${ticks}`);
    }
    // Gated here as well as in fixedUpdate, so edit mode does not even
    // advance the game clock: an edited world has no game time.
    if (this.editMode) return 0;
    let ran = 0;
    while (ran < ticks && !this.sceneManager.loading) {
      ran++;
      if (this.time.stepOnce(this.fixedUpdate) === false) break;
    }
    return ran;
  }

  /**
   * Freeze the simulation: ticks stop, so physics, entity and camera
   * updates and game-time timers all stop; drawing, UI, motion and unscaled
   * timers continue. The same flag the settings menu and `g_paused` toggle,
   * so the three agree.
   */
  pause(): void {
    this.paused = true;
  }

  /** Let the simulation run again. No time is owed for the pause. */
  resume(): void {
    this.paused = false;
  }

  /** Flip the pause state, and return the new one. */
  togglePause(): boolean {
    this.paused = !this.paused;
    return this.paused;
  }

  /**
   * The engine's own full-screen messages (loading, game over).
   *
   * These bypass the UI element tree on purpose: they have to draw before a
   * scene exists and after one has been torn down, which is exactly when
   * there is no container to put an element in. They do go through the
   * theme, so they match the rest of the UI. The screen stack replaces them
   * with real screens.
   */
  drawUIBackground(fillStyle: Token = '$color.bg.scrim'): void {
    this.uiRenderer.drawRect({
      x: 0,
      y: 0,
      width: this.uiRenderer.width,
      height: this.uiRenderer.height,
      fillStyle: this.theme.resolve(fillStyle) as string
    });
  }

  drawUIText(text: string, y: number, size: Token = '$font.size.heading', weight: Token = '$font.weight.regular'): void {
    this.uiRenderer.drawText({
      text,
      x: this.uiRenderer.width / 2,
      y,
      fillStyle: this.theme.resolve('$color.text.primary') as string,
      fontSize: this.theme.resolve(size) as string,
      fontFamily: this.theme.get('font.family') as string,
      fontWeight: this.theme.resolve(weight) as string,
      textAlign: 'center',
      textBaseline: 'middle'
    });
  }

  drawGameOver(): void {
    this.uiRenderer.beginFrame();
    this.drawUIBackground();
    const midY = this.uiRenderer.height / 2;
    this.drawUIText('Game Over', midY - 48, '$font.size.title', '$font.weight.bold');
    this.drawUIText('Press R to restart', midY + 24, '$font.size.subheading');
    this.drawUIText('Press M for menu', midY + 60, '$font.size.subheading');
    this.uiRenderer.endFrame();
  }

  drawLoading(): void {
    this.uiRenderer.beginFrame();
    this.drawUIBackground('$color.bg.base');
    this.drawUIText('Loading', this.uiRenderer.height / 2, '$font.size.display', '$font.weight.light');
    this.uiRenderer.endFrame();
  }

  drawWorld(currentScene: Scene, deltaTime = 0): void {
    // Cleared here and not where they are drawn, so a loop that never calls
    // drawOverlays does not pile them up.
    this.worldOverlay.clear();
    if (this.renderer.dimensions === 3) {
      const frame = this.profiler.measure(this.zones.fillFrame, () => currentScene.frame3D(deltaTime));
      this.renderer.render!(frame);
      return;
    }
    this.renderer.beginFrame();
    this.renderer.applyCamera(this.camera as Camera);
    currentScene.draw(deltaTime);
    this.renderer.endFrame();

    // 2D side views: the same scene walked again per view. The world pass
    // is immediate-mode and entities, layers and constraints draw through
    // `game.renderer` under `game.camera`, so both are swapped for the
    // walk and restored — the one place that indirection is serviced.
    for (const view of this.views) {
      if (view.dimensions !== 2) continue;
      const renderer = this.renderer;
      const camera = this.camera;
      this.renderer = view.renderer;
      this.camera = view.camera;
      try {
        view.renderer.clear(this.clearColor);
        view.renderer.beginFrame();
        view.renderer.applyCamera(view.camera);
        currentScene.draw(deltaTime);
        view.renderer.endFrame();
      } finally {
        this.renderer = renderer;
        this.camera = camera;
      }
    }
  }

  drawUI(currentScene: Scene, deltaTime = 0): void {
    if (!this.#hud.on) return;
    this.uiRenderer.beginFrame();
    currentScene.drawUI(deltaTime);
    this.uiRenderer.endFrame();
  }

  /**
   * A second live view of the world: `canvas` shows the same running scene
   * from a camera of its own, every frame, beside the game's canvas. An
   * editor's side viewports are the consumer; a game can use it for a
   * replay angle or a map. The returned view's `camera` is the caller's to
   * drive (a `Camera3D` in 3D, a `Camera` in 2D, sized to the canvas).
   *
   * In 3D the renderer shares the frame's heavy half — scene assembly,
   * culling, the shadow maps — across views and pays the main pass and
   * post stack per view, with temporal state (TAA history, exposure) per
   * view. Shadows stay fitted to the main camera. In 2D the view is a
   * renderer instance of the same backend on its canvas, and the scene is
   * walked once more per view.
   *
   * No game UI, HUD or overlay draws on a view's canvas, and views take no
   * input; they are cameras, not screens.
   *
   * @param canvas - Sized by the caller; after changing its backing size,
   *   size the camera too (and in 3D call `renderer.resizeView(view.handle)`)
   */
  addView(canvas: HTMLCanvasElement): GameView {
    if (this.headless) throw new Error('M2D headless: a headless game has no display to view');
    const width = Math.max(1, canvas.width);
    const height = Math.max(1, canvas.height);
    if (this.renderer.dimensions === 3) {
      const camera = new Camera3D(width, height);
      const handle = this.renderer.createView!(canvas, camera);
      const view: GameView = { canvas, camera, handle, dimensions: 3 };
      this.views.push(view);
      return view;
    }
    const renderer = new (this.renderer.constructor as RendererClass)();
    renderer.attachProfiler(this.profiler);
    renderer.init(canvas, {
      width, height,
      worldFilter: this.options.worldFilter,
      textureFilter: this.options.textureFilter
    });
    const camera = new Camera(width, height);
    const view: GameView = { canvas, camera, renderer, dimensions: 2 };
    this.views.push(view);
    return view;
  }

  /** Drop a view from `addView` and everything it holds. The canvas stays. */
  removeView(view: GameView): void {
    const index = this.views.indexOf(view);
    if (index < 0) return;
    this.views.splice(index, 1);
    if (view.dimensions === 3) this.renderer.removeView!(view.handle);
    else view.renderer.destroy();
  }

  /**
   * Draw scene-independent overlays (e.g. the settings menu) and the pointer
   * cursor above everything else. The engine loop calls this last every
   * frame; a game that replaces the loop must call it at the end of its own
   * frame — otherwise, under pointer lock, there is no cursor on screen at
   * all, since the system one is hidden while the canvas holds the lock.
   */
  drawOverlays(deltaTime = 0): void {
    const hasOverlay = this.worldOverlay.hasSubmissions;
    if (this.ui.isEmpty && !hasOverlay && !this.input.cursor.locked) return;
    this.uiRenderer.beginFrame('overlays');
    // World annotations first: they belong to the game, so a menu pushed
    // over it covers them rather than the other way round.
    this.worldOverlay.draw();
    this.ui.draw(deltaTime);
    this.input.draw();
    this.uiRenderer.endFrame();
  }

  /**
   * Ask for the next frame to be drawn. Only edit mode needs it — a played
   * game draws every frame — and there it is how an editor's change (an
   * edit applied in place, a camera moved, a selection drawn) reaches the
   * screen without waiting for the idle rate. Cheap; call it freely.
   */
  invalidate(): void {
    this.invalidated = true;
  }

  /** One frame. The first only starts the clock. */
  update(currentTime = 0): void {
    if (this.headless) throw new Error('M2D headless: there is no frame loop; drive the simulation with game.step()');
    this.profiler.beginFrame();
    if (this.#runFrame(currentTime)) {
      this.profiler.measure(this.zones.gpuTimers, () => this.renderer.endGpuFrame());
      this.profiler.endFrame();
      this.#frameDrawn();
    } else {
      this.profiler.interrupt();
    }
    this.#requestNextFrame();
  }

  /**
   * The next frame, once the GPU has finished this one when pacing. A GPU
   * that cannot keep up would otherwise queue frames, and the browser let
   * them out in bursts: a 90 ms gap, then a frame 5 ms after it.
   */
  #requestNextFrame(): void {
    const done = this.framePacing ? this.renderer.framesDone : undefined;
    if (!done) {
      this.frameHandle = requestAnimationFrame(this.update);
      return;
    }
    this.frameHandle = null;
    void done.then(() => {
      if (this.running && !this.#destroyed) this.frameHandle = requestAnimationFrame(this.update);
    });
  }

  /** Resolves once the loop has drawn `count` more frames. */
  framesDrawn(count: number): Promise<void> {
    if (count <= 0) return Promise.resolve();
    return new Promise((resolve) => this.#frameWaiters.push({ left: count, resolve }));
  }

  #frameDrawn(): void {
    if (!this.#frameWaiters.length) return;
    for (const waiter of this.#frameWaiters) if (--waiter.left === 0) waiter.resolve();
    this.#frameWaiters = this.#frameWaiters.filter(({ left }) => left > 0);
  }

  /**
   * What each rendering feature costs this scene: each switch goes off and on
   * again with the simulation paused. See `prof_costs`.
   */
  measureCosts(options: Partial<CostOptions> = {}): Promise<CostTable> {
    return measureCosts(this, { play: (count) => this.framesDrawn(count), ...options });
  }

  /** False when the frame drew nothing. */
  #runFrame(currentTime: number): boolean {
    const { profiler, zones } = this;
    if (this.pendingResize) profiler.measure(zones.resize, () => this.resize());
    profiler.measure(zones.input, () => this.input.beginFrame(currentTime));
    const drawn = this.#advanceAndDraw(currentTime);
    profiler.measure(zones.input, () => this.input.endFrame());
    return drawn;
  }

  #advanceAndDraw(currentTime: number): boolean {
    if (!this.lastTime) {
      this.lastTime = currentTime;
      return false;
    }
    if (this.editMode && this.drawOnDemand && !this.#editDrawDue(currentTime)) return false;

    const rawDelta = (currentTime - this.lastTime) / 1000;
    this.lastTime = currentTime;

    const { profiler, zones } = this;
    profiler.measure(zones.gpuTimers, () => this.renderer.beginGpuFrame(profiler.frame));
    profiler.measure(zones.clear, () => this.renderer.clear(this.clearColor));

    // Before the clocks: a timer armed by the last scene's teardown has no world to fire into yet.
    if (this.sceneManager.loading) {
      this.#loadingFrame();
      return true;
    }
    profiler.measure(zones.simulation, () => this.time.tick(rawDelta, { paused: this.paused || this.editMode, step: this.fixedUpdate }));
    const tickSwitchedScene = this.sceneManager.loading;
    if (tickSwitchedScene) {
      this.#loadingFrame();
      return true;
    }

    this.#deliverTickResults();
    const deltaTime = this.time.unscaledDelta;
    if (this.isGameOver) this.#gameOverFrame(deltaTime);
    else this.#sceneFrame(deltaTime);

    profiler.measure(zones.updateUI, () => {
      // Motion first: a tween writes the values the layout reads.
      this.motion.update(deltaTime);
      this.ui.update(deltaTime);
    });
    profiler.measure(zones.drawOverlays, () => this.drawOverlays(deltaTime));
    return true;
  }

  #loadingFrame(): void {
    this.profiler.measure(this.zones.loadingScreen, () => this.drawLoading());
  }

  /**
   * An edited world is a still picture. It is drawn when something called
   * `invalidate`, and otherwise at `EDIT_IDLE_FPS`, which shows what nobody
   * announces: a texture landing, the 3D renderer's history settling.
   */
  #editDrawDue(currentTime: number): boolean {
    const idleDrawDue = currentTime - this.lastEditDraw >= 1000 / M2D.EDIT_IDLE_FPS;
    if (!this.invalidated && !idleDrawDue) return false;
    this.invalidated = false;
    this.lastEditDraw = currentTime;
    return true;
  }

  /** Show the player what the ticks did. A replica's results come from the server, interpolated. */
  #deliverTickResults(): void {
    const { profiler, zones } = this;
    if (this.replica) {
      profiler.measure(zones.network, () => this.net?.beforeDraw(this.time.unscaledDelta));
      return;
    }
    profiler.measure(zones.events, () => {
      this.players.local.dispatch(this.players.local.drainEvents());
      this.events.dispatch(this.events.take());
    });
  }

  #sceneFrame(deltaTime: number): void {
    const scene = this.sceneManager.getCurrentScene();
    if (!scene) return;
    const { profiler, zones } = this;
    if (!this.paused && !this.editMode) {
      profiler.measure(zones.camera, () => this.camera.update(deltaTime));
      profiler.measure(zones.updateEntities, () => scene.update(this.time.delta));
    }
    // Paused too, so a pause menu can animate.
    profiler.measure(zones.updateUI, () => scene.updateUI(deltaTime));
    profiler.measure(zones.drawWorld, () => this.drawWorld(scene, deltaTime));
    profiler.measure(zones.drawUI, () => this.drawUI(scene, deltaTime));
  }

  #gameOverFrame(deltaTime: number): void {
    const scene = this.sceneManager.getCurrentScene();
    const { profiler, zones } = this;
    if (scene) profiler.measure(zones.drawWorld, () => this.drawWorld(scene, deltaTime));
    profiler.measure(zones.drawUI, () => this.drawGameOver());

    if (this.input.isDown(KEY_RESTART)) {
      this.isGameOver = false;
      this.reset();
      this.sceneManager.reload();
    } else if (this.input.isDown(KEY_MENU)) {
      this.isGameOver = false;
      this.reset();
      this.sceneManager.switchTo('mainMenu');
    }
  }

  /** What the view is cleared to: the scene's `world.clearColor`, else the `clearColor` option. */
  get clearColor(): string {
    return this.sceneManager?.getCurrentScene()?.config?.world?.clearColor ?? this.options.clearColor ?? '#000';
  }

  async start(): Promise<void> {
    if (this.headless) {
      // No fonts, no sounds, no loop: the caller owns the clock and calls
      // `step()`. See `#initHeadless`.
      if (this.options.initialScene) await this.sceneManager.switchTo(this.options.initialScene);
      this.setupCollisionHandlers();
      this.running = true;
      return;
    }
    // Before the first label is drawn, not alongside it. Text is rasterized
    // through the browser and cached as a texture keyed by text and style,
    // so a label drawn in the fallback face stays in the fallback face. See
    // ui/fonts.ts.
    this.fonts = await loadUIFonts();

    this.drawLoading();

    Object.entries(this.options.sounds || {}).forEach(
      ([key, file]) => this.soundManager.loadSound(key, file)
    );
    Object.entries(this.options.music || {}).forEach(
      ([key, file]) => this.soundManager.loadMusic(key, file)
    );

    if (this.options.initialScene) {
      await this.sceneManager.switchTo(this.options.initialScene);
    }

    this.setupCollisionHandlers();
    this.running = true;
    this.update();
  }

  reset(): void {
    // Collision handlers survive the reset — they belong to the engine, not
    // to the scene being torn down.
    this.physics.reset();

    // Constraints that registered with an engine-wide service (input hit
    // testing) have to hand it back before the entities are dropped.
    for (const entity of this.entities) entity.destroy?.();
    this.entities.clear();
    this.resetNetIds();
    if (!this.headless) this.layers.clear();
    this.player = null;
    this.lastTime = 0;
    this.time.reset();
    this.rng.reseed(this.options.seed);

    if (!this.headless) this.camera.resetConfig();
    this.projection = null;

    this.setupCollisionHandlers();
    this.soundManager.stopMusic();
  }

  /** Route collisions to the entities involved. Idempotent — it replaces. */
  setupCollisionHandlers(): void {
    this.physics.setCollisionHandlers({
      onStart: (a, b) => {
        a.entity?.onCollisionStart(b);
        b.entity?.onCollisionStart(a);
      },
      onEnd: (a, b) => {
        a.entity?.onCollisionEnd(b);
        b.entity?.onCollisionEnd(a);
      }
    });
  }

  /**
   * Project a world position into UI coordinates: where that point sits in
   * the space UI elements are drawn and hit-tested in. `x, y` are on the
   * ground plane; under a projection they go through it first. The opposite
   * direction from pointer input (which arrives already carrying both
   * spaces on every event), for pinning screen-space content — labels,
   * markers, off-screen indicators — to a world object. In 3D the point is
   * `x, y, z` and goes through the camera's perspective; one behind the eye
   * has no place on the view and gives null.
   */
  worldToUI(x: number, y: number, z = 0): Point | null {
    if (this.renderer.dimensions === 3) {
      const view = this.camera.worldToScreen(x, y, z);
      if (!(view.z! >= 0 && view.z! <= 1)) return null;
      return viewToUI({ x: view.x, y: view.y, viewport: this.viewport });
    }
    const render = this.projection ? this.projection.toScreen(x, y) : { x, y };
    const view = this.camera.worldToScreen(render.x, render.y);
    return viewToUI({ x: view.x, y: view.y, viewport: this.viewport });
  }
}
