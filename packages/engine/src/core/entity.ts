import { Angle, DIRECTIONS_8 as DIRECTIONS } from './math.ts';
import type { Infer, SchemaDescriptor } from './schema.ts';
import type { Constraint } from './constraint.ts';
import type { PhysicsBody, PhysicsPoint } from './physics/index.ts';
import type { SpriteSheet } from './spriteSheet.ts';
import type { TextureSource } from './renderers/baseRenderer.ts';
import type { M2D } from './m2d.ts';
import type { Animator3D } from './animator3d.ts';
import type { ParticleField } from './particles.ts';
import type { ConvertedLight, Mesh3D } from './presentation3d.ts';
import type { Geometry3D } from './renderers/frame3d.ts';
import type { LightConfig, MeshConfig, ObjectConfig } from './sceneSchema.ts';
// Type-only: the conventional attach names below name the built-in classes.
import type { Abilities } from '../constraints/abilities.ts';
import type { Attack } from '../constraints/attack.ts';
import type { Chase } from '../constraints/chase.ts';
import type { Collectable } from '../constraints/collectable.ts';
import type { ContactDamage } from '../constraints/contactDamage.ts';
import type { DamageFlash } from '../constraints/damageFlash.ts';
import type { Footsteps } from '../constraints/footsteps.ts';
import type { Grabbable } from '../constraints/grabbable.ts';
import type { Health } from '../constraints/health.ts';
import type { Hover } from '../constraints/hover.ts';
import type { Interactive } from '../constraints/interactive.ts';
import type { KeyboardControl } from '../constraints/keyboardControl.ts';
import type { PathFollow } from '../constraints/pathFollow.ts';
import type { PointerMove } from '../constraints/pointerMove.ts';
import type { ProximityPrompt } from '../constraints/proximityPrompt.ts';

/**
 * The names a constraint is conventionally attached under, to the class
 * found there — what types `getConstraint('attack')` without a cast. The
 * imports are type-only: the entity still knows nothing of the built-ins
 * at runtime. A name not listed here falls back to `Constraint`.
 */
export interface ConstraintNameMap {
  abilities: Abilities;
  attack: Attack;
  chase: Chase;
  collectable: Collectable;
  contactDamage: ContactDamage;
  damageFlash: DamageFlash;
  footsteps: Footsteps;
  grab: Grabbable;
  health: Health;
  hover: Hover;
  interactive: Interactive;
  control: KeyboardControl;
  path: PathFollow;
  pointerMove: PointerMove;
  prompt: ProximityPrompt;
}

/** `game.createEntity`'s recipe, as the entity it made keeps it. */
export interface SpawnInfo {
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  z?: number;
  depth?: number;
  mesh?: MeshConfig;
  light?: LightConfig;
  sprite: string | null;
  animation: string | null;
  options: Record<string, unknown>;
  physics: Record<string, unknown>;
  /** The scene object it was built from, when it was. */
  object?: ObjectConfig;
}

/**
 * Optional members subclasses provide as fields *or* accessors (a trigger
 * computes `toolInPlay`), declared on the merged interface so the base
 * class defines no own property that would shadow a subclass's getter.
 */
export interface Entity {
  /** A tool entity's own label, over its class's; see core/toolVolumes.ts. */
  readonly toolLabel?: string;
  /** A tool entity that shows its box in play too (a trigger made visible). */
  readonly toolInPlay?: boolean;
  /** The prefab the scene built it from. */
  prefab?: string;
  /** How a server has a client make the same entity; see `game.spawn`. */
  spawnInfo?: SpawnInfo;
  /** The light the entity carries, following its body; in 3D with its colour in linear light. */
  light?: LightConfig | ConvertedLight | null;
  /** How a 3D entity is drawn; null in 2D, and for one the frame leaves out. */
  mesh?: Mesh3D | null;
  /** A 3D entity's own geometry, drawn instead of its collider's shape. */
  geometry?: Geometry3D | null;
  /** A field of 3D particles at the entity; see core/particles.ts. */
  particles?: ParticleField;
  /** Plays the clips of an animated 3D model. Made on the first frame that draws it. */
  animator?: Animator3D | null;
  /** The matrices last frame drew the entity with, for motion vectors: one for a shape, one per part for a model. */
  lastModel?: Float32Array;
  lastModels?: Float32Array[];
  /**
   * The direction of travel, kept by whatever steers the entity
   * (`PathFollow`, `Chase`, an actor's own control): screen angle in 2D,
   * yaw about +y in 3D. A 3D model steers by it; a 2D actor reads it when
   * drawing.
   */
  heading?: number;
  /** In the air by the actor's own account, where the physics world cannot tell: a faked hop in a plane. `Footsteps` asks. */
  isAirborne?: boolean;
  /** Set on the player by the console's `noclip`; a game may honour it, by flying for one. */
  noclip?: boolean;
  /** Out of play until a rule's `unseal` clears it; the actor says what that means for it. */
  sealed?: boolean;
  /** Called by a rule's `unseal`, after `sealed` is cleared. */
  onUnseal?(): void;
}

/** The body an actor is built around, as its constructor gets it. */
export type ActorBody = PhysicsBody;

/** The sprite sheet an actor is built with: null without one, and headless. */
export type ActorSprite = SpriteSheet | null;

/** A property as the constructor gets it: an asset the scene names arrives loaded, or null headless. */
type LoadedProperty<D> =
  D extends { kind: 'ref'; scope: 'image' } ? TextureSource | null :
  D extends { kind: 'ref'; scope: 'spritesheet' } ? SpriteSheet | null :
  D extends { kind: 'array'; item: infer I extends { kind: 'ref'; scope: 'image' | 'spritesheet' } } ? LoadedProperty<I>[] :
  D extends { kind: 'record'; value: infer V extends { kind: 'ref'; scope: 'image' | 'spritesheet' } } ? Record<string, LoadedProperty<V>> :
  D extends SchemaDescriptor ? Infer<D> : never;

type InferredProperties<F extends Readonly<Record<string, SchemaDescriptor>>> = Infer<{ kind: 'object'; fields: F }>;

/**
 * The options an actor's own `static properties` let a scene set, for its
 * constructor: `options: ActorOptions<typeof Guard> = {}`. A subclass adds
 * its base's: `ActorOptions<typeof Captain> & ActorOptions<typeof Guard>`.
 */
export type ActorOptions<A extends { properties: Readonly<Record<string, SchemaDescriptor>> }> =
  { [K in keyof InferredProperties<A['properties']>]: LoadedProperty<A['properties'][K & string]> };

export class Entity {
  name = 'Entity';

  /**
   * Fields a server sends to clients when they change, beside the
   * transform. A subclass adds its own with a `static replicated` array of
   * its own; the lists of every class in the chain are joined. Values must
   * be plain data. See net/replication.ts.
   */
  static replicated: string[] = ['elevation', 'visible', 'dead'] satisfies (keyof Entity)[];

  /**
   * What a scene may set in a placed object's `properties`, which reach
   * the constructor as `options`: schema descriptors from `core/schema.ts`
   * named after the fields they set, exactly as a constraint declares
   * `static params`. Defaults go in `initial`, never a schema `default` —
   * an object that sets one property must not thereby reset the rest.
   *
   * ```js
   * static properties = {
   *   speed: s.number({ initial: 120, positive: true, unit: 'px/s', label: 'Walk speed' }),
   *   label: s.string({ description: 'Shown above the head' })
   * };
   * ```
   *
   * The loader checks a scene against this when the actor is registered,
   * so a misspelled property fails on load naming its path rather than
   * doing nothing; an inspector reads it to draw the entity's fields.
   * Callbacks stay out of it: they are code, not scene data. An actor that
   * declares nothing takes any bag of properties, unchecked, as before.
   */
  static properties: Record<string, SchemaDescriptor> | null = null;

  /**
   * One line on what the actor is, for an editor's component library.
   * Empty means the class has nothing to say for itself beyond its name.
   */
  static description = '';

  /**
   * The one dimension the actor is for, 2 or 3, or null for both. A level
   * of the other dimension naming it is refused at load, and the editor
   * offers it only where it fits: a 2D sky has nothing to draw in 3D.
   */
  static dimensions: 2 | 3 | null = null;

  /**
   * A tool entity — a trigger, a spawn point, an invisible wall — says so
   * with `{ color, label }`: the engine draws it as a semi-transparent box
   * of that colour, always in the editor and in play under `r_showtools`.
   * Null for everything a player sees. A tool entity with no art draws
   * nothing itself and, in 3D, has no default mesh. See core/toolVolumes.ts.
   */
  static tool: { color: string; label: string } | null = null;

  /**
   * `(properties, { dimensions, fail }) => void`, or null: refuses at load
   * a combination of properties that cannot work, which a descriptor alone
   * cannot say — smoke in a 2D level. `properties` is the object's over
   * its prefab's; `fail(key, message)` names the property.
   */
  static refineProperties: ((properties: Record<string, unknown>, context: { dimensions: 2 | 3; fail: (key: string, message: string) => never }) => void) | null = null;

  body: PhysicsBody;
  sprite: SpriteSheet | null;
  game: M2D;
  netId: number | null;
  sceneId: string | null;
  playerId: string | null;
  constraints: Map<string, Constraint>;
  currentAnim: string | null;
  spriteFit: boolean;
  spriteSize: { x: number; y: number } | null;
  animTime: number;
  dead: boolean;
  visible: boolean;
  renderOffset: { x: number; y: number };
  renderAngleOffset: number;
  zIndex: number;
  elevation: number;
  _previousElevation: number;
  renderElevationOverride: number | null;
  size: { x: number; y: number };
  frameOffset: { x: number; y: number };
  headroom: number;
  _contacts: Set<PhysicsBody>;
  _depth: number | undefined;

  constructor(body: PhysicsBody, sprite: SpriteSheet | null, game: M2D) {
    if (!body) {
      throw new Error('Physics body is required');
    }
    if (!game) {
      throw new Error('Game instance is required');
    }

    this.body = body;
    this.sprite = sprite;
    this.game = game;

    /**
     * A stable id for networking, allocated in creation order and reset
     * with the scene, so a server and a client that build the same scene
     * agree on it. Null in a game object without the allocator (tests).
     */
    this.netId = game.allocateNetId?.(this) ?? null;
    /**
     * The `id` of the scene object this entity was placed from, or null for
     * an entity spawned during play. Author-chosen and stable across edits
     * and reloads, unlike `netId`, which is allocated in creation order.
     * Look one up with `scene.entitiesById`.
     */
    this.sceneId = null;
    /**
     * The player whose input drives this entity, by id, or null for the
     * local player. See core/players.ts.
     */
    this.playerId = null;

    // Link body to entity for collision detection
    body.entity = this;
    this.constraints = new Map();
    this.currentAnim = null;
    /**
     * How the sprite covers the body. `false` tiles the frame across the
     * size at its natural scale, right for a platform or a wall. `true`
     * stretches one frame to the size, right for a character whose frame
     * *is* its drawn size.
     */
    this.spriteFit = false;
    /**
     * The drawn size under `spriteFit`, when it differs from the body's
     * size: an isometric block whose ground footprint is 64 by 64 draws as
     * a 128 by 128 image. Null means the entity's `size`.
     */
    this.spriteSize = null;
    /** Seconds into the current animation; `update` advances it. */
    this.animTime = 0;
    this.dead = false;
    this.visible = true;

    /**
     * Purely visual displacement and rotation, added on top of the body's
     * interpolated transform when drawing. For decoration — a pickup's bob,
     * a marker's spin — that must never touch the physics body: writing a
     * body's position every frame means the solver, the queries and the
     * interpolation baseline all see scenery wobble. See the Hover
     * constraint for the packaged version.
     */
    this.renderOffset = { x: 0, y: 0 };
    this.renderAngleOffset = 0;

    /**
     * Draw order within the scene. Entities draw in ascending `zIndex`, and
     * within one `zIndex` by `depth`. Tile layers share the scale: the
     * background layer sits at -1, so an entity at -2 draws under the
     * floor and one at 10 draws over a canopy layer at 5.
     */
    this.zIndex = 0;

    /**
     * Height above the ground plane, in world units, for perspectives that
     * fake a third axis: a top-down jump, a beat 'em up's leap, a flight.
     * Simulation state — set it in `fixedUpdate`, where a hit test can ask
     * "is this thing in the air" — but one the physics body never sees: the
     * collider stays on the ground and only the drawn sprite rises. Drawing
     * reads `renderElevation`, blended between ticks like the position (and
     * on a replica taken from the server, which runs the ticks).
     */
    this.elevation = 0;
    this._previousElevation = 0;
    /**
     * `renderElevation` supplied from outside, for a replica drawing the
     * server's states instead of blending its own ticks, or null. See
     * net/interpolation.ts.
     * @type {number|null}
     */
    this.renderElevationOverride = null;

    /**
     * The drawn frame when it is not the collider. `createEntity` sets
     * `body.frame` for a prefab with a `footprint`: the body is the feet,
     * a short box at the bottom of the object, and the sprite stands above
     * it, so a character can walk behind a tree whose trunk is the only
     * solid part. `size` is then the frame, and `frameOffset` is where its
     * centre sits relative to the body's.
     */
    const frame = body.frame;
    this.size = frame ? { x: frame.width, y: frame.height } : body.size;
    this.frameOffset = frame ? { x: frame.offsetX ?? 0, y: frame.offsetY ?? 0 } : { x: 0, y: 0 };
    /**
     * How much of the drawn frame above the figure is empty sky, as a
     * fraction of its height — a prefab's `physics.footprint.headroom`.
     * A character sheet usually leaves room above the head for a jump or
     * a hat, and `overhead` takes it off so a bar or a marker sits on the
     * figure rather than floating over it.
     */
    this.headroom = frame?.headroom ?? 0;

    this._contacts = new Set();
  }

  /**
   * The sort key within a `zIndex`: entities with a smaller depth draw
   * first, so a larger one is nearer the viewer. By default the bottom edge
   * of the body — the feet — at the drawn position, which is the one rule
   * every 3/4 and isometric game shares: whatever stands lower on the
   * ground is in front. Assign a number to pin an entity's depth instead.
   */
  get depth(): number {
    if (this._depth !== undefined) return this._depth;
    const pos = this.body.renderPosition;
    const feetY = pos.y + this.body.size.y / 2;
    const projection = this.game.projection;
    return projection ? projection.toScreen(pos.x, feetY).y : feetY;
  }

  set depth(value: number | undefined) {
    this._depth = value;
  }

  addConstraint<K extends keyof ConstraintNameMap & string>(name: K, constraint: ConstraintNameMap[K]): void;
  addConstraint(name: string, constraint: Constraint): void;
  addConstraint(name: string, constraint: Constraint): void {
    this.constraints.set(name, constraint);
  }

  getConstraint<K extends keyof ConstraintNameMap & string>(name: K): ConstraintNameMap[K] | undefined;
  getConstraint(name: string): Constraint | undefined;
  getConstraint(name: string): Constraint | undefined {
    return this.constraints.get(name);
  }

  /**
   * Release everything the entity's constraints registered elsewhere.
   *
   * Most constraints only read and write the entity, and have nothing to
   * give back. The ones that register with an engine-wide service — an
   * `Interactive` entity sits in the input router's hit-test set — must be
   * torn down, or the router keeps hit-testing an entity that no longer
   * exists and clicks land on empty space.
   */
  /**
   * The owning player, or null when the local player drives this entity
   * (or the game has no players registry).
   */
  get player() {
    return this.playerId === null ? null : (this.game.players?.get(this.playerId) ?? null);
  }

  /**
   * This tick's input for this entity: the owning player's snapshot, or
   * the game's own. Constraints read this and never `game.input` directly,
   * so one actor serves a single-player game and every player on a server.
   */
  get input() {
    return (this.player ?? this.game.players?.local)?.snapshot ?? this.game.input!.snapshot;
  }

  destroy() {
    for (const constraint of this.constraints.values()) {
      constraint.destroy?.();
    }
    this.constraints.clear();
    this.dead = true;
  }

  /**
   * Take back what `destroy` let go of, for an entity a snapshot restore
   * returns to the world after it was removed: each constraint's optional
   * `revive()` (an `Interactive` registers with the input again). The
   * restore has already put back the constraints and their state. An actor
   * that started something outside itself starts it again here, calling
   * `super`.
   */
  revive() {
    for (const constraint of this.constraints.values()) {
      constraint.revive?.();
    }
  }

  /**
   * Something the simulation says happened to this entity: a hit, a death,
   * a step. Presentation — it runs after the tick that raised it, and on a
   * client for an event the server raised. Offered to each constraint, the
   * way a collision is. See core/events.ts.
   */
  onWorldEvent(name: string, data: Record<string, unknown>): void {
    for (const constraint of this.constraints.values()) {
      constraint.onWorldEvent?.(name, data);
    }
  }

  onCollisionStart(other: PhysicsBody): void {
    this._contacts.add(other);
    for (const constraint of this.constraints.values()) {
      constraint.onCollisionStart(other);
    }
  }

  onCollisionEnd(other: PhysicsBody): void {
    this._contacts.delete(other);
    for (const constraint of this.constraints.values()) {
      constraint.onCollisionEnd(other);
    }
  }

  /**
   * One simulation tick. Runs once per fixed step, before physics, with the
   * constant `dt`; this is where movement, cooldowns, damage and spawning
   * belong. The base method ticks the constraints. Call `super.fixedUpdate`
   * when overriding. `dt` is seconds; always `game.time.fixedTimestep`.
   */
  fixedUpdate(dt: number): void {
    if (this.dead) return;

    // The baseline `renderElevation` blends from. Taken here, before the
    // constraints and the subclass change the value, which is why an
    // override should call `super.fixedUpdate` first.
    this._previousElevation = this.elevation;

    for (const constraint of this.constraints.values()) {
      if (!constraint.suspended) constraint.fixedUpdate(dt);
    }
  }

  /**
   * The scene this entity is playing in — the current one — or null before
   * the first tick. What an actor reads the level through: `scene.counters`
   * for the rules' numbers, `scene.pathFor` for its paths. During the
   * scene's own build the previous scene may still be current, so read it
   * in `fixedUpdate`, `update` or `draw`, not in the constructor.
   */
  get scene() {
    return this.game.sceneManager?.getCurrentScene() ?? null;
  }

  /**
   * One frame of presentation, with the frame's game-time delta: animation
   * cycles, flashes, anything visual that is not the physics body. The base
   * method updates the constraints. Nothing here should change what the
   * simulation sees; that is `fixedUpdate`.
   */
  update(deltaTime: number): void {
    if (this.dead) return;

    this.animTime += deltaTime;
    for (const constraint of this.constraints.values()) {
      if (!constraint.suspended) constraint.update(deltaTime);
    }
  }

  /** The frame of the current animation to draw now. */
  get animFrame(): number {
    if (!this.sprite || !this.currentAnim) return 0;
    return this.sprite.frameAt(this.currentAnim, this.animTime);
  }

  draw(deltaTime: number): void {
    if (this.dead || !this.visible) return;

    const pos = this.renderPosition;
    if ((!this.sprite || !this.sprite.width) && (this.constructor as typeof Entity).tool) {
      // A tool entity with no art has no look of its own: its tool box is
      // the engine's, where tools are shown (core/toolVolumes.ts).
      for (const constraint of this.constraints.values()) constraint.draw(deltaTime);
      return;
    }
    if (!this.sprite || !this.sprite.width) {
      // Draw a placeholder rectangle if sprite is missing
      this.game.renderer.drawRect({
        x: pos.x - this.size.x/2,
        y: pos.y - this.size.y/2,
        width: this.size.x,
        height: this.size.y,
        fillStyle: '#ff0000'
      });
      return;
    }

    if (this.spriteFit) {
      const size = this.spriteSize ?? this.size;
      this.sprite.draw(this.currentAnim, pos.x, pos.y, {
        rotation: this.renderAngle, width: size.x, height: size.y, frame: this.animFrame
      });
      for (const constraint of this.constraints.values()) constraint.draw(deltaTime);
      return;
    }

    // Tile the sprite across the body's exact footprint: a size that is not a
    // tile multiple squashes the tiles slightly rather than overdrawing past
    // the body, and tile offsets rotate *around the body centre* with the
    // body's angle, so a rotated entity draws as one coherent rotated block
    // in the same place the physics sees it.
    const tileSize = this.sprite.width;
    const cols = Math.max(1, Math.ceil(this.size.x / tileSize));
    const rows = Math.max(1, Math.ceil(this.size.y / tileSize));
    const tileW = this.size.x / cols;
    const tileH = this.size.y / rows;
    const angle = this.renderAngle;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const frame = this.animFrame;

    for (let i = 0; i < cols; i++) {
      for (let j = 0; j < rows; j++) {
        const localX = -this.size.x / 2 + (i + 0.5) * tileW;
        const localY = -this.size.y / 2 + (j + 0.5) * tileH;

        this.sprite.draw(this.currentAnim,
          pos.x + localX * cos - localY * sin,
          pos.y + localX * sin + localY * cos,
          { rotation: angle, width: tileW, height: tileH, frame });
      }
    }

    for (const constraint of this.constraints.values()) {
      constraint.draw(deltaTime);
    }
  }

  get position() {
    return this.body.position;
  }

  /**
   * Where to draw this entity, blended between physics steps so motion stays
   * smooth on displays faster than the solver's fixed rate. Use this in
   * `draw`, and `position` everywhere else. See PhysicsBody.renderPosition.
   */
  get renderPosition() {
    const position = this.renderAnchor;
    const offset = this.renderOffset;
    const frame = this.frameOffset;
    const lift = this.renderElevation;
    if (offset.x === 0 && offset.y === 0 && frame.x === 0 && frame.y === 0 && lift === 0) {
      return position;
    }
    return {
      x: position.x + offset.x + frame.x,
      y: position.y + offset.y + frame.y - lift
    };
  }

  /**
   * The body's interpolated position on the render plane: through the
   * scene's projection when there is one, otherwise the position itself.
   * No offsets and no elevation, so it is what a camera follows and what a
   * ground shadow is drawn at.
   */
  get renderAnchor() {
    const position = this.body.renderPosition;
    const projection = this.game.projection;
    return projection ? projection.toScreen(position.x, position.y) : position;
  }

  /**
   * `elevation` blended between the previous and current tick, so a jump
   * rises as smoothly as the body moves. See PhysicsBody.renderPosition.
   */
  get renderElevation() {
    if (this.renderElevationOverride !== null) return this.renderElevationOverride;
    const current = this.elevation;
    const previous = this._previousElevation;
    if (current === previous) return current;
    // A replica runs no ticks of its own, so `_previousElevation` — taken at
    // the top of `fixedUpdate` — is never written and stays at whatever the
    // constructor set. Blending from it would draw an entity with a standing
    // elevation (a hovering pickup) somewhere between the ground and its real
    // height, moving with the accumulator: a shake every frame. What the
    // server last said is simply where it is; anything finer comes from the
    // interpolator as an override.
    if (this.game.replica) return current;
    const alpha = this.game.physics?.interpolation ?? 1;
    if (alpha >= 1) return current;
    return previous + (current - previous) * alpha;
  }

  /** The angle to draw this entity at. See `renderPosition`. */
  get renderAngle(): number {
    // A 3D body has `renderRotation` instead; nothing draws through this
    // getter in 3D, so the 2D read stands (NaN on a 3D body, as before).
    return (this.body as { renderAngle: number }).renderAngle + this.renderAngleOffset;
  }

  /** Bounds at the drawn position, for edge-anchored annotations. */
  get renderBounds() {
    return this.body.renderBounds;
  }

  /**
   * The world y where anything drawn over this entity belongs: a health
   * bar, a quest marker, a name. The top of the drawn frame, less the
   * `headroom` its prefab declared — on a sheet whose figure stands in the
   * lower half of its cell, the frame's top is far above the head and
   * annotations anchored there float in the air.
   */
  get overhead(): number {
    return this.renderPosition.y - this.size.y / 2 + this.size.y * this.headroom;
  }

  /**
   * The world rectangle everything this entity draws falls inside, as
   * `{ x, y, width, height }` with its top-left at `x, y` — what the view
   * cull tests (core/scene.ts). The default is the drawn footprint at the
   * drawn position: the body's size, or the sprite's where a `spriteSize`
   * makes it larger, and the diagonal where the entity is turned, so a
   * rotated sprite's corners are inside it. The camera's `padding` (100
   * units by default) is added by `Camera.isVisible`, which is the room a
   * constraint's bar or readout above the body draws in.
   *
   * Null for an entity whose drawing is not bounded by its body — scenery
   * painting the view, a strip along a path — which is never culled. A
   * class that draws beyond its footprint says so by overriding this.
   */
  get drawBounds(): { x: number; y: number; width: number; height: number } | null {
    const { x, y } = this.renderPosition;
    let width = Math.max(this.size.x, this.spriteSize?.x ?? 0);
    let height = Math.max(this.size.y, this.spriteSize?.y ?? 0);
    if (this.renderAngle) width = height = Math.hypot(width, height);
    return { x: x - width / 2, y: y - height / 2, width, height };
  }

  /**
   * The footprint of drawing that reaches `reach` units from the drawn
   * position in every direction: a light, a glow, a scan cone. For a
   * `drawBounds` override whose drawing is wider than the body but still
   * bounded by it. `reach` is distance from the drawn position, in world units.
   */
  boundsAround(reach: number): { x: number; y: number; width: number; height: number } {
    const { x, y } = this.renderPosition;
    return { x: x - reach, y: y - reach, width: reach * 2, height: reach * 2 };
  }

  get velocity() {
    return this.body.velocity;
  }

  /**
   * Switch animations. The cycle restarts when the name changes and keeps
   * its place when it does not, so calling this every frame with the same
   * name is safe. `restart` restarts even when the name is unchanged.
   */
  setAnimation(name: string | null, { restart = false }: { restart?: boolean } = {}): void {
    if (!this.sprite) return;
    if (!name || !this.sprite.animations) {
      this.currentAnim = null;
      return;
    }
    if (this.sprite.animations.has(name)) {
      if (name !== this.currentAnim || restart) this.animTime = 0;
      this.currentAnim = name;
    }
  }

  /**
   * Switch to the facing variant of an animation: `${base}_${direction}`
   * with the direction one of the eight compass names (`'down_right'`, see
   * DIRECTIONS_8), falling back to the base name when the sheet has no such
   * variant. A sheet with four facings can define only `down`, `up`,
   * `left` and `right`; the diagonals fall back to the nearest cardinal.
   * `base` is the animation family (e.g. `'run'`), `angle` the facing in
   * radians on the ground plane, y down, mapped to the screen under a
   * projection; `options` go to `setAnimation` (`restart`).
   */
  setDirectionalAnimation(base: string, angle: number, options?: { restart?: boolean }): void {
    if (!this.sprite) return;
    // The sheet's facings are what the viewer sees, so a ground heading is
    // turned into its on-screen angle under a projection.
    const projection = this.game.projection;
    const facing = projection ? projection.screenAngle(angle) : angle;
    const sector = Angle.sector(facing, 8);
    const names = [DIRECTIONS[sector]];
    if (sector % 2 === 1) {
      // A diagonal: prefer the vertical cardinal, then the horizontal.
      names.push(DIRECTIONS[(sector + 1) % 8], DIRECTIONS[(sector + 7) % 8]);
    }
    for (const direction of names) {
      const name = `${base}_${direction}`;
      if (this.sprite.has(name)) { this.setAnimation(name, options); return; }
    }
    this.setAnimation(base, options);
  }

  isFalling(threshold = 30): boolean {
    return this.velocity.y > threshold;
  }

  isJumping(threshold = -30): boolean {
    return this.velocity.y < threshold;
  }

  isMovingHorizontally(threshold = 6): boolean {
    return Math.abs(this.velocity.x) > threshold;
  }

  isMovingLeft(threshold = 6): boolean {
    return this.velocity.x < -threshold;
  }

  isMovingRight(threshold = 6): boolean {
    return this.velocity.x > threshold;
  }

  isInAir(): boolean {
    return !this.isOnGround();
  }

  /**
   * Whether something solid is holding this entity up.
   *
   * A character body already knows — its controller computes grounding as
   * part of every move. For everything else it is decided by contact
   * normals, not by where the other body's centre happens to sit: the
   * normal points from this body towards what it is touching, so a surface
   * underneath gives a normal pointing away from `physics.up` and a wall
   * gives a sideways one. Which axis is up is the world's to say — -y in
   * 2D, +y in 3D — so this asks rather than assumes. `GROUND_NORMAL` is the
   * cutoff, and at 0.5 it accepts slopes up to 60° while still rejecting
   * walls.
   */
  isOnGround(): boolean {
    return this.groundBody !== null;
  }

  /**
   * The body currently holding this entity up, or null.
   *
   * Worth having rather than just a yes/no: standing on something that
   * moves means the ground is a moving frame of reference, and input that
   * ignores that fights the ride instead of adding to it.
   */
  get groundBody() {
    const GROUND_NORMAL = 0.5;
    if (this.body.bodyType === 'character') return this.body.groundBody;

    const physics = this.game.physics;
    const up: PhysicsPoint = physics.up;
    const surface = physics
      .surfacesWith(this.body, (other) => !other.isSensor)
      .find(({ normal }) => -(normal.x * up.x + normal.y * up.y + (normal.z ?? 0) * (up.z ?? 0)) > GROUND_NORMAL);
    return surface ? surface.body : null;
  }
} 