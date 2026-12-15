import { SpriteSheet } from './spriteSheet.ts';
import { validate, type SchemaDescriptor } from './schema.ts';
import {
  constraintParamsSchema, actorPropertyFields, DEFAULT_OBJECT_SIZE,
  type BackgroundConfig, type ButtonProperties, type ConstraintConfig, type CycleConfig, type LevelDocument, type LightConfig,
  type LightingConfig, type MeshConfig, type ObjectConfig, type PhysicsConfig, type PostConfig, type PostBindingConfig,
  type TileLayerConfig, type UIDocument, type UIElementConfig
} from './sceneSchema.ts';
import { Projection } from './projection.ts';
import { geometryFor } from './renderers/geometry/primitives.ts';
import { placeLight, instanceEmissive, toLinear } from './presentation3d.ts';
import { parseColor } from './renderers/geometry/color.ts';
import { SceneRules } from './rules.ts';
import { SceneHud, sceneButton, type Placement } from './hud.ts';
import { SceneCounters } from './counters.ts';
import { CameraControls, CONTROL_KEYS } from './cameraControls.ts';
import { bindingRatio } from './binding.ts';
import { SceneProps } from './sceneProps.ts';
import { Path } from './path.ts';
import { withParticleDefaults, type ParticleField } from './particles.ts';
import { cycleLook, advanceCycle } from './look.ts';
import { lodFor, type DecodedImage, type Model } from './gltf.ts';
import { loadTexture } from './modelLoader.ts';
import { loadHDR, type HDRImage } from './hdr.ts';
import { Animator3D } from './animator3d.ts';
import { Quat, type Quaternion, type Vector3 } from './math.ts';
import * as mat4 from './renderers/geometry/mat4.ts';
import { presentationGuard } from './headless.ts';
import { Container } from './ui/container.ts';
import { FocusManager, type FocusDirection } from './ui/focus.ts';
import { UIText, type UITextOptions } from './ui/text.ts';
import { UIImage, type UIImageOptions } from './ui/Image.ts';
import { UIRectangle, type UIRectangleOptions } from './ui/Rectangle.ts';
import { UIMenuItem, type UIMenuItemOptions } from './ui/menuItem.ts';
import { UIBackdrop, type BackdropLayer } from './ui/backdrop.ts';
import { SpawnPoint } from '../actors/spawnPoint.ts';
import { drawToolVolumes2D, addToolVolumes3D } from './toolVolumes.ts';
import { drawNavMesh2D, addNavMesh3D } from './nav/navOverlay.ts';
import { entityInView, lightInView } from './viewCull.ts';
import { SceneValidationError } from './sceneLoader.ts';
import { SceneEffects } from './ui/sceneEffects.ts';
import type { ConstraintClass } from './builtins.ts';
import type { Camera } from './camera.ts';
import type { Camera3D } from './camera3d.ts';
import type { Entity } from './entity.ts';
import type { M2D } from './m2d.ts';
import type { Viewport } from './viewport.ts';
import type { RapierBody3D } from './physics/rapier3dBackend.ts';
import type { Player } from './players.ts';
import type { ConvertedLight, Mesh3D } from './presentation3d.ts';
import type { PostEffects, TextureSource } from './renderers/baseRenderer.ts';
import type { Frame3D, Material3D, ParticleField as FrameParticles, StaticBatch } from './renderers/frame3d.ts';
import type { WebGPURenderer } from './renderers/webgpuRenderer.ts';
import type { UIElement } from './ui/uiElement.ts';

/** What a scene's code gives the engine to call; every hook is optional. */
export interface SceneHooks {
  /** The scene's simulation setup, headless too. */
  onEnter?(): void;
  /** Its presentation: camera, lights, post effects, HUD. */
  onShow?(): void;
  onHide?(): void;
  onExit?(): void;
  /** One simulation tick, before the physics step. */
  onFixedUpdate?(dt: number): void;
  /** One frame of presentation. */
  onUpdate?(deltaTime: number): void;
  /** World-space drawing over the entities, in 2D. */
  onDraw?(deltaTime: number): void;
  /** World-space drawing under everything, in 2D. */
  onDrawBackground?(deltaTime: number): void;
  /** Adds to a 3D frame, or changes it, before it is drawn. */
  onRender?(frame: Frame3D, deltaTime: number): void;
  /** The display changed size or resolution. */
  onResize?(width: number, height: number, viewport: Viewport): void;
  /** A button's `action` the engine does not answer itself. */
  onAction?(action: string): void;
  /** A model has arrived: how many of how many, and which. */
  onLoadProgress?(progress: { loaded: number; total: number; name: string | null }): void;
}

/**
 * A scene as it runs: its document, and the hooks its code gave. Read as
 * one shape whichever `type` it is; a level has no `elements` and a UI
 * scene no `layers`.
 */
export type SceneConfig = SceneHooks
  & Partial<Omit<LevelDocument, 'type'>>
  & Partial<Pick<UIDocument, 'elements' | 'transition' | 'stagger' | 'music'>>
  & { type: string };

/** A `component` element as its factory gets it: where it goes, and the properties the scene gives it. */
export type UIComponentElement = Placement & { properties: Record<string, unknown> };

/** Makes a UI widget the game registered, for a `component` element of a UI scene or a HUD. */
export type UIComponentFactory = (scene: Scene, element: UIComponentElement) => UIElement;

/** Where `spawnPrefab` puts a new object, and what it makes of it. */
export type PrefabPlacement = Partial<Omit<ObjectConfig, 'prefab' | 'x' | 'y'>> & Pick<ObjectConfig, 'x' | 'y'>;

/** A level's lighting cycle, as it turns. */
interface CycleTurn {
  phase: number;
  target: number;
  period: number;
  ease: number;
  count: number;
}

/** The level's lighting and post as they stand. */
interface Look {
  lighting?: LightingConfig;
  post?: PostConfig;
}

/** An entity to make, as `game.createEntity` takes it. */
export interface EntitySpec {
  /** A registered actor name. */
  type: string;
  /** Centre, world units. */
  x: number;
  y: number;
  z?: number;
  /** Drawn size, and the collider's unless a `physics.footprint` makes the body the feet. */
  width: number;
  height: number;
  depth?: number;
  /** The sheet itself, not its name; `spawn` takes the name. */
  spritesheet?: SpriteSheet | null;
  mesh?: MeshConfig;
  light?: LightConfig;
  physics?: PhysicsConfig & { angle?: number; rotation?: Quaternion };
  /** Passed to the actor; plain data. */
  options?: Record<string, unknown>;
}

/** The same from a prefab: the sheet by its name in the scene, and the animation to start in. */
type PrefabInstance = Omit<EntitySpec, 'spritesheet'> & { sprite?: string; animation?: string };

/** Refuses a constraint entry, naming where it is. */
type Problem = (message: string) => never;

type TextureConfig = NonNullable<MeshConfig['texture']>;
/** What of a mesh block its material is made from. */
type Surface = Omit<MeshConfig, 'color' | 'offset' | 'castShadow'>;
/** What a menu item's document may leave to the theme: values or tokens. */
type MenuItemLook = Pick<UIMenuItemOptions, 'text' | 'width' | 'height' | 'fontSize' | 'fontFamily' | 'fontWeight' | 'letterSpacing' | 'color' | 'selectedColor'> & { accentColor?: string };
type MenuItemProperties = NonNullable<Extract<UIElementConfig, { type: 'menuItem' }>['properties']>;

const ZERO = { x: 0, y: 0, z: 0 };

/** Frames between streaming sweeps. The radii have tens of metres of slack, and a sweep walks every prop. */
const STREAM_EVERY = 10;
const UP = { x: 0, y: 1, z: 0 };
const UNIT = { x: 1, y: 1, z: 1 };
const IDENTITY_Q = { x: 0, y: 0, z: 0, w: 1 };
const WHITE = [1, 1, 1] as const;

/** A shape material's identity: its maps and its tile size, and the surface properties a shape sets beyond colour, metal and roughness. */
const meshTextureKey = (texture: TextureConfig): string => `${texture.url}|${texture.size ?? 1}|${texture.normal ?? ''}|${texture.arm ?? ''}`;
const meshSurfaceKey = (mesh: Surface): string => `${mesh.opacity ?? 1}|${mesh.emissiveColor ?? ''}|${mesh.emissive ?? ''}|${mesh.clearcoat ?? 0}|${mesh.clearcoatRoughness ?? 0}|${mesh.specular ?? 1}`;
/** Whether a mesh block asks for anything a bare instance record cannot carry. */
const hasSurface = (mesh: Surface): boolean => Boolean((mesh.opacity !== undefined && mesh.opacity < 1) || mesh.emissiveColor || mesh.clearcoat || mesh.specular !== undefined);

export class Scene {
  game: M2D;
  config: SceneConfig;
  /** Every image the scene draws by name: its sprite sheets' and `assets.images`. */
  sprites: Map<string, TextureSource>;
  spriteSheets: Map<string, SpriteSheet>;
  /** Models from `assets.models`, by key, once loaded. */
  models: Map<string, Model>;
  /** HDR panoramas from `assets.environments`, by key; hand one to `frame.environment`. */
  environments: Map<string, { image: HDRImage; intensity: number }>;
  /** One stable material per `mesh.texture` block, by url|size, so the renderer groups instances that share one. */
  meshMaterials: Map<string, Material3D>;
  /** The level's props, their batches, colliders, lights and streaming; see sceneProps.ts. */
  props: SceneProps;
  /** Whole images from `assets.images`, by key; also in `sprites`, which HUD icons and images read. */
  images: Map<string, HTMLImageElement>;
  /** The level's `paths`, by name. */
  paths: Map<string, Path>;
  /**
   * Entities placed by the scene file, by their object `id`. Lets one
   * placed object refer to another — the gate a lever opens, the point a
   * patrol walks to — without searching by name or position, and is what
   * an editor's selection resolves against. Entities spawned during play
   * are not in it: they come from `game.spawn` and have no scene object.
   */
  entitiesById: Map<string, Entity>;
  /** How many of each prefab `spawnPrefab` has named, for the next id. */
  spawned: Map<string, number>;
  /** The scene's UI. A headless game has none; a scene hook that reaches for it fails by name. */
  ui: Container;
  /** The built element per document id of a UI scene: how an editor's pick and gizmo find what a JSON element became. */
  uiById?: Map<string, UIElement>;
  /** `world.counters`: what rules count and the HUD shows. */
  counters: SceneCounters | null = null;
  rules: SceneRules | null = null;
  hud: SceneHud | null = null;
  cameraControls: CameraControls | null = null;
  /** A UI scene's motion, from its document. */
  effects: SceneEffects | null = null;
  /** Keyboard and gamepad navigation over a UI scene. */
  focus: FocusManager | null = null;
  cycle: CycleTurn | null = null;
  /** Draw order among entities: `depth` or `insertion`. */
  sortMode?: string;

  constructor(game: M2D, config: SceneConfig) {
    this.game = game;
    this.config = config;
    this.sprites = new Map();
    this.spriteSheets = new Map();
    this.models = new Map();
    this.environments = new Map();
    this.meshMaterials = new Map();
    this.props = new SceneProps(this);
    this.images = new Map();
    this.paths = pathsOf(config);
    this.entitiesById = new Map();
    this.spawned = new Map();
    this.ui = game.headless ? presentationGuard('scene.ui') as Container : new Container(game);
  }

  /**
   * Build the scene, then call `onEnter` and, with a display, `onShow`.
   *
   * `onEnter` is the scene's simulation setup and runs headless too.
   * `onShow` is its presentation: camera, lights, post effects, HUD. A
   * headless game loads no assets, builds no tile layers and runs no
   * presentation hook; a UI scene cannot load headless at all.
   */
  async load(): Promise<void> {
    this.#release();
    const headless = this.game.headless;
    if (headless && this.config.type !== 'level') {
      throw new Error(`M2D headless: scene '${this.config.name}' is a UI scene, and a headless game has no UI`);
    }
    if (!headless) await this.loadAssets();
    this.setupScene();

    if (!headless) {
      // A scene registers no input listeners of its own: it hands its UI to
      // the router, which hit-tests it between the overlay and world bands.
      // Except in edit mode: an edited scene's UI is drawn but never hears a
      // click, so a materialized menu cannot fire its actions.
      if (!this.game.editMode) this.game.input.setUIContainer(this.ui);
      this.game.camera.init(this);
    }

    if (this.config.type === 'level') {
      await this.setupLevelScene();
    } else {
      await this.setupUIScene();
      if (!headless && !this.game.editMode) {
        this.#attachMenuFocus();
        this.#restUI();
        this.effects = new SceneEffects(this.game, this.config, this.uiById!, this.ui);
        this.effects.enter();
        if (this.config.music?.track) {
          this.game.soundManager?.playMusic(this.config.music.track);
          this.#musicStarted = true;
        }
      }
    }

    this.game.markSceneBuilt?.();
    if (this.config.type === 'level') this.#applyLevelLogic();
    if (!headless) this.#applyPresentation();

    // A replica shows a world the server simulates: a level's simulation
    // hooks are the server's to run. A UI scene has no simulation, so a
    // menu's hooks run as ever. In edit mode no hook runs at all — the
    // scene is the document materialized, with no game code against it.
    if (!this.#serverRuns && !this.game.editMode) this.config.onEnter?.();
    if (!headless && !this.game.editMode) this.config.onShow?.();
  }

  async loadAssets(): Promise<void> {
    // Before anything is fetched: what may stream, and where it stands.
    this.indexProps();
    await Promise.all([this.#loadSpriteSheets(), this.#loadImages(), this.props.loadModels(), this.#loadEnvironments(), this.#loadMeshTextures()]);
    this.#loadSounds();
    this.validateTileCells();
  }

  /**
   * Every tile layer's frames against the sheet they are cut from, once
   * the images are decoded and the grid is known — which the schema cannot
   * do, since nothing in the document says how many frames a sheet holds.
   * A frame off the sheet draws nothing at all in one backend and the
   * sheet's edge pixels in another, so it is refused here instead, naming
   * the layer and the cell.
   *
   * Headless there are no images and no grid: a server draws nothing, so
   * it checks nothing. The browser and the editor are where a bad cell is
   * caught, and both load every scene a game ships.
   */
  validateTileCells(): void {
    if (this.game.headless) return;
    const name = this.config.name!;
    const fail = (path: string, detail: string): never => { throw new SceneValidationError(name, path, detail); };
    for (const [index, layer] of (this.config.tileLayers ?? []).entries()) {
      const sheet = this.spriteSheets.get(layer.spritesheet);
      const image = sheet?.image as { width: number; height: number } | undefined;
      if (!sheet || !image?.width || !image?.height) continue;
      const columns = Math.floor(image.width / sheet.tileW);
      const rows = Math.floor(image.height / sheet.tileH);
      const where = `tileLayers[${index}]`;
      const grid = `'${layer.spritesheet}' is ${columns} by ${rows} frames of ${sheet.tileW} by ${sheet.tileH}`;
      const check = (tileX: number, tileY: number, path: string): void => {
        if (tileX >= 0 && tileX < columns && tileY >= 0 && tileY < rows) return;
        fail(path, `frame [${tileX}, ${tileY}] is off the sheet: ${grid}`);
      };
      check(layer.tileX ?? 0, layer.tileY ?? 0, `${where}.tileX`);
      for (const [cell, [, , tileX, tileY]] of (layer.cells ?? []).entries()) {
        if (tileX === undefined) continue; // A two-entry cell draws the layer's own frame, checked above.
        check(tileX, tileY!, `${where}.cells[${cell}]`);
      }
    }
  }

  // --- Props and model streaming: the scene's public face of `SceneProps` ---

  /** The level's prop batches, for the frame. */
  get batches(): StaticBatch[] { return this.props.batches; }
  /** The props' static bodies, removed with the scene. */
  get propBodies(): RapierBody3D[] { return this.props.bodies; }
  /** Lights the level's props carry, fixed at load. */
  get propLights(): SceneProps['lights'] { return this.props.lights; }
  get streaming(): SceneProps['streaming'] { return this.props.streaming; }
  get streamIn(): number { return this.props.streamIn; }
  set streamIn(metres: number) { this.props.streamIn = metres; }
  get streamOut(): number { return this.props.streamOut; }
  set streamOut(metres: number) { this.props.streamOut = metres; }
  get streamBudget(): number { return this.props.streamBudget; }
  set streamBudget(count: number) { this.props.streamBudget = count; }
  indexProps(): void { this.props.index(); }
  setupProps(): void { this.props.setup(); }
  streamModels(eye: Vector3): void { this.props.streamModels(eye); }
  /** The editor's in-place rebuild of every prop from the config; see `SceneProps.rebuild`. */
  rebuildProps(): void { this.props.rebuild(); }

  /** The scene's own sound effects and music tracks, into the sound manager by key. */
  #loadSounds(): void {
    const base = this.game.options.basePath ?? '';
    const manager = this.game.soundManager;
    if (!manager) return;
    for (const [key, sound] of Object.entries(this.config.assets?.sounds ?? {})) {
      manager.loadSound(key, { src: base + sound.url, volume: sound.volume ?? 1 });
    }
    for (const [key, track] of Object.entries(this.config.assets?.music ?? {})) {
      manager.loadMusic(key, { src: base + track.url, volume: track.volume ?? 1 });
    }
  }

  /**
   * The level's rules and its lighting cycle, from `world.rules` and
   * `world.cycle`: simulation state, made headless too. Not in edit mode,
   * where nothing moves — but the cycle's resting phase still applies, so
   * the editor shows the level at the state the document names.
   */
  #applyLevelLogic(): void {
    const world = this.config.world ?? {};
    if (world.cycle) this.cycle = cycleState(world.cycle);
    if (world.player) {
      const player = this.entitiesById.get(world.player);
      if (player && !this.game.player) this.game.player = player;
      // Where play starts: the first free spawn point, as an avatar joining
      // a match does. The editor shows the object where it was placed, a
      // client hears from the server where its avatar is, and the editor's
      // play from a point says `startAtSpawnPoint: false`.
      if (player && !this.game.editMode && !this.#serverRuns && this.game.options.startAtSpawnPoint !== false) this.placeAtSpawnPoint(player);
    }
    const counters = new SceneCounters(this, world.counters ?? {});
    this.counters = counters;
    // Plain counters are simulation state: a snapshot carries them and a restore puts them back.
    if (counters.values.size) {
      this.game.trackState('counters', {
        save: () => [...counters.values],
        load: (values: Array<[string, number]>) => { counters.values = new Map(values); }
      });
    }
    // On a client the server runs the rules; only the notify rules, which
    // answer what the server tells this player, run here.
    if (!this.game.editMode && world.rules?.length) this.rules = new SceneRules(this, world.rules, { simulate: !this.#serverRuns });
  }

  /** The level's lighting as it stands (the cycle's blend, when it has one). */
  get currentLighting(): LightingConfig | undefined {
    return this.#currentLook().lighting;
  }

  /** Whether `#applyLook` set the renderer's ambient or post pass, to clear on unload. */
  #lookApplied = false;
  /** Whether `#applyPresentation` started the world's music, to stop on unload. */
  #musicStarted = false;

  /**
   * The level's look from `world.lighting` and `world.post`, in 2D: the
   * ambient colour switches lighting on, the post blocks go to the
   * renderer. Applied in edit mode too, so the editor shows the level as
   * it is lit. 3D lighting goes on the frame instead, every draw.
   */
  #applyLook(): void {
    if (this.game.physics.dimensions === 3) return;
    this.#apply2DLook(this.#currentLook());
  }

  /** The level's lighting and post as they stand: the resting look, or the cycle's blend at its phase. */
  #currentLook(): Look {
    const world = this.config.world ?? {};
    const look: Look = !world.cycle || !this.cycle ? { lighting: world.lighting, post: world.post } : cycleLook(world.cycle, this.cycle.phase, world);
    return world.postBind?.length && !this.game.editMode ? { ...look, post: this.#boundPost(look.post, world.postBind) } : look;
  }

  /**
   * The post blocks with `world.postBind` applied: each bound field set
   * from its reading, between its `empty` and `full` values. A binding
   * that reads nothing (the object gone) leaves the field as the post
   * block says.
   */
  #boundPost(post: PostConfig = {}, bindings: PostBindingConfig[]): PostConfig {
    const out: Record<string, unknown> = { ...post };
    for (const binding of bindings) {
      const k = bindingRatio(this, binding.bind);
      if (k === null) continue;
      const value = (binding.empty ?? 0) + ((binding.full ?? 0) - (binding.empty ?? 0)) * k;
      const block = out[binding.effect];
      const field = binding.field ?? 'strength';
      out[binding.effect] = block && typeof block === 'object' ? { ...block, [field]: value } : { [field]: value };
    }
    return out;
  }

  #lastLook: string | null = null;
  #apply2DLook({ lighting, post }: Look): void {
    const renderer = this.game.renderer;
    const key = JSON.stringify([lighting?.ambient ?? null, post ?? null]);
    if (key === this.#lastLook) return;
    this.#lastLook = key;
    if (lighting?.ambient) { renderer.setAmbientLight(lighting.ambient); this.#lookApplied = true; }
    if (post && Object.keys(post).length) { renderer.setPostEffects({ ...post } as PostEffects); this.#lookApplied = true; }
  }

  /** One frame of the lighting cycle: move the phase, and in 2D re-apply the look it lands on. */
  #updateCycle(deltaTime: number): void {
    if (!this.cycle || this.game.editMode) return;
    const before = this.cycle.phase;
    this.cycle.phase = advanceCycle(this.cycle, deltaTime);
    if (this.cycle.phase !== before && this.game.physics.dimensions !== 3 && !this.game.headless) this.#apply2DLook(this.#currentLook());
  }

  /**
   * The level's camera and music, from `world.camera`, `world.player` and
   * `world.music`, once the objects stand. Not in edit mode: the editor's
   * camera is its own, and an edited scene is silent.
   */
  #applyPresentation(): void {
    const world = this.config.world ?? {};
    const player = world.player ? this.entitiesById.get(world.player) : null;
    if (player && !this.game.player) this.game.player = player;
    if (this.config.hud?.length) this.hud = new SceneHud(this, this.config.hud);
    if (this.game.editMode) return;
    this.hud?.listen();
    this.rules?.listen();
    const camera = this.game.camera as Camera;
    const config = world.camera;
    if (config) {
      const { follow, bounds, ...rest } = config;
      const settings = camera as unknown as Record<string, unknown>;
      for (const [key, value] of Object.entries(rest)) {
        if (value === undefined || (CONTROL_KEYS as readonly string[]).includes(key)) continue;
        // Nested blocks (followAxes, targetOffset) merge over the camera's own, so a scene may set one axis.
        if (value && typeof value === 'object' && settings[key] && typeof settings[key] === 'object') Object.assign(settings[key], value);
        else settings[key] = value;
      }
      if (bounds === 'world') {
        const width = world.width ?? this.game.options.worldWidth;
        const height = world.height ?? this.game.options.worldHeight;
        // The camera moves on the render plane, so a projected level's
        // bounds are the projected extent of the ground.
        camera.bounds = this.game.projection
          ? this.game.projection.boundsOf(0, 0, width, height)
          : { left: 0, top: 0, right: width, bottom: height };
      } else if (bounds) {
        camera.bounds = { ...bounds };
      }
      const target = follow ? this.entitiesById.get(follow) : player;
      if (target) camera.follow(target);
      camera.update?.(0);
      if (CameraControls.wanted(config)) {
        this.cameraControls = new CameraControls(this.game, config);
        this.cameraControls.attach();
      }
    } else if (player && !camera.target) {
      camera.follow(player);
    }
    // The view opens on its target rather than easing across the level to it.
    camera.snap?.();
    if (world.music?.track && this.game.soundManager) {
      this.game.soundManager.playMusic(world.music.track);
      this.#musicStarted = true;
    }
  }

  /** One particle field as the 3D frame takes it, at `at` or where the field says. */
  #frameField(given: ParticleField, at?: Vector3): FrameParticles {
    const f = withParticleDefaults(given);
    const [r, g, b] = parseColor(f.color);
    const centre = at ?? f.at;
    return {
      kind: f.kind, count: f.count,
      center: [centre.x ?? 0, centre.y ?? 0, centre.z ?? 0],
      extent: [f.extent.x, f.extent.y, f.extent.z],
      radius: f.radius,
      color: [toLinear(r), toLinear(g), toLinear(b)],
      opacity: f.opacity,
      emissive: f.emissive,
      speed: f.speed,
      follow: f.follow
    };
  }

  /** The 3D frame's lighting, post and particles, before the scene's own `onRender`. */
  #applyFrameLook(frame: Frame3D): void {
    // What entities declared this frame (#addEntityParticles); the renderer keeps the first MAX_PARTICLE_FIELDS.
    if (this.#frameParticles) frame.particles = this.#frameParticles;
    const { lighting, post } = this.#currentLook();
    if (lighting) {
      const linear = (css: string): number[] => { const [r, g, b] = parseColor(css); return [toLinear(r), toLinear(g), toLinear(b)]; };
      if (lighting.sun) {
        frame.sun = {
          direction: lighting.sun.direction ? [lighting.sun.direction.x ?? 0, lighting.sun.direction.y ?? -1, lighting.sun.direction.z ?? 0] : frame.sun.direction,
          color: lighting.sun.color ? linear(lighting.sun.color) : frame.sun.color,
          intensity: lighting.sun.intensity ?? frame.sun.intensity
        };
      }
      if (lighting.sky || lighting.ground || lighting.ambientIntensity !== undefined) {
        frame.ambient = {
          sky: lighting.sky ? linear(lighting.sky) : frame.ambient.sky,
          ground: lighting.ground ? linear(lighting.ground) : frame.ambient.ground,
          intensity: lighting.ambientIntensity ?? frame.ambient.intensity
        };
      }
      if (lighting.fog) frame.fog = { color: lighting.fog.color ? linear(lighting.fog.color) : frame.fog.color, density: lighting.fog.density ?? frame.fog.density };
      if (lighting.wind) {
        frame.wind = {
          direction: lighting.wind.direction ? [lighting.wind.direction.x ?? 0, lighting.wind.direction.z ?? 0] : frame.wind.direction,
          strength: lighting.wind.strength ?? frame.wind.strength,
          gust: lighting.wind.gust ?? frame.wind.gust
        };
      }
      if (lighting.exposure !== undefined) frame.exposure = lighting.exposure;
      if (lighting.shadowDistance !== undefined) frame.shadow.distance = lighting.shadowDistance;
    }
    if (post) {
      const { bloom, ...rest } = post;
      const grading = frame.post as Record<string, unknown>;
      if (bloom && typeof bloom === 'object') frame.bloom = { ...frame.bloom, ...bloom };
      for (const [key, value] of Object.entries(rest)) {
        if (value === undefined) continue;
        if (key === 'dof' && value && typeof value === 'object') {
          // The focus follows the camera's target: the eye-to-target distance.
          const camera = this.game.camera as Camera3D;
          const eye = camera.position;
          const body = this.game.player?.body as RapierBody3D | null | undefined;
          const at = body?.renderPosition ?? camera.lookAt;
          grading.dof = { focus: Math.hypot(at.x - eye.x, at.y - eye.y, at.z - eye.z), ...value };
        } else {
          const current = grading[key];
          grading[key] = value && typeof value === 'object' && current && typeof current === 'object' ? { ...current, ...value } : value;
        }
      }
    }
  }

  /**
   * The images named by the prefabs' `mesh.texture` blocks, decoded once
   * each and wrapped as materials: a `.ktx2` file transcoded in the model
   * loader's workers, block-compressed with its own mips, anything else as a
   * full-size RGBA8 image. The material object is stable for the
   * scene's life — the renderer caches bind groups by its identity and
   * `Frame3D` groups instances by it.
   */
  async #loadMeshTextures(): Promise<void> {
    if (this.game.headless || typeof createImageBitmap !== 'function') return;
    const wanted = new Map<string, TextureConfig>();
    const want = (texture: TextureConfig | undefined): void => {
      if (!texture) return;
      const key = meshTextureKey(texture);
      if (!wanted.has(key)) wanted.set(key, texture);
    };
    for (const prefab of Object.values(this.config.prefabs ?? {})) want(prefab.mesh?.texture);
    for (const layer of this.config.layers ?? []) {
      for (const object of layer.objects ?? []) want(object.overrides?.mesh?.texture);
    }
    // One decode per file, however many materials share it: two tile
    // sizes of the same brick read one file.
    const images = new Map<string, Promise<DecodedImage>>();
    const image = (url: string): Promise<DecodedImage> => {
      let loading = images.get(url);
      if (!loading) {
        images.set(url, loading = (async () => {
          if (url.endsWith('.ktx2')) return loadTexture(this.game.options.basePath + url, { transcodeTarget: this.game.renderer.transcodeTarget ?? undefined });
          const response = await fetch(this.game.options.basePath + url);
          if (!response.ok) throw new Error(`M2D: could not fetch texture ${url} (${response.status})`);
          return createImageBitmap(await response.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
        })());
      }
      return loading;
    };
    await Promise.all([...wanted.entries()].map(async ([key, texture]) => {
      const [base, normal, arm] = await Promise.all([image(texture.url), texture.normal && image(texture.normal), texture.arm && image(texture.arm)]);
      this.meshMaterials.set(key, {
        name: texture.url,
        baseColor: [1, 1, 1, 1],
        baseColorTexture: base,
        // The normal map is tangent space in the planar mapping's own
        // frame, which the shader builds from the axis it projects along.
        normalTexture: normal || null,
        normalScale: 1,
        // An `arm` map is glTF's layout already: roughness in green and
        // metal in blue for the metallic-roughness slot, occlusion in red.
        metallicRoughnessTexture: arm || null,
        occlusionTexture: arm || null,
        occlusionStrength: 1,
        metallic: 1,
        roughness: 1,
        worldScale: texture.size ?? 1
      });
    }));
  }

  /**
   * The stable material for a mesh block: its `texture`'s maps, and the
   * surface it asks for beyond what an instance record carries (opacity,
   * an emissive colour, a clearcoat, a reflectance). Null for a plain
   * coloured shape. Stable per distinct block, since the renderer caches
   * bind groups by the material's identity and groups instances by it.
   *
   * A texture is mapped planar from the world, so neighbouring floors and
   * walls tile as one surface; on a body that moves (`moving`) it is mapped
   * in the body's own frame instead, or the box would slide under a
   * texture standing still.
   */
  meshMaterial(mesh: Surface | null | undefined, { moving = false }: { moving?: boolean } = {}): Material3D | null {
    const texture = mesh?.texture;
    if (!mesh || (!texture && !hasSurface(mesh))) return null;
    const ownFrame = Boolean(texture) && moving;
    const key = `${texture ? meshTextureKey(texture) : ''}#${meshSurfaceKey(mesh)}${ownFrame ? '#own' : ''}`;
    let material = this.meshMaterials.get(key);
    if (material) return material;
    const maps = texture && this.meshMaterials.get(meshTextureKey(texture));
    if (texture && !maps) return null;
    const opacity = mesh.opacity ?? 1;
    const glow = mesh.emissiveColor ? parseColor(mesh.emissiveColor).map((c) => toLinear(c) * (mesh.emissive ?? 1)) : [0, 0, 0];
    material = {
      name: `shape ${key}`,
      baseColor: [1, 1, 1, opacity],
      baseColorTexture: null, normalTexture: null, metallicRoughnessTexture: null, occlusionTexture: null,
      metallic: 1, roughness: 1, normalScale: 1, occlusionStrength: 1, worldScale: 0,
      ...maps,
      emissive: glow,
      alphaMode: opacity < 1 ? 'blend' : 'opaque',
      // Glass is seen from both sides.
      doubleSided: opacity < 1,
      specularF0: 0.04 * (mesh.specular ?? 1),
      clearcoat: mesh.clearcoat ?? 0,
      clearcoatRoughness: mesh.clearcoatRoughness ?? 0,
      planarFrame: ownFrame ? 'own' : 'world'
    };
    this.meshMaterials.set(key, material);
    return material;
  }

  async #loadEnvironments(): Promise<void> {
    const environments = this.config.assets?.environments;
    if (!environments) return;
    await Promise.all(Object.entries(environments).map(async ([key, environment]) => {
      this.environments.set(key, {
        image: await loadHDR(this.game.options.basePath + environment.url),
        intensity: environment.intensity ?? 1
      });
    }));
  }


  /** `assets.images`, each decoded once, into `images` and `sprites` by key. */
  async #loadImages(): Promise<void> {
    const images = this.config.assets?.images;
    if (!images) return;
    await Promise.all(Object.entries(images).map(async ([key, { url }]) => {
      let image: HTMLImageElement;
      try {
        image = await this.game.imageCache.load(this.game.options.basePath + url);
      } catch (error) {
        console.error(`Failed to load image: ${url}`, error);
        throw error;
      }
      this.images.set(key, image);
      this.sprites.set(key, image);
    }));
  }

  async #loadSpriteSheets(): Promise<void> {
    if (!this.config.assets?.spritesheets) return;

    // The image comes from the game's cache — a level entered twice decodes
    // its art once — while the sheet over it, with this scene's animations,
    // is built fresh each time.
    const loadPromises = Object.entries(this.config.assets.spritesheets).map(async ([key, spritesheet]) => {
      let img: HTMLImageElement;
      try {
        img = await this.game.imageCache.load(this.game.options.basePath + spritesheet.url);
      } catch (error) {
        console.error(`Failed to load sprite: ${spritesheet.url}`, error);
        throw error;
      }
      const sheet = new SpriteSheet(img, spritesheet.frameWidth, spritesheet.frameHeight, this.game);
      this.sprites.set(key, img);
      this.spriteSheets.set(key, sheet);

      if (spritesheet.animations) {
        Object.entries(spritesheet.animations).forEach(([name, anim]) => {
          sheet.defineAnimation(name, anim.frames, { fps: anim.fps ?? 0, loop: anim.loop ?? true });
        });
      } else {
        sheet.define('default', 0, 0);
      }
    });

    try {
      await Promise.all(loadPromises);
    } catch (error) {
      console.error('Error loading sprites:', error);
      throw error;
    }
  }

  setupScene(): void {
    // The engine builds its physics world once, at the dimension the game
    // was constructed with, so a level cannot quietly ask for the other
    // one. Saying so here beats a level half-building into the wrong
    // solver and failing on the first shape it cannot make. A UI scene has
    // no world and belongs to whichever game shows it.
    const wanted = this.config.world?.dimensions ?? 2;
    if (this.config.type === 'level' && wanted !== this.game.physics.dimensions) {
      throw new Error(`M2D scene '${this.config.name}': the scene is ${wanted}D ` +
        `but the game runs ${this.game.physics.dimensions}D physics — ` +
        `construct M2D with { dimensions: ${wanted} } and await ` +
        `initPhysics({ dimensions: ${wanted} })`);
    }

    this.game.entities.clear();
    this.game.resetNetIds?.();
    this.game.trackedState?.clear();
    // Listeners belong to the entities and the scene that registered them.
    // Cleared before anything is built, so an entity's constructor and the
    // scene's onShow can register straight away.
    this.game.events?.clear();
    // A fresh world, not an emptied one: Rapier keeps freed handles and
    // broad-phase state across removals, and a level entered a second time
    // in a reused world steps differently in the last bits.
    this.game.physics.reset();
    this.game.player = null;
    if (!this.game.headless) {
      this.game.layers.clear();
      this.ui.clear();
    }
    // A fresh scene starts its random sequence over, so the same level with
    // the same seed plays the same every time it is entered.
    this.game.rng?.reseed(this.game.options.seed ?? this.game.rng.seed);

    if (this.config.world) {
      if (this.config.world.gravity) {
        this.game.physics.setGravity(this.config.world.gravity);
      }
    }
    // The level's size is its own: tile layers and "world" camera bounds
    // read it, and no option has to say it a second time.
    if (this.config.type === 'level' && this.game.defaultWorldSize) {
      this.game.options.worldWidth = this.config.world?.width ?? this.game.defaultWorldSize.width;
      this.game.options.worldHeight = this.config.world?.height ?? this.game.defaultWorldSize.height;
    }

    // Draw order among entities: `depth` sorts by the feet so whatever
    // stands lower is in front, which every 3/4 and isometric game wants;
    // `insertion` keeps scene order, for a game that layers by hand.
    this.sortMode = this.config.world?.sort ?? 'depth';
    // How the ground plane is seen. Null is straight down; isometric draws
    // every position through the projection while physics stays flat.
    this.game.projection = Projection.fromConfig(this.config.world?.projection);

    // Tile layers are drawn and nothing else; the simulation never sees them.
    if (this.game.headless) return;
    this.#applyLook();
    if (this.config.background) {
      this.setupBackground(this.config.background);
    }
    for (const layer of this.config.tileLayers ?? []) {
      this.setupTileLayer(layer);
    }
  }

  /**
   * Tile one spritesheet frame across the world as the background layer, at
   * zIndex -1 so it sits under the entities.
   *
   * @param background - The loader has already checked the spritesheet exists.
   */
  setupBackground({ spritesheet, tileX = 0, tileY = 0 }: BackgroundConfig): void {
    this.setupTileLayer({ name: 'background', spritesheet, tileX, tileY, zIndex: -1 });
  }

  /**
   * One tiled layer from the scene's `tileLayers`: a frame repeated across
   * the world at its own depth and parallax. See LayerManager.
   */
  setupTileLayer({ name, spritesheet, tileX = 0, tileY = 0, zIndex = -1, parallax = 1, repeat, tileSize, scale = 1, cells, stretch = false }: TileLayerConfig): void {
    const spriteSheet = this.spriteSheets.get(spritesheet)!;
    const { frameWidth } = this.config.assets!.spritesheets![spritesheet]!;
    // The ground size of one tile. Flat views tile at the frame's size;
    // an isometric diamond covers a ground square half its drawn width.
    tileSize ??= this.game.projection && !stretch
      ? (frameWidth * scale) / 2
      : frameWidth;

    // Each layer gets a frame of its own on the shared sheet, so two layers
    // drawn from one sheet can show different tiles.
    const anim = `tileLayer:${name}`;
    spriteSheet.define(anim, tileX, tileY);
    // The layer's tiles live at fixed world coordinates and draw under the
    // camera, so the layer tiles the *world* — a size in world units,
    // independent of the display, the render resolution and resizes.
    const tileCountX = Math.ceil(this.game.options.worldWidth / tileSize);
    const tileCountY = Math.ceil(this.game.options.worldHeight / tileSize);

    const built = this.game.layers.constructLayer(spriteSheet, tileCountX, tileCountY, tileSize, { anim });
    if (cells) {
      // Only the listed cells exist; the rest of the grid is empty. A
      // dungeon's floor stops at its walls rather than filling the rock.
      // A four-entry cell picks its own frame on the sheet (a painted
      // layer, E8); a two-entry one draws the layer's `tileX, tileY`.
      const frames = new Set<string>();
      const frameAnim = (tx?: number, ty?: number): string => {
        if (tx === undefined) return anim;
        const key = `${anim}:${tx},${ty}`;
        if (!frames.has(key)) {
          spriteSheet.define(key, tx, ty!);
          frames.add(key);
        }
        return key;
      };
      const keep = new Map(cells.map(([i, j, tx, ty]): [number, string] => [i * tileCountY + j, frameAnim(tx, ty)]));
      built.tiles = built.tiles.map((tile, index) => (keep.has(index) ? { ...tile!, anim: keep.get(index)! } : null));
    }
    this.game.layers.addLayer(name, built, { zIndex, parallax, repeat, scale, stretch });
  }

  /**
   * Build the background and every tile layer again from the config, in
   * place: the editor's path for a painted cell, a reparallaxed layer, a
   * renamed one (E8) — never a game rebuild. Edit mode only: a played
   * scene's layers may include what game code added, which only it could
   * put back.
   */
  rebuildTileLayers(): void {
    if (!this.game.editMode) throw new Error('Scene.rebuildTileLayers is an edit-mode operation');
    if (this.game.headless) return;
    this.game.layers.clear();
    if (this.config.background) this.setupBackground(this.config.background);
    for (const layer of this.config.tileLayers ?? []) this.setupTileLayer(layer);
    this.game.invalidate();
  }

  /**
   * A path by the name an entity's scene object used for it. A composed
   * object (`room-1/cart`) names the paths of the scene it came from,
   * which composition put under the same prefix.
   */
  pathFor(entity: Entity | null | undefined, name: string): Path | null {
    const id = entity?.sceneId ?? '';
    const prefix = id.includes('/') ? id.slice(0, id.lastIndexOf('/') + 1) : '';
    return this.paths.get(prefix + name) ?? null;
  }

  /**
   * The editor's path for an edited look — `world.lighting`, `post` or
   * `cycle` — from the config, in place: a slider dragged over the light
   * must not rebuild the level. Edit mode only.
   */
  rebuildLook(): void {
    if (!this.game.editMode) throw new Error('Scene.rebuildLook is an edit-mode operation');
    this.#lastLook = null;
    const cycle = this.config.world?.cycle;
    this.cycle = cycle ? cycleState(cycle) : null;
    if (this.#lookApplied) {
      const renderer = this.game.renderer;
      renderer.setAmbientLight(null);
      renderer.setPostEffects(null);
      this.#lookApplied = false;
    }
    if (!this.game.headless) this.#applyLook();
    this.game.invalidate();
  }

  /** Show the cycle at `phase` without writing it: the editor's scrubber. Edit mode only. */
  previewCycle(phase: number): void {
    if (!this.game.editMode) throw new Error('Scene.previewCycle is an edit-mode operation');
    if (!this.cycle) return;
    this.cycle.phase = phase;
    if (!this.game.headless) this.#applyLook();
    this.game.invalidate();
  }

  /** The editor's path for an edited `paths` block: the map again, from the config. Edit mode only. */
  rebuildPaths(): void {
    if (!this.game.editMode) throw new Error('Scene.rebuildPaths is an edit-mode operation');
    this.paths = pathsOf(this.config);
  }

  async setupLevelScene(): Promise<void> {
    if (!this.config.layers) {
      return
    }

    if (this.game.physics.dimensions === 3) this.setupProps();

    for (const layer of this.config.layers) {
      for (const object of layer.objects) this.materializeObject(object);
    }

    // The baked navmeshes, once the level's bodies stand: the stamp check
    // reads them. Headless too — a server routes as a browser does.
    await this.game.nav.loadScene(this);
  }

  /**
   * Build one placed object of a level — its entity, body, constraints and
   * registration — exactly as a load builds each, and return the entity
   * (null when its prefab is unknown). The object is a *loaded* one:
   * defaults applied and `uses` expanded, as `SceneLoader` returns it.
   */
  materializeObject(object: ObjectConfig): Entity | null {
    const base = this.config.prefabs?.[object.prefab];
    if (!base) {
      console.error(`Prefab not found: ${object.prefab}`);
      return null;
    }
    // What this one object makes of the prefab. `physics` merges field
    // by field so an override can change the friction without
    // restating the body type.
    const prefab = object.overrides
      ? {
        ...base,
        ...object.overrides,
        physics: { ...base.physics, ...object.overrides.physics },
        mesh: { ...base.mesh, ...object.overrides.mesh } as MeshConfig,
        ...((base.light || object.overrides.light) && { light: { ...base.light, ...object.overrides.light } })
      }
      : base;

    const entity = this.createPrefabInstance({
      type: prefab.actor,
      x: object.x,
      y: object.y,
      z: object.z,
      width: object.width,
      height: object.height,
      depth: object.depth,
      sprite: prefab.spritesheet,
      animation: prefab.defaultAnimation,
      mesh: prefab.mesh,
      light: prefab.light,
      // Placement is the object's, material is the prefab's: an object
      // may rotate its instance (a ramp is a tilted platform) without
      // the prefab having to know.
      physics: object.angle !== undefined || object.rotation
        ? {
          ...prefab.physics,
          ...(object.angle !== undefined && { angle: object.angle }),
          ...(object.rotation && { rotation: quaternion(object.rotation) })
        }
        : prefab.physics,
      // The prefab's properties are what every one of its objects starts
      // with; a placed object's own win, field by field.
      options: this.#resolveAssetProperties(prefab.actor,
        prefab.properties ? { ...prefab.properties, ...object.properties } : object.properties)
    });
    if (!entity) return null;

    // After the actor's own constructor, so a scene can retune what
    // the actor set up rather than race it.
    this.#applyConstraints(entity, prefab.constraints, object.constraints,
      `object '${object.id}'`);
    entity.sceneId = object.id;
    entity.prefab = object.prefab;
    // The object it was built from, for a server to have a client build the
    // same one from its own copy of the scene: the prefab's constraints,
    // art and light, not just the actor and its body.
    if (entity.spawnInfo) entity.spawnInfo.object = object;
    this.entitiesById.set(object.id, entity);
    if (object.zIndex !== undefined) entity.zIndex = object.zIndex;
    this.game.entities.add(entity);
    // Either world takes the body it made.
    this.game.physics.add(entity.body);
    return entity;
  }

  /**
   * Put one more of a prefab into the running level: the way a spawner
   * drops what the scene already describes.
   *
   * `game.spawn` takes an actor and a body spec, so code that adds a
   * prefab's object at run time ends up restating the prefab — the
   * collider, the sprite, the constraints — and drifts from it. This
   * builds the object the scene file's prefab describes, so a ball
   * dropped by a spout is the same ball, grab and all, as the ones the
   * level opened with.
   *
   * The new object gets a scene id of its own (`ball-7`: the prefab and
   * the next ordinal past any the file placed), so rules and
   * the HUD can find it and a tally counts it, and nothing is written
   * back to the scene file: it is a spawn, not an edit.
   *
   * @param prefab - A key of the scene's `prefabs`
   * @param where - A height left out matches the width; both left out are a
   *   placed object's default size, as in a scene file
   * @returns The entity, or null for an unknown prefab
   */
  spawnPrefab(prefab: string, where: PrefabPlacement): Entity | null {
    if (!this.config.prefabs?.[prefab]) {
      console.error(`Prefab not found: ${prefab}`);
      return null;
    }
    return this.materializeObject({
      ...where,
      prefab,
      id: where.id ?? this.#spawnId(prefab),
      width: where.width ?? DEFAULT_OBJECT_SIZE,
      height: where.height ?? where.width ?? DEFAULT_OBJECT_SIZE
    });
  }

  /**
   * The spawn point a player should come in at: the first, in scene order,
   * with no avatar inside its reach; when every one is taken, the one with
   * the fewest. Null when the level places none.
   * @param ignore - An avatar that does not count: the one being placed
   */
  freeSpawnPoint(ignore: Entity | null = null): SpawnPoint | null {
    const points = [...this.game.entities].filter((entity): entity is SpawnPoint => entity instanceof SpawnPoint && !entity.dead);
    if (!points.length) return null;
    const avatars = this.game.players.avatars.filter((avatar) => avatar !== ignore);
    const inside = (point: SpawnPoint): number => avatars.filter((avatar) => point.holds(avatar)).length;
    let best = points[0]!;
    let fewest = Infinity;
    for (const point of points) {
      const count = inside(point);
      if (count === 0) return point;
      if (count < fewest) { best = point; fewest = count; }
    }
    return best;
  }

  /**
   * Put an avatar at the first free spawn point, at rest: where a level's
   * player starts, and where a game sends a fallen one back. Returns the
   * point, or null when the level places none (and leaves it where it is).
   */
  placeAtSpawnPoint(avatar: Entity): SpawnPoint | null {
    const point = this.freeSpawnPoint(avatar);
    if (!point) return null;
    avatar.body.setPosition({ ...point.body.position });
    avatar.body.setVelocity({ x: 0, y: 0 });
    return point;
  }

  /**
   * A player's avatar, made from the scene's own `world.player` object —
   * its prefab, size, properties and constraints — at a free spawn point,
   * or where that object stands when the level places none, and owned by
   * the player. What the server does when a player joins. Null when the
   * level names no player.
   */
  spawnAvatar(player: Player): Entity | null {
    const template = this.#playerObject();
    if (!template) return null;
    const { id, ...placement } = template;
    const at: Pick<ObjectConfig, 'x' | 'y' | 'z'> = this.freeSpawnPoint()?.body.position ?? template;
    const avatar = this.spawnPrefab(template.prefab, { ...placement, x: at.x, y: at.y, ...(at.z !== undefined && { z: at.z }) });
    if (!avatar) return null;
    avatar.playerId = player.id;
    player.avatar = avatar;
    return avatar;
  }

  /** The placed object `world.player` names, as the scene file has it, or null. */
  #playerObject(): ObjectConfig | null {
    const id = this.config.world?.player;
    if (!id) return null;
    for (const layer of this.config.layers ?? []) {
      const found = layer.objects?.find((object) => object.id === id);
      if (found) return found;
    }
    return null;
  }

  /** The next id for a spawned object of this prefab, past any the scene file placed. */
  #spawnId(prefab: string): string {
    let n = (this.spawned.get(prefab) ?? 0) + 1;
    while (this.entitiesById.has(`${prefab}-${n}`)) n++;
    this.spawned.set(prefab, n);
    return `${prefab}-${n}`;
  }

  /**
   * A placed object's properties with the asset names resolved: a property
   * the actor declares as `s.ref('spritesheet')` arrives as the scene's
   * loaded `SpriteSheet`, one declared `s.ref('image')` as the image. An
   * actor names its art in data — the flame its ship trails, a ground
   * texture — and the scene hands it over loaded. Headless there is no
   * art, and the property arrives as null.
   *
   * A property declared as a list or a record of refs
   * (`s.array(s.ref('image'))`) is resolved the same way, entry by entry:
   * a scenery actor that paints a plane from a handful of silhouettes
   * takes the set the scene gives it, so which art each plane is made of
   * is the scene's to change.
   */
  #resolveAssetProperties(actor: string, properties: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    const fields = actorPropertyFields(this.game.actors?.get(actor));
    if (!fields || !properties) return properties;
    const loaded: Record<string, ReadonlyMap<string, unknown>> = { spritesheet: this.spriteSheets, image: this.sprites };
    const assetsFor = (desc: SchemaDescriptor | undefined) => (desc?.kind === 'ref' ? loaded[desc.scope!] : null);
    const lookup = (assets: ReadonlyMap<string, unknown>, name: unknown): unknown => (typeof name === 'string' ? assets.get(name) ?? null : null);
    let resolved = properties;
    const put = (key: string, value: unknown): void => {
      if (resolved === properties) resolved = { ...properties };
      resolved[key] = value;
    };
    for (const [key, desc] of Object.entries(fields)) {
      const value = properties[key];
      if (value === undefined || value === null) continue;
      if (desc?.kind === 'ref') {
        const assets = assetsFor(desc);
        if (assets && typeof value === 'string') put(key, lookup(assets, value));
      } else if (desc?.kind === 'array' || desc?.kind === 'record') {
        const assets = assetsFor(desc.kind === 'array' ? desc.item : desc.value);
        if (!assets || typeof value !== 'object') continue;
        put(key, Array.isArray(value)
          ? value.map((name) => lookup(assets, name))
          : Object.fromEntries(Object.entries(value).map(([role, name]) => [role, lookup(assets, name)])));
      }
    }
    return resolved;
  }

  /**
   * An editor's in-place change to one placed object: the entity with
   * scene id `id` (if any) goes, and `object` (a loaded object, or null
   * to only remove) is built in its place — the same slot in the draw
   * order, so an edit does not move a sprite above its neighbours. A new
   * object with no predecessor goes right after the entity of `after`,
   * the object before it in the document, or last.
   *
   * Edit mode only: a played scene's entities carry simulation state a
   * rebuild would discard, and play has `spawn` for what appears.
   * @param id - The scene id the object had, or null for a new one
   * @param object - The loaded object to build, or null
   */
  replaceObject(id: string | null, object: ObjectConfig | null, { after = null }: { after?: string | null } = {}): Entity | null {
    if (!this.game.editMode) throw new Error('Scene.replaceObject is an edit-mode operation');
    const entities = this.game.entities;
    const order = [...entities];
    const old = id === null ? undefined : this.entitiesById.get(id);
    let slot = old ? order.indexOf(old) : -1;
    if (old) {
      old.destroy();
      entities.delete(old);
      this.game.physics.remove(old.body);
      this.entitiesById.delete(id!);
      if (this.game.player === old) this.game.player = null;
    }
    const entity = object ? this.materializeObject(object) : null;
    if (!entity) {
      this.game.invalidate();
      return null;
    }
    if (slot < 0 && after !== null) {
      const previous = this.entitiesById.get(after);
      if (previous && previous !== entity) slot = order.indexOf(previous) + 1;
    }
    if (slot >= 0) {
      // Sets keep insertion order; putting one back mid-order is a rebuild.
      const list = order.filter((each) => each !== old);
      list.splice(Math.min(slot, list.length), 0, entity);
      entities.clear();
      for (const each of list) entities.add(each);
    }
    this.game.invalidate();
    return entity;
  }


  /**
   * Attach and tune the constraints a prefab and a placed object declare.
   *
   * One rule: an entry whose slot is already filled — by the actor's
   * constructor, or by the prefab — retunes what is there through
   * `configure`, and an entry for an empty slot constructs it. An
   * object's entry merges over the prefab's, so one guard can patrol
   * faster without a prefab of its own.
   *
   * Params are validated here as well as in the loader, which can only
   * check the entries whose `type` the document names. An entry that
   * retunes names no type, and until the entity exists nothing says which
   * class fills that slot.
   *
   * @param where - For error messages.
   */
  #applyConstraints(
    entity: Entity, fromPrefab: Record<string, ConstraintConfig> | undefined,
    fromObject: Record<string, ConstraintConfig> | undefined, where: string
  ): void {
    if (!fromPrefab && !fromObject) return;

    const slots = new Set([...Object.keys(fromPrefab ?? {}), ...Object.keys(fromObject ?? {})]);
    for (const slot of slots) {
      const declared = fromPrefab?.[slot];
      const override = fromObject?.[slot];
      const type = override?.type ?? declared?.type;
      const existing = entity.getConstraint(slot);
      const problem: Problem = (message) => {
        throw new Error(`M2D scene '${this.config.name}': ${where}, constraint '${slot}': ${message}`);
      };

      if (!type && !existing) {
        problem('nothing attached one and no type was given');
      }

      const ConstraintClass = type ? this.game.constraintTypes.get(type) : existing!.constructor as ConstraintClass;
      if (!ConstraintClass) problem(`constraint type '${type}' is not registered`);
      // Naming a different type for a slot something else already fills
      // would either discard that constraint and the callbacks its actor
      // wired up, or quietly configure the wrong object. Neither is a
      // thing to guess at.
      if (existing && ConstraintClass !== existing.constructor) {
        problem(`type '${type}' conflicts with the ${existing.constructor.name} already attached; ` +
          'omit the type to retune it, or use a different slot');
      }

      const params = this.#constraintParams(
        ConstraintClass, { ...declared?.params, ...override?.params }, problem);

      if (existing) existing.configure(params);
      else entity.addConstraint(slot, new ConstraintClass(entity, params));
    }
  }

  /** Validated params for one constraint entry. */
  #constraintParams(ConstraintClass: ConstraintClass, params: Record<string, unknown>, problem: Problem): Record<string, unknown> {
    return validate(constraintParamsSchema(ConstraintClass), params, {
      fail: (path, message) => problem(`${path ? `${path}: ` : ''}${message}`)
    }) as Record<string, unknown>;
  }

  /**
   * One entity from a prefab: `game.createEntity` with the scene's sprite
   * sheet resolved from its name and the prefab's animation started.
   */
  createPrefabInstance({ sprite, animation, ...spec }: PrefabInstance): Entity | null {
    const entity = this.game.createEntity({
      ...spec,
      spritesheet: this.spriteSheets.get(sprite!)
    });
    if (!entity) return null;

    entity.setAnimation(animation || 'default');
    return entity;
  }

  /**
   * What a scene-JSON button does when clicked, in a UI scene or a
   * level's HUD.
   *
   * `"set"` records a choice first: one of the project's takes the value. Then
   * `"action"` names a behaviour rather than a scene: `'settings'` opens the
   * mounted settings menu (`game.settings`), anything else is handed to the
   * scene config's `onAction(action)` hook. `"onClick"` switches scenes; a
   * missing scene logs an error rather than rejecting inside a click handler.
   */
  runButtonAction({ action, onClick, set }: Pick<ButtonProperties, 'action' | 'onClick' | 'set'>): void {
    if (set) this.game.choices.set(set.choice, set.value!);
    if (action) {
      if (action === 'settings' && this.game.settings) {
        this.game.settings.open();
      } else if (this.config.onAction) {
        this.config.onAction(action);
      } else {
        console.warn(`Scene button action '${action}' has no handler` +
          (action === 'settings' ? ' (no SettingsMenu mounted)' : ''));
      }
      return;
    }
    if (onClick) {
      Promise.resolve(this.game.sceneManager.switchTo(onClick))
        .catch(error => console.error(`Scene button: cannot switch to scene '${onClick}'`, error));
    }
  }

  async setupUIScene(): Promise<void> {
    this.#buildUIElements();
  }

  /**
   * Build the editor's view of a UI scene again from the config, in
   * place (E9): the elements clear and reconstruct, each findable by id.
   * Edit mode only, like `replaceObject`.
   */
  rebuildUIScene(): void {
    if (!this.game.editMode) throw new Error('Scene.rebuildUIScene is an edit-mode operation');
    this.ui.clear();
    this.#buildUIElements();
    this.game.invalidate();
  }

  #buildUIElements(): void {
    const built = new Map<string, UIElement>();
    this.uiById = built;
    if (!this.config.elements) return;

    this.config.elements.forEach(element => {
      // A backdrop covers the screen and has no place of its own.
      const { x, y, anchor } = element as Placement;
      const common = { x, y, anchor };
      let made: UIElement | null = null;

      switch (element.type) {
        case 'button':
          made = sceneButton(this, common, element.properties ?? {});
          break;

        case 'text': {
          const properties = (element.properties ?? {}) as UITextOptions;
          made = new UIText({
            ...common,
            text: properties.text,
            color: properties.color,
            fontSize: properties.fontSize,
            fontFamily: properties.fontFamily,
            fontWeight: properties.fontWeight,
            fontStyle: properties.fontStyle,
            align: properties.align,
            ...defined({ letterSpacing: properties.letterSpacing })
          });
          break;
        }

        case 'image':
          if (element.sprite) {
            const properties = (element.properties ?? {}) as Pick<UIImageOptions, 'width' | 'height'> & { scale?: number };
            made = new UIImage({
              ...common,
              image: this.sprites.get(element.sprite),
              width: properties.width,
              height: properties.height,
              imageScale: properties.scale
            });
          }
          break;

        case 'rect': {
          const { width, height, color } = element as Pick<UIRectangleOptions, 'width' | 'height' | 'color'>;
          made = new UIRectangle({
            ...common,
            width,
            height,
            color,
            fill: element.fill ?? false,
            interactive: element.properties?.interactive ?? false
          });
          break;
        }

        case 'menuItem': {
          const properties = (element.properties ?? {}) as Omit<MenuItemProperties, keyof MenuItemLook> & MenuItemLook;
          made = new UIMenuItem({
            ...common,
            pivot: properties.align === 'center' ? 'center' : properties.align === 'right' ? 'right' : 'left',
            width: properties.width ?? 340,
            height: properties.height ?? 44,
            text: properties.text,
            onSelect: () => this.runButtonAction(properties),
            variant: properties.variant,
            align: properties.align,
            ...defined({
              uppercase: properties.uppercase,
              fontSize: properties.fontSize,
              fontFamily: properties.fontFamily,
              fontWeight: properties.fontWeight,
              letterSpacing: properties.letterSpacing,
              color: properties.color,
              selectedColor: properties.selectedColor,
              barColor: properties.accentColor
            })
          });
          break;
        }

        case 'backdrop': {
          const properties = element.properties ?? {};
          made = new UIBackdrop({
            ...defined({
              gradient: properties.from || properties.to
                ? { from: (properties.from ?? properties.to)!, to: (properties.to ?? properties.from)!, angle: properties.angle ?? 90 }
                : undefined,
              image: element.sprite ? this.sprites.get(element.sprite) : undefined,
              imageOpacity: properties.imageOpacity,
              drift: properties.drift,
              motes: properties.motes,
              moteColor: properties.moteColor,
              scanlines: properties.scanlines,
              vignette: properties.vignette,
              seed: properties.seed,
              wash: properties.wash,
              layers: properties.layers?.length ? this.#backdropLayers(properties.layers) : undefined
            })
          });
          break;
        }

        case 'component': {
          const make = this.game.uiComponents.get(element.component);
          if (!make) throw new Error(`M2D: UI component '${element.component}' is not registered (game.registerUIComponent)`);
          made = make(this, { ...common, properties: (element.properties ?? {}) as Record<string, unknown> });
          break;
        }
      }
      if (!made) return;
      this.ui.add(made);
      if (element.id) built.set(element.id, made);
    });
  }

  /** Fresh layers for a backdrop, each made by the painter its name is registered under. */
  #backdropLayers(names: string[]): BackdropLayer[] {
    return names.map((name) => {
      const make = this.game.backdropLayers.get(name);
      if (!make) throw new Error(`M2D: backdrop layer '${name}' is not registered (game.registerBackdropLayer)`);
      return make();
    });
  }

  /**
   * A scene visited again keeps its container, which its last exit left
   * faded out; an entrance animates from its values to the current ones,
   * so it would fade from nothing to nothing.
   */
  #restUI(): void {
    this.game.motion?.cancel(this.ui);
    Object.assign(this.ui, { opacity: 1, offsetX: 0, offsetY: 0, scaleX: 1, scaleY: 1 });
  }

  /** The listeners `#attachMenuFocus` registered, dropped on unload. */
  #focusOff: Array<() => void> = [];

  /**
   * Keyboard and gamepad navigation over a JSON UI scene (E9): a menu
   * made of elements is usable without a pointer, as a `UIScreen` is.
   * The scene owns a `FocusManager` over its container; Tab and the
   * arrows move, Enter and Space activate, a pointer landing on a control
   * moves focus there, and the first control is focused on entry so a
   * controller can start at once. Not in edit mode: nothing there is
   * pressed. Events are heard through the input manager's own bus, after
   * the router, so a screen on the stack still takes them first.
   */
  #attachMenuFocus(): void {
    const input = this.game.input;
    if (!input?.on) return;
    const focus = new FocusManager(this.ui);
    this.focus = focus;
    this.#focusOff.push(input.on('keydown', (event) => {
      if (event.consumed) return;
      switch (event.code) {
        case 'Tab':
          focus.advance(event.modifiers?.shift ? -1 : 1);
          event.consume();
          break;
        case 'ArrowUp': case 'ArrowDown': case 'ArrowLeft': case 'ArrowRight':
          focus.move(event.code.replace('Arrow', '').toLowerCase() as FocusDirection);
          event.consume();
          break;
        case 'Enter': case 'Space':
          if (focus.activate((type, extra) => input.makeSyntheticEvent(type, extra))) event.consume();
          break;
        default:
      }
    }));
    this.#focusOff.push(input.on('pointerdown', (event) => {
      const target = event.target as UIElement | null | undefined;
      if (target?.focusable && this.ui.children.includes(target)) {
        focus.keyboardMode = false;
        focus.focus(target);
      }
    }));
    // A menu of choices opens on the one in force: the line whose `set`
    // names the value its choice holds now. Any other menu opens on its first.
    const chosen = this.#chosenLine(focus);
    if (chosen) focus.focus(chosen);
    else focus.focusFirst();
  }

  /**
   * The element whose `set` names the choice the player has, if focus can
   * go there. Read from the player's state, as the simulation reads it:
   * online that is what the server granted, not what was asked for.
   */
  #chosenLine(focus: FocusManager): UIElement | null {
    const granted = this.game.players.local.state;
    const canFocus = new Set(focus.candidates());
    for (const element of this.config.elements ?? []) {
      const set = (element.properties as ButtonProperties | undefined)?.set;
      if (!set || granted[set.choice] !== set.value) continue;
      const built = this.uiById?.get(element.id);
      if (built && canFocus.has(built)) return built;
    }
    return null;
  }

  /** Whether this is a level a server simulates for this replica. */
  get #serverRuns(): boolean {
    return this.game.replica && this.config.type === 'level';
  }

  /**
   * Play the scene's way out — a UI scene's exit effects and leaving
   * transition — before a switch unloads it. The scene manager waits on
   * the promise; null when there is nothing to play.
   */
  leave(): Promise<void> | null {
    if (this.game.editMode || this.game.headless) return null;
    return this.effects?.exit() ?? null;
  }

  /**
   * Let go of what the scene's data started: rule and HUD listeners, the
   * camera controls, the UI scene's effects. On unload,
   * and before a load, since a game-over restart loads the scene again
   * without unloading it, and a second set would run beside the first.
   */
  #release(): void {
    this.rules?.unlisten();
    this.hud?.unlisten();
    this.rules = null;
    this.hud = null;
    this.cameraControls?.detach();
    this.cameraControls = null;
    this.effects = null;
  }

  /** `onHide` (with a display), then `onExit`, then tear down. */
  unload(): void {
    const headless = this.game.headless;
    if (!headless && !this.game.editMode) this.config.onHide?.();
    if (!this.#serverRuns && !this.game.editMode) this.config.onExit?.();

    // Those entities are gone with the scene: each lets go of what it
    // started (a sound loop, an input registration), and holding them here
    // would keep every body of every scene ever loaded alive. onExit runs
    // first so it can still look one up.
    for (const entity of this.game.entities) entity.destroy?.();
    this.entitiesById.clear();
    this.spawned.clear();
    // A load still in the air must not land in a scene that has gone, and
    // every model this scene brought in gives its GPU memory back — which
    // is what used to leak a level's worth on each scene change.
    this.props.unload();
    this.game.nav.unload();
    for (const model of this.models.values()) this.game.renderer?.unloadModel?.(model);
    this.models.clear();
    // The level's rules, HUD and cycle are this scene's; headless too.
    this.#release();
    this.counters = null;
    this.cycle = null;
    this.#lastLook = null;

    // Headless there is no camera, UI or cursor to reset, only the scene's
    // timers (see the end of this method).
    if (headless) {
      this.game.time?.clear();
      return;
    }

    this.game.renderer?.unloadMaterials?.(this.meshMaterials.values());
    this.meshMaterials.clear();

    // Camera setup is scene state: the mode, bounds, zoom or rotation follow
    // this scene chose must not leak into the next one. onExit runs first so
    // it can still read the camera it configured.
    this.game.camera.resetConfig();
    // So does the look the document set, and the music it started.
    if (this.#lookApplied) {
      const renderer = this.game.renderer;
      renderer.setAmbientLight(null);
      renderer.setPostEffects(null);
      this.#lookApplied = false;
    }
    if (this.#musicStarted) {
      this.game.soundManager?.stopMusic();
      this.#musicStarted = false;
    }

    this.sprites.clear();
    this.images.clear();
    this.spriteSheets.clear();
    this.ui.clear();
    for (const off of this.#focusOff) off();
    this.#focusOff = [];
    this.focus = null;

    // Reset cursor style
    this.game.renderer.setCursor('default');

    // The elements the router was hit-testing no longer exist.
    this.game.input.setUIContainer(null);

    // Nor do the entities a scheduled callback would have reached into.
    // Timers belong to the scene that armed them; one meant to outlive a
    // switch is armed again by the next scene's onEnter.
    this.game.time?.clear();
  }

  /**
   * One simulation tick, before the physics step. Entities and the scene's
   * `onFixedUpdate` hook run here with the constant dt; it is the only
   * place scene-level code should change the game's state.
   * @param dt - Seconds; always `game.time.fixedTimestep`.
   */
  fixedUpdate(dt: number): void {
    const { profiler, zones } = this.game;
    if (this.config.type === 'level') {
      profiler.measure(zones.tickEntities, () => this.#tickEntities(dt));
      profiler.measure(zones.rules, () => this.rules?.fixedUpdate());
    }
    profiler.measure(zones.tickHook, () => this.config.onFixedUpdate?.(dt));
  }

  #countStreamedModels(): void {
    const { profiler, profilerCounters: counters } = this.game;
    const streamed = this.props.takeStreamed();
    profiler.count(counters.modelsStreamedIn, streamed.in);
    profiler.count(counters.modelsStreamedOut, streamed.out);
  }

  #tickEntities(dt: number): void {
    const { entities, profiler, classCosts } = this.game;
    // A tick spawns and removes entities, so it walks a copy.
    if (profiler.timesClasses) for (const entity of [...entities]) classCosts.time('tick', entity, () => entity.fixedUpdate(dt));
    else for (const entity of [...entities]) entity.fixedUpdate(dt);
  }

  /**
   * One frame of presentation, after the ticks and before drawing: entity
   * animation and the scene's `onUpdate` hook, with the frame's game-time
   * delta. Skipped while paused.
   * @param deltaTime - Seconds of game time this frame.
   */
  update(deltaTime: number): void {
    if (this.config.type === 'level') {
      const { entities, profiler, classCosts } = this.game;
      if (profiler.timesClasses) entities.forEach(entity => classCosts.time('update', entity, () => entity.update(deltaTime)));
      else entities.forEach(entity => entity.update(deltaTime));
      this.#updateCycle(deltaTime);
      this.cameraControls?.update(this.game.time?.unscaledDelta ?? deltaTime);
      // A bound post field follows its value every frame; the look is
      // only re-sent to the renderer when it changed.
      if (this.config.world?.postBind?.length && this.game.physics.dimensions !== 3 && !this.game.headless) this.#apply2DLook(this.#currentLook());
    }

    this.game.profiler.measure(this.game.zones.updateHook, () => this.config.onUpdate?.(deltaTime));
  }

  /**
   * Tick the UI tree.
   *
   * Separate from `update` because the engine loop calls it every frame,
   * including while `game.paused` holds the simulation still. A menu drawn
   * over a frozen game still has to animate, measure its text and respond —
   * freezing it along with the physics is the one thing that would make the
   * pause obvious for the wrong reason.
   *
   * @param deltaTime - Seconds since the last frame
   */
  updateUI(deltaTime: number): void {
    this.ui.updateTree(deltaTime);
    this.focus?.prune();
    this.effects?.update(deltaTime);
  }

  draw(deltaTime: number): void {
    const { profiler, zones } = this.game;
    // Game code stays out of an edited world; what the document declares still draws.
    const hooks: Partial<SceneConfig> = this.game.editMode ? {} : this.config;

    profiler.measure(zones.drawHooks, () => hooks.onDrawBackground?.(deltaTime));
    if (this.config.type === 'level') {
      this.drawWorld(deltaTime);
      drawToolVolumes2D(this.game);
      drawNavMesh2D(this.game);
    }
    profiler.measure(zones.drawHooks, () => hooks.onDraw?.(deltaTime));
  }

  /**
   * Tile layers and entities in one ascending order: by `zIndex`, then by
   * `depth` among entities sharing one. A layer draws as a whole at its
   * `zIndex`, before the entities at that index. The sort is stable, so
   * entities that tie keep scene order, as they always did.
   */
  drawWorld(deltaTime: number): void {
    const { profiler, zones, layers, classCosts } = this.game;
    const entities = profiler.measure(zones.sortEntities, () => this.#orderedEntities());
    let drawn = 0;
    const drawEntitiesUpTo = (end: number) => {
      if (end <= drawn) return;
      profiler.measure(zones.drawEntities, () => {
        if (profiler.timesClasses) {
          while (drawn < end) {
            const entity = entities[drawn++]!;
            classCosts.time('draw', entity, () => this.#drawEntity2D(entity, deltaTime));
          }
        }
        else while (drawn < end) this.#drawEntity2D(entities[drawn++]!, deltaTime);
      });
    };
    let below = 0;
    for (const [, layer] of layers.layers) {
      while (below < entities.length && entities[below]!.zIndex < layer.zIndex!) below++;
      drawEntitiesUpTo(below);
      layers.drawOne(layer);
    }
    drawEntitiesUpTo(entities.length);
  }

  #drawEntity2D(entity: Entity, deltaTime: number): void {
    if (entityInView(this.game, entity)) entity.draw(deltaTime);
    else this.game.renderer.stats.culled++;
    const lit = entity.light && !entity.dead && entity.visible !== false;
    if (lit && lightInView(this.game, entity)) this.#drawLight2D(entity, entity.light as LightConfig);
  }

  /**
   * A 2D entity's `light` block, drawn at its body each frame: a disc of
   * `range`, or a spot along `direction` as wide as `outerCone`, with the
   * block's offset (in level units) and its shadow flag. The renderer
   * ignores it without an ambient set (`world.lighting.ambient`).
   */
  #drawLight2D(entity: Entity, light: LightConfig): void {
    const { x, y } = entity.renderPosition;
    const offset = light.offset ?? {};
    const direction = light.type === 'spot' ? light.direction : undefined;
    this.game.renderer.drawLight({
      x: x + (offset.x ?? 0), y: y + (offset.y ?? 0),
      radius: light.range ?? Math.max(entity.size.x, entity.size.y) * 2,
      color: light.color, intensity: light.intensity ?? 1,
      ...(direction && { angle: Math.atan2(direction.y ?? 0, direction.x ?? 0), cone: (light.outerCone ?? 0.5) * 2 }),
      shadows: light.shadow === true,
      z: offset.z ?? 0
    });
  }

  /**
   * The entities in draw order. The array is rebuilt every frame: the set
   * changes under spawning and death, and depth moves with every body.
   */
  #orderedEntities(): Entity[] {
    const list = [...this.game.entities];
    if (this.sortMode === 'insertion') {
      return list.sort((a, b) => a.zIndex - b.zIndex);
    }
    return list.sort((a, b) => (a.zIndex - b.zIndex) || (a.depth - b.depth));
  }

  drawUI(deltaTime: number): void {
    this.ui.drawTree(deltaTime);
  }

  /**
   * What a 3D renderer draws this frame: the camera, every visible entity
   * as its mesh at its body's blended transform, and whatever the scene's
   * `onRender(frame, deltaTime)` hook adds or changes — the sun, the fog,
   * extra geometry. The 2D `draw` path and its entity draw calls are not
   * used in 3D. See `Frame3D`.
   */
  frame3D(deltaTime: number): Frame3D {
    this.#frameParticles = null;
    const game = this.game;
    const camera = game.camera as Camera3D;
    // Before the frame is filled, so what arrived this frame is drawn this frame.
    const streamingDue = (game.time?.frame ?? 0) % STREAM_EVERY === 0;
    if (streamingDue) game.profiler.measure(game.zones.streamModels, () => this.streamModels(camera.position));
    this.#countStreamedModels();
    const frame = (game.renderer as WebGPURenderer).createFrame();
    frame.setCamera(camera);

    if (this.config.type === 'level') {
      if (!this.props.hidden) {
        for (const batch of this.batches) frame.addBatch(batch);
        for (const light of this.propLights) frame.addLight(light);
      }
      if (game.profiler.timesClasses) for (const entity of game.entities) game.classCosts.time('draw', entity, () => this.#addEntity3D(frame, entity, deltaTime));
      else for (const entity of game.entities) this.#addEntity3D(frame, entity, deltaTime);
      addToolVolumes3D(this, frame);
      addNavMesh3D(this, frame);
    }
    // The level's own environment, when it names one: the sky and the
    // light it bakes, drawn in edit mode too, so the editor shows it.
    const environment = this.config.world?.environment;
    if (environment && this.environments.has(environment)) frame.environment = this.environments.get(environment)!;
    // The level's own light and post look, from the document, in edit mode too.
    this.#applyFrameLook(frame);
    if (!game.editMode) game.profiler.measure(game.zones.drawHooks, () => this.config.onRender?.(frame, deltaTime));
    return frame;
  }

  #addEntity3D(frame: Frame3D, entity: Entity, deltaTime: number): void {
    if (entity.particles && !entity.dead && entity.visible) this.#addEntityParticles(entity.particles, entity);
    // A 3D frame never runs `entity.draw`, so it draws these constraints itself.
    if (!entity.dead && entity.visible !== false) {
      for (const constraint of entity.constraints.values()) {
        if ((constraint.constructor as ConstraintClass).draws3D) constraint.draw(deltaTime);
      }
    }
    const mesh = entity.mesh;
    if (!mesh || mesh.visible === false || !entity.visible || entity.dead) return;
    const body = entity.body as RapierBody3D;
    if (entity.light) frame.addLight(placeLight(entity.light as ConvertedLight, body.renderPosition));
    if (mesh.model) {
      this.#addModel(frame, mesh, body, deltaTime);
      return;
    }
    // An entity's own geometry (a strip built along a path) is in its
    // body's frame at scale 1; anything else is its shape at its size.
    const { geometry, scale } = entity.geometry ? { geometry: entity.geometry, scale: UNIT } : geometryFor(mesh.shape ?? body.shape, body.size);
    // Last frame's matrix comes back as this frame's previous, for
    // motion vectors; it lives on the entity because the frame does not.
    entity.lastModel = frame.add(geometry, {
      position: body.renderPosition,
      rotation: body.renderRotation,
      scale,
      color: mesh.color,
      metallic: mesh.metallic,
      roughness: mesh.roughness,
      emissive: instanceEmissive(mesh),
      checker: mesh.checker,
      castShadow: mesh.castShadow,
      material: this.meshMaterial(mesh, { moving: body.bodyType !== 'static' }),
      previousModel: entity.lastModel ?? undefined
    });
  }

  /** Entity-declared 3D particle fields gathered this frame; see #addEntityParticles. */
  #frameParticles: FrameParticles[] | null = null;

  /**
   * An entity's `entity.particles` record — one field of motes or smoke,
   * `{ kind, count, at, extent, radius, color, opacity, emissive, speed,
   * follow }` over its kind's defaults (particles.ts) — collected into the
   * frame as `entity.light` is, placed at the body unless it gives `at`.
   */
  #addEntityParticles(particles: ParticleField, entity: Entity): void {
    const at = particles.at ?? (entity.body as RapierBody3D).renderPosition;
    this.#frameParticles ??= [];
    this.#frameParticles.push(this.#frameField(particles, at));
  }

  /**
   * A model at a body: each part's node matrix under the body's transform,
   * scaled and offset as the mesh block says. The model's own materials
   * draw it; the mesh block's `emissive` adds to them.
   */
  #addModel(frame: Frame3D, mesh: Mesh3D, body: RapierBody3D, deltaTime: number): void {
    const model = this.models.get(mesh.model!);
    if (!model) return;
    const entity = body.entity;
    const s = mesh.scale ?? 1;
    const offset = mesh.offset ?? ZERO;
    // The body's rotation, then the entity's own heading about the up axis,
    // which a character that does not tumble steers its model with.
    const rotation = entity?.heading
      ? Quat.multiply(Quat.fromAxisAngle(UP, entity.heading), body.renderRotation)
      : body.renderRotation;
    const base = mat4.fromTRS(body.renderPosition, rotation, UNIT, this.#scratchBase);
    // Offset and scale in the body's frame, before the parts' own matrices.
    const local = mat4.fromTRS(offset, IDENTITY_Q, { x: s, y: s, z: s }, this.#scratchLocal);
    mat4.multiply(base, local, base);

    // A skinned or animated model gets an animator on first sight, playing
    // what the mesh block asked for; it advances on the frame, never the tick.
    // A model swapped under its key (another quality level) gets an animator of its own.
    let animator = entity?.animator?.model === model ? entity.animator : null;
    if (!animator && entity && (model.skinned || model.animations.length)) {
      animator = entity.animator = new Animator3D(model);
      const first = mesh.animation?.clip ?? model.animations[0]?.name;
      if (first) animator.play(first, { fade: 0, loop: mesh.animation?.loop ?? true, speed: mesh.animation?.speed ?? 1 });
    }
    animator?.update(deltaTime);

    // An entity picks its level here, by the same coverage the cull uses
    // for props: there are few entities and this keeps one record each.
    let parts = model.parts;
    if ((model.lods.length > 1 || (model.lods[0]?.coverage ?? 0) > 0) && !animator) {
      const camera = frame.camera;
      const p = body.renderPosition;
      const distance = Math.hypot(p.x - camera.position.x, p.y - camera.position.y, p.z - camera.position.z);
      const b = model.bounds;
      const radius = Math.hypot(b.max.x - b.min.x, b.max.y - b.min.y, b.max.z - b.min.z) * 0.5 * s;
      const level = lodFor(model, radius / (Math.max(distance, 1e-3) * Math.tan(camera.fov / 2)));
      parts = level === null ? [] : model.lods[level]!.parts;
    }
    const previous = entity?.lastModels ?? [];
    const current: Float32Array[] = [];
    parts.forEach((part, i) => {
      // A skinned part is placed by its joints, in model space; a rigid part
      // rides its node, animated or at its bind pose.
      const posed = part.skin !== null && animator ? { animator, skin: part.skin } : null;
      const partMatrix = posed ? null : (animator ? animator.nodeMatrix(part.node) : part.matrix);
      current[i] = frame.add(part.geometry, {
        model: partMatrix ? mat4.multiply(base, partMatrix) : Float32Array.from(base),
        material: part.material,
        color: WHITE, metallic: 1, roughness: 1,
        emissive: mesh.emissive ?? 0,
        previousModel: previous[i],
        castShadow: mesh.castShadow,
        skin: posed?.animator.jointMatrices(posed.skin),
        previousSkin: posed?.animator.previousJointMatrices(posed.skin),
        // Morph weights: the animator's when one drives them, else the
        // file's own resting weights.
        morphWeights: part.geometry.morphs ? (animator?.morphWeights(part.node) ?? part.weights) ?? undefined : undefined,
        previousMorphWeights: part.geometry.morphs ? (animator?.previousMorphWeights(part.node) ?? undefined) : undefined
      });
    });
    if (entity) entity.lastModels = current;
  }

  #scratchBase = new Float32Array(16);
  #scratchLocal = new Float32Array(16);
}

/** A scene's `[x, y, z, w]` rotation as the 3D physics takes it. */
function quaternion([x, y, z, w]: NonNullable<ObjectConfig['rotation']>): Quaternion {
  return { x, y, z, w };
}

/** Only the keys whose value is set, so a class's own defaults stand for the rest. */
function defined<T extends object>(options: T): Partial<T> {
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined)) as Partial<T>;
}

function pathsOf(config: SceneConfig | null | undefined): Map<string, Path> {
  return new Map(Object.entries(config?.paths ?? {}).map(([name, spec]): [string, Path] => [name, new Path(spec)]));
}

function cycleState(cycle: CycleConfig): CycleTurn {
  return { phase: cycle.phase ?? 0, target: cycle.phase ?? 0, period: cycle.period ?? 0, ease: cycle.ease ?? 1.5, count: cycle.states?.length ?? 0 };
}
