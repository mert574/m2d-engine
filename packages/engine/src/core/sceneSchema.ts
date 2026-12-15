/**
 * The scene format, written as schema descriptors.
 *
 * This is the single definition of what a scene file may contain. The
 * loader validates against it; a visual editor reads the same descriptors
 * to build its inspector, so the two cannot drift. Adding a field to the
 * format means adding it here — and to `docs/reference/scene-format.md`.
 *
 * Cross-references between parts of a scene (an object naming a prefab, a
 * prefab naming a spritesheet or a registered actor, a button naming a
 * scene) are `s.ref` fields. The `scope` names the namespace; `sceneLoader`
 * resolves it per document. That makes every reference in the format
 * discoverable — `refScopesOf(LEVEL_SCHEMA)` lists the pickers an editor
 * has to provide — instead of hiding inside an `if`.
 *
 * Rules that span several fields, or that depend on a sibling, stay as
 * `refine` hooks on the object they belong to: a prefab's `defaultAnimation`
 * has to exist in *its own* spritesheet, and a button must do exactly one
 * thing.
 *
 * See `schema.ts` for the descriptor vocabulary.
 */

import { s } from './schema.ts';
import { ANCHOR_ORIGINS } from './ui/uiElement.ts';
import type { Entity } from './entity.ts';
import type { AnchorName } from './ui/uiElement.ts';
import { PROJECTION_TYPES } from './projection.ts';
import { choiceValue } from './projectSchema.ts';
import type { ActorClass, ConstraintClass } from './builtins.ts';
import type { Choices, ChoiceValue } from './choices.ts';
import type { Constraint } from './constraint.ts';
import type { Infer, RefineContext, SchemaDescriptor, SchemaOptions, SelectContext } from './schema.ts';

/** What the scene loader hands the schema besides the document: its own namespaces and the game's registries. */
export interface SceneSchemaContext {
  spritesheets: Record<string, SpriteSheetConfig>;
  prefabs: Record<string, PrefabConfig>;
  constraintTypes: ReadonlyMap<string, ConstraintClass> | null;
  actors: ReadonlyMap<string, ActorClass> | null;
  choices: Choices | null;
}

/** Reports a problem at a path. Throws. */
export type Fail = RefineContext['fail'];

/** The loader's context; a tool walking the schema on its own may pass a part of it, or none. */
const sceneContext = (ctx: { context?: unknown }) => (ctx.context ?? {}) as Partial<SceneSchemaContext>;

/**
 * The scene format version this engine reads and writes. A scene declares
 * the version it was written for, and anything else is refused rather than
 * half-understood.
 */
export const SCENE_VERSION = 7;

/**
 * What an `id` may look like: letters, digits, `-`, `_` and `.`, starting
 * with a letter or a digit. Narrow on purpose — an id is used as a map key,
 * shown in an editor's outliner and meant to be readable in a diff, so
 * whitespace and punctuation would only ever be a mistake.
 */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * A stable identity, unique within the scene.
 *
 * Required, because identity you cannot rely on is not identity: an
 * editor's selection, its undo entries and any reference from one object to
 * another all need every object to have one, and the loader cannot invent
 * one that stays the same when objects are reordered or the file is saved
 * again.
 */
const identity = (label: string) => s.string({
  required: true,
  nonEmpty: true,
  pattern: ID_PATTERN,
  label,
  message: (value: unknown) => (typeof value === 'string' && value
    ? `'${value}' is not a valid id: letters, digits, '-', '_' and '.', starting with a letter or digit`
    : 'missing or non-string id')
});

/**
 * Reject a repeated id, naming the second one. Two objects with one id
 * means a reference to it is ambiguous and an editor cannot tell them
 * apart.
 */
function checkUniqueIds(entries: Array<{ id: string; path: string }>, fail: Fail): void {
  const seen = new Set<string>();
  for (const { id, path } of entries) {
    if (seen.has(id)) fail(path, `duplicate id '${id}'`);
    seen.add(id);
  }
}

/** Physics body types `createEntity` understands. */
export const BODY_TYPES = ['static', 'dynamic', 'kinematic', 'character'] as const;

/** Collider shapes `createEntity` understands, by the scene's dimension. */
export const BODY_SHAPES = {
  2: ['box', 'circle', 'capsule'],
  3: ['box', 'sphere', 'capsule', 'cylinder']
} as const;

/** Shapes a 3D prefab's `mesh` may draw: the colliders', plus a flat plane. */
export const MESH_SHAPES = [...BODY_SHAPES[3], 'plane'] as const;

/** Kinds of light a 3D prefab may carry. The sun is the scene's, not a prefab's. */
export const LIGHT_TYPES = ['point', 'spot'] as const;

/** Dimensions a level can be simulated in. See `world.dimensions`. */
export const DIMENSIONS = [2, 3] as const;

/** Button variants `setupUIScene` understands. */
export const BUTTON_VARIANTS = ['primary', 'secondary', 'ghost', 'danger'] as const;

/** Entity draw orders `Scene` understands. See Entity.depth. */
export const SORT_MODES = ['depth', 'insertion'] as const;

/** Default object size when a layer object gives none. */
export const DEFAULT_OBJECT_SIZE = 32;

const list = (values: readonly unknown[]) => values.join(', ');

// === Shared pieces ===

/** A world vector. `z` means something only in a 3D level; see checkDimension. */
const vector = (label: string) => s.object({
  x: s.number({ required: true }),
  y: s.number({ required: true }),
  z: s.number()
}, { label });

/**
 * What a placed object passes its actor's constructor as `options`.
 *
 * An actor declares what it understands in `static properties`, the way a
 * constraint declares `static params`: schema descriptors named after the
 * fields they set, defaults recorded as `initial`. When the actor is
 * registered and says, this is checked here, so a misspelled property
 * fails on load naming its path instead of silently doing nothing. An
 * actor that declares nothing keeps the old contract — a free-form bag
 * the engine never looks inside — so adding a schema is per actor and
 * nothing breaks without one.
 */
/**
 * A `properties` block checked against the actor it is for: the schema an
 * actor's `static properties` declares, or nothing to check against when
 * it declares none. `actorOf` finds the actor's name from where the block
 * sits — on a placed object, through its prefab; on a prefab, its own.
 */
const propertiesOf = (actorOf: (ctx: SelectContext) => string | undefined, description: string) => s.dynamic((_value, ctx) => {
  const ActorClass = sceneContext(ctx).actors?.get(actorOf(ctx)!) ?? null;
  return actorPropertyFields(ActorClass) ? actorPropertiesSchema(ActorClass) : null;
}, { label: 'Properties', description });

const actorProperties = propertiesOf(
  (ctx) => sceneContext(ctx).prefabs?.[(ctx.parent as Partial<ObjectConfig> | undefined)?.prefab!]?.actor,
  "Passed to the actor's constructor"
);

/**
 * A prefab's own `properties`: what every object of it starts with, which
 * a placed object's own override one by one. A prefab placed a hundred
 * times says which art and which numbers it is made of once.
 */
const prefabProperties = propertiesOf(
  (ctx) => (ctx.parent as Partial<PrefabConfig> | undefined)?.actor,
  "Defaults for every object of this prefab; a placed object's own win"
);

/**
 * A property an editor should draw with a particular widget but whose value
 * the engine accepts loosely — a size that may also be a `$token` theme
 * reference. Validated as "anything", hinted for the inspector.
 */
const styled = (editor: string, label?: string) => s.any({ editor, label });

// === Assets ===

const ANIMATION = s.object({
  frames: s.array(
    s.tuple([s.number(), s.number()], { message: 'must be a [tileX, tileY] pair' }),
    { required: true, minLength: 1, message: 'must be a non-empty array of [tileX, tileY] pairs' }
  ),
  fps: s.number({ min: 0 }),
  loop: s.boolean()
});

const SPRITESHEET = s.object({
  url: s.string({ required: true, editor: 'asset', label: 'Image' }),
  frameWidth: s.number({ required: true, positive: true, unit: 'px' }),
  frameHeight: s.number({ required: true, positive: true, unit: 'px' }),
  animations: s.record(ANIMATION)
});

/** A model a 3D level draws: a glTF 2.0 `.glb`, in metres, y up. */
/** An axis range, for a model's declared bounds. */
const vec3 = <const O extends SchemaOptions = {}>(options?: O) => s.object({
  x: s.number({ required: true }), y: s.number({ required: true }), z: s.number({ required: true })
}, options);

const MODEL = s.object({
  url: s.string({ required: true, nonEmpty: true, description: 'Relative to the game\'s basePath' }),
  quality: s.boolean({ label: 'Quality levels', description: 'Built at every level the project\'s quality block declares, each combination in a folder beside the file; the levels the player chose pick which loads, and the defaults load the file itself' }),
  bounds: s.object({ min: vec3({ required: true }), max: vec3({ required: true }) }, {
    label: 'Bounds',
    description: "The model's axis-aligned bounds in its own metres, written by the editor's navmesh bake: what a headless game (a server, the bake itself) uses for 'bounds' prop colliders, since it loads no models"
  })
});

/** An HDR environment a 3D level lights with: a Radiance `.hdr` panorama. */
const ENVIRONMENT = s.object({
  url: s.string({ required: true, nonEmpty: true, description: 'Relative to the game\'s basePath' }),
  intensity: s.number({ initial: 1, min: 0, description: 'Scales the panorama\'s radiance' })
});

/** A sound effect or a music track the scene brings: a file, and how loud it plays. */
const SOUND = s.object({
  url: s.string({ required: true, nonEmpty: true, description: 'Relative to the game\'s basePath' }),
  volume: s.number({ min: 0, max: 1, initial: 1 })
});

/** A single image the scene draws whole: a HUD icon, a backdrop still, a ground texture an actor names. */
const IMAGE = s.object({
  url: s.string({ required: true, nonEmpty: true, editor: 'asset', label: 'Image', description: 'Relative to the game\'s basePath' })
});

/**
 * A baked navmesh: the Detour binary the editor's bake wrote for one of
 * the project's nav agents (the record key), and the stamp of what it was
 * baked from. At load the stamp is recomputed from the built level, and a
 * mesh that no longer matches is reported. See core/nav/nav.ts.
 */
const NAVMESH = s.object({
  url: s.string({ required: true, nonEmpty: true, description: 'The baked .navmesh file, relative to the game\'s basePath' }),
  stamp: s.string({ required: true, nonEmpty: true, description: 'A hash of the bake\'s inputs, written by the bake; a mismatch at load means the bake is stale' })
});

const ASSETS = s.object({
  spritesheets: s.record(SPRITESHEET),
  navmeshes: s.record(NAVMESH, { description: 'Baked navmeshes by nav agent name (m2d.project.json navAgents); the editor\'s bake writes these' }),
  images: s.record(IMAGE, { description: 'Whole images by key: icons, stills, textures an actor property names' }),
  models: s.record(MODEL),
  environments: s.record(ENVIRONMENT),
  sounds: s.record(SOUND, { description: 'Effects, loaded into the sound manager by key when the scene loads' }),
  music: s.record(SOUND, { description: 'Tracks, loaded by key; world.music plays one' })
});

// === World ===

const PROJECTION = s.union([
  s.enumOf(PROJECTION_TYPES, { match: (value: unknown): boolean => typeof value === 'string' }),
  s.object({
    type: s.enumOf(PROJECTION_TYPES, { required: true }),
    ratio: s.number({ positive: true })
  }, { match: (value: unknown): boolean => typeof value === 'object' && value !== null })
], { message: (value: unknown) => `expected one of ${list(PROJECTION_TYPES)}, got ${JSON.stringify(value)}` });

/** A CSS colour, as everywhere in a scene file. */
const colour = (options: SchemaOptions = {}) => s.string({ editor: 'color', ...options });

/**
 * How the level is seen: the camera's configuration, applied when the
 * scene shows (the editor's own camera stands aside while editing). The 2D
 * fields are the `Camera`'s, the 3D ones the `Camera3D`'s; a scene sets the
 * ones its dimension has. `follow` is the id of a placed object.
 */
const CAMERA = s.object({
  mode: s.enumOf(['follow', 'scroll', 'rooms', 'orbit', 'free'], { description: '2D: follow, scroll or rooms; 3D: orbit or free' }),
  follow: s.string({ description: 'The id of the placed object the camera follows (the player, by default)' }),
  zoom: s.number({ positive: true, description: '2D' }),
  lerp: s.number({ min: 0, max: 1, description: 'Fraction of the way to the target per frame at 60 Hz' }),
  followAxes: s.object({ x: s.boolean(), y: s.boolean() }, { label: 'Follow axes', description: '2D: which axes follow the target' }),
  scrollVelocity: s.object({ x: s.number({ unit: 'px/s' }), y: s.number({ unit: 'px/s' }) },
    { label: 'Scroll velocity', description: '2D scroll mode: how fast the view travels on its own, held inside bounds' }),
  roomSize: s.object({ width: s.number({ positive: true, unit: 'px' }), height: s.number({ positive: true, unit: 'px' }) },
    { label: 'Room size', description: '2D rooms mode: the room the view snaps to; the view\'s own size by default' }),
  bounds: s.union([
    s.enumOf(['world'], { match: (value: unknown): boolean => typeof value === 'string' }),
    s.object({ left: s.number({ required: true }), top: s.number({ required: true }), right: s.number({ required: true }), bottom: s.number({ required: true }) },
      { match: (value: unknown): boolean => typeof value === 'object' && value !== null })
  ], { description: '2D: "world" for the world\'s size, or a rectangle in px', message: 'must be "world" or { left, top, right, bottom }' }),
  followRotation: s.boolean({ label: 'Follow rotation', description: '2D: turn with the target' }),
  rotationLerp: s.number({ min: 0, max: 1, label: 'Rotation lerp' }),
  rotationMaxRate: s.number({ positive: true, unit: 'rad/s', label: 'Rotation max rate' }),
  distance: s.number({ positive: true, unit: 'm', description: '3D orbit' }),
  yaw: s.number({ unit: 'rad', description: '3D orbit' }),
  pitch: s.number({ unit: 'rad', description: '3D orbit' }),
  minDistance: s.number({ positive: true, unit: 'm', label: 'Min distance' }),
  maxDistance: s.number({ positive: true, unit: 'm', label: 'Max distance' }),
  minPitch: s.number({ unit: 'rad', label: 'Min pitch' }),
  maxPitch: s.number({ unit: 'rad', label: 'Max pitch' }),
  fov: s.number({ positive: true, unit: 'rad', label: 'Field of view', description: '3D: vertical' }),
  targetOffset: s.object({ x: s.number(), y: s.number(), z: s.number() }, { label: 'Target offset', description: '3D: added to the followed object\'s position' }),
  wheelZoom: s.object({
    speed: s.number({ positive: true, initial: 0.0015, description: 'Zoom per wheel unit, as an exponent' }),
    min: s.number({ positive: true, description: '2D: the furthest out the wheel zooms' }),
    max: s.number({ positive: true, description: '2D: the closest in the wheel zooms' })
  }, { label: 'Wheel zoom', description: 'The mouse wheel zooms: in 2D between min and max, in 3D between the min and max distance' }),
  orbitDrag: s.object({
    yaw: s.number({ initial: 0.005, unit: 'rad/px' }),
    pitch: s.number({ initial: 0.004, unit: 'rad/px' })
  }, { label: 'Orbit drag', description: '3D orbit: dragging turns the camera around its target' }),
  speedZoom: s.object({
    out: s.number({ min: 0, max: 1, initial: 0.2, description: 'How far the view pulls out at full speed, as a fraction of the zoom' }),
    at: s.number({ positive: true, initial: 600, unit: 'px/s', description: 'The speed at which the pull is full' }),
    ease: s.number({ min: 0, max: 1, initial: 0.05, description: 'Fraction of the way to the wanted zoom per frame at 60 Hz' })
  }, { label: 'Speed zoom', description: '2D: the view pulls out as the followed object speeds up' })
}, { label: 'Camera' });

/**
 * The light the level stands in. 2D: an ambient colour switches lighting
 * on, and the actors' `drawLight` calls add to it. 3D: the sun, the sky
 * and ground ambient, the fog, the exposure and the shadow distance, as
 * `frame3D` takes them; a scene's `onRender` may still change any of them
 * afterwards, which is how a day and night cycle moves these.
 */
const LIGHTING = s.object({
  ambient: colour({ description: '2D: the ambient light; set, the world is lit (actors add lights). Unset, full brightness' }),
  sun: s.object({
    direction: s.object({ x: s.number(), y: s.number(), z: s.number() }, { description: 'Where the light goes; down is negative y' }),
    color: colour({ label: 'Colour' }),
    intensity: s.number({ min: 0 })
  }, { description: '3D' }),
  sky: colour({ description: '3D: ambient from above' }),
  ground: colour({ description: '3D: ambient from below' }),
  ambientIntensity: s.number({ min: 0, label: 'Ambient intensity', description: '3D: scales sky and ground' }),
  fog: s.object({ color: colour({ label: 'Colour' }), density: s.number({ min: 0 }) }, { description: '3D' }),
  exposure: s.number({ positive: true, description: '3D' }),
  wind: s.object({
    direction: s.object({ x: s.number(), z: s.number() }, { description: 'Where it blows, along the ground' }),
    strength: s.number({ min: 0, description: '0 still; 1 a stiff breeze, a ten-metre crown swaying half a metre' }),
    gust: s.number({ min: 0, max: 1, description: 'How much of it comes in waves rolling downwind' })
  }, { description: '3D: what sways the foliage (models whose cut-outs the compiler marked)' }),
  shadowDistance: s.number({ positive: true, unit: 'm', label: 'Shadow distance', description: '3D: how far the sun casts shadows' })
}, { label: 'Lighting' });

/**
 * The full-screen pass over the level. Each block is what the renderer
 * takes: in 2D `setPostEffects` (bloom { threshold, strength, blur },
 * vignette { strength, start }, grade { shadows, highlights, amount,
 * saturation, contrast }, chromatic, distortion, grain, scanlines, blur,
 * glitch, flash — all `{ strength }` unless said), in 3D `frame.post` and
 * `frame.bloom`. Blocks a renderer does not know are ignored.
 */
const POST = s.object({
  bloom: s.any({ description: '2D { threshold, strength, blur }; 3D { threshold, intensity, scatter }' }),
  vignette: s.any({ description: '2D { strength, start }; 3D a number' }),
  grade: s.any({ description: '2D { shadows, highlights, amount, saturation, contrast }; 3D { saturation, contrast, temperature }' }),
  chromatic: s.any({ description: '{ strength }' }),
  distortion: s.any({ description: '{ strength }' }),
  grain: s.any({ description: '2D { strength }; 3D a number' }),
  scanlines: s.any({ description: '2D { strength, density }' }),
  blur: s.any({ description: '2D { strength }' }),
  glitch: s.any({ description: '2D { strength }: a torn, shifted signal' }),
  flash: s.any({ description: '2D { strength, color }: the screen washed with a colour' }),
  dof: s.any({ label: 'Depth of field', description: '3D { focalLength, fStop, maxBlur }; the focus follows the camera\'s target' }),
  autoExposure: s.any({ label: 'Auto exposure', description: '3D { enabled, key, min, max, speed }' })
}, { label: 'Post effects' });

/** The events a rule may watch for. */
export const RULE_EVENTS = ['start', 'collected', 'enter', 'death', 'count', 'action', 'emit', 'notify'] as const;

/** The actions a rule may take. */
export const RULE_ACTIONS = ['notice', 'objective', 'say', 'sound', 'unseal', 'remove', 'set', 'count', 'switch', 'gameOver', 'cycle', 'camera'] as const;

/**
 * What a `notify` rule may do: it runs where the player's screen is (on a
 * client too), so it changes what is shown and heard, never the world.
 */
export const PRESENTATION_ACTIONS = ['notice', 'objective', 'say', 'sound', 'switch', 'camera'] as const;

/** What a rule watches for; see core/rules.ts. */
const RULE_WHEN = s.tagged('event', {
  start: s.object({ event: s.string({ required: true }) }),
  collected: s.object({ event: s.string({ required: true }), prefab: s.ref('prefab', { required: true, description: 'Fires when no object of this prefab is left' }) }),
  enter: s.object({ event: s.string({ required: true }), object: s.string({ required: true, description: 'The object the player touches; "player" is not allowed here' }) }),
  death: s.object({
    event: s.string({ required: true }),
    object: s.string({ initial: 'player', description: 'The object that died, or "player"' }),
    objects: s.array(s.string(), { description: 'Fires once every one of these objects is gone: a wave cleared. Wins over object' })
  }),
  count: s.object({
    event: s.string({ required: true }),
    counter: s.string({ required: true, description: 'A key in world.counters' }),
    atLeast: s.number({ description: 'Holds once the counter reaches this' }),
    atMost: s.number({ description: 'Holds once the counter falls to this' })
  }),
  action: s.object({ event: s.string({ required: true }), action: s.string({ required: true, description: 'A named input action of the project (input.actions), pressed this tick' }) }),
  emit: s.object({ event: s.string({ required: true }), name: s.string({ required: true, description: 'A world event game code raises with game.events.emit' }) }),
  notify: s.object({ event: s.string({ required: true }), name: s.string({ required: true, description: 'An event the simulation tells the local player with player.notify; heard on a client too' }) })
}, { label: 'When', message: (value: unknown) => `unknown event ${JSON.stringify(value)} (known: ${list(RULE_EVENTS)})` });

/** What a rule does; see core/rules.ts. */
const RULE_ACTION = s.tagged('do', {
  notice: s.object({ do: s.string({ required: true }), text: s.string({ required: true }), seconds: s.number({ positive: true }), element: s.string({ description: 'A notice element\'s id; the first one by default' }) }),
  objective: s.object({ do: s.string({ required: true }), text: s.string({ required: true }), element: s.string({ initial: 'objective', description: 'A text element\'s id' }) }),
  say: s.object({
    do: s.string({ required: true }),
    speaker: s.string({ description: 'The name shown over the lines' }),
    lines: s.array(s.string(), { required: true, minLength: 1 }),
    element: s.string({ description: 'A dialogue element\'s id; the first one by default' })
  }, { description: 'Open the HUD\'s dialogue on these lines; the interact action or a click advances it' }),
  sound: s.object({ do: s.string({ required: true }), key: s.string({ required: true }) }),
  unseal: s.object({ do: s.string({ required: true }), object: s.string({ required: true, description: 'Sets its active true and its sealed false' }) }),
  remove: s.object({ do: s.string({ required: true }), object: s.string({ required: true }) }),
  set: s.object({ do: s.string({ required: true }), object: s.string({ required: true }), property: s.string({ required: true }), value: s.any() }),
  count: s.object({
    do: s.string({ required: true }),
    counter: s.string({ required: true, description: 'A key in world.counters' }),
    add: s.number({ description: 'Added to the counter' }),
    set: s.number({ description: 'The counter\'s new value; wins over add' })
  }),
  switch: s.object({ do: s.string({ required: true }), scene: s.string({ required: true, nonEmpty: true, description: 'A scene by name: one of the project\'s, or one the game\'s page builds in code (a menu)' }), after: s.number({ min: 0, unit: 's' }) }),
  gameOver: s.object({ do: s.string({ required: true }), after: s.number({ min: 0, unit: 's' }) }),
  cycle: s.object({
    do: s.string({ required: true }),
    target: s.number({ min: 0, description: 'The lighting state to ease to' }),
    phase: s.number({ min: 0, description: 'Jump to this state' }),
    ease: s.number({ positive: true }),
    toggle: s.boolean({ description: 'Ease to target, or back to 0 when target is where it is already going: a key that turns the day and turns it back' })
  }),
  camera: s.object({
    do: s.string({ required: true }),
    left: s.number({ unit: 'px' }), top: s.number({ unit: 'px' }), right: s.number({ unit: 'px' }), bottom: s.number({ unit: 'px' })
  }, { description: 'Move these edges of the camera\'s bounds, keeping the rest: a locked section opening' })
}, { label: 'Action', message: (value: unknown) => `unknown action ${JSON.stringify(value)} (known: ${list(RULE_ACTIONS)})` });

const RULE = s.object({
  id: s.string({ pattern: ID_PATTERN, description: 'A name other rules sequence against with after and before' }),
  when: RULE_WHEN,
  then: s.array(RULE_ACTION, { required: true }),
  once: s.boolean({ default: true, description: 'Fire once, or every tick the event holds' }),
  after: s.array(s.string(), { description: 'Rule ids that must have fired before this one can' }),
  before: s.array(s.string(), { description: 'Rule ids whose firing ends this one' })
}, { refine(rule: { when?: unknown }, { path, fail }: RefineContext) { if (!rule.when) fail(`${path}.when`, 'a rule needs an event to watch for'); } });

/**
 * A day and night cycle (or any turn of the light): named looks the level
 * blends between. `period` seconds turns through them all and round
 * again; without one the phase eases toward `target`, which game code or
 * a rule sets (`scene.cycle.target = 1`). `phase` is where it starts.
 */
const CYCLE = s.object({
  states: s.array(s.object({
    name: s.string(),
    lighting: LIGHTING,
    post: POST
  }), { required: true, minLength: 2, message: 'must be a list of at least two states' }),
  period: s.number({ min: 0, unit: 's', description: 'Seconds per full turn; 0 means the phase is moved by hand' }),
  phase: s.number({ min: 0, description: 'The starting state (fractions blend)' }),
  ease: s.number({ positive: true, initial: 1.5, description: 'How fast the phase approaches its target, per second' })
}, { label: 'Cycle' });

/**
 * What a meter or a post binding reads: a constraint's fields on an object
 * (the player's health by default), as `current / max` or as a ratio
 * already between 0 and 1. See binding.ts.
 */
const BINDING = s.object({
  object: s.string({ initial: 'player', description: 'An object id, or "player"' }),
  constraint: s.string({ initial: 'health', description: 'The constraint slot read from (health by default); an empty string reads the entity\'s own fields' }),
  current: s.string({ initial: 'currentHealth' }),
  max: s.string({ initial: 'maxHealth' }),
  ratio: s.string({ description: 'A field already between 0 and 1 (a cooldown\'s charge); read instead of current and max' })
}, { label: 'Binding' });

/**
 * A number the level keeps: a score the rules add to, or a tally of a
 * prefab's objects the engine keeps itself. HUD texts show one as
 * `{name}`; a `count` rule fires on one.
 */
const COUNTER = s.object({
  initial: s.number({ initial: 0, description: 'A plain counter\'s starting value' }),
  min: s.number({ description: 'A plain counter is never set below this' }),
  max: s.number({ description: 'Nor above this: the ends of a dial a rule turns' }),
  prefab: s.ref('prefab', { description: 'Tally this prefab\'s objects instead' }),
  count: s.enumOf(['placed', 'remaining', 'taken'], { description: 'With a prefab: how many the scene placed, how many are left, or how many are gone. taken by default' })
}, { label: 'Counter' });

/**
 * One post effect field moved by a value in play: the damage tear as
 * health falls. `empty` at a reading of 0, `full` at 1, linear between.
 */
const POST_BINDING = s.object({
  effect: s.string({ required: true, description: 'A block of world.post: glitch, chromatic, vignette, grain…' }),
  field: s.string({ initial: 'strength' }),
  bind: BINDING,
  empty: s.number({ initial: 0, description: 'The field\'s value when the reading is 0' }),
  full: s.number({ initial: 0, description: 'The field\'s value when the reading is 1' })
}, { label: 'Post binding' });

const WORLD = s.object({
  dimensions: s.enumOf(DIMENSIONS, {
    label: 'Dimensions',
    description: 'How many axes the simulation has. 2 unless stated'
  }),
  width: s.number({ unit: 'px' }),
  height: s.number({ unit: 'px' }),
  gravity: vector('Gravity'),
  sort: s.enumOf(SORT_MODES, { label: 'Draw order' }),
  projection: PROJECTION,
  environment: s.ref('environment', {
    label: 'Environment',
    description: 'Three-dimensional levels only: a key in assets.environments, the HDR panorama ' +
      'that lights the level and is its sky. Game code may still set the frame\'s own'
  }),
  player: s.string({ description: 'The id of the placed object that is the player: game.player, and what the camera follows unless told otherwise' }),
  camera: CAMERA,
  lighting: LIGHTING,
  post: POST,
  music: s.object({
    track: s.string({ required: true, description: 'A key in assets.music (or one the game loaded)' }),
    volume: s.number({ min: 0, max: 1 })
  }, { label: 'Music', description: 'Played when the scene shows, stopped when it leaves' }),
  cycle: CYCLE,
  clearColor: colour({ label: 'Clear colour', description: 'What the view shows where nothing is drawn' }),
  counters: s.record(COUNTER, { label: 'Counters', description: 'Numbers the rules and the HUD read by name' }),
  postBind: s.array(POST_BINDING, { label: 'Post bindings', description: 'Post effect fields that follow a value in play' }),
  rules: s.array(RULE, { label: 'Rules', description: 'What happens when: see the guide' })
});


// === Constraints ===

/**
 * The schema for one constraint's `params`: its class's `static params`,
 * as an object descriptor.
 *
 * Defaults are deliberately not applied. A constraint's defaults belong to
 * its constructor, and a scene object that overrides one param must not
 * thereby reset the rest — which is what filling in defaults here would
 * do. `static params` records a default as `initial`, which validation
 * ignores and an inspector shows.
 */
export function constraintParamsSchema(ConstraintClass?: { params?: typeof Constraint.params } | null) {
  return s.object(ConstraintClass?.params ?? {});
}

/**
 * Every `static properties` descriptor along an actor's class chain, base
 * first, a subclass's own entry winning — so a subclass adds to what its
 * bases said rather than restating it, the way `static replicated` works.
 * Null when nothing in the chain declares any, which is what tells the
 * loader to leave the bag unchecked.
 */
export function actorPropertyFields(ActorClass: unknown): Record<string, SchemaDescriptor> | null {
  if (typeof ActorClass !== 'function') return null;
  const chain: Array<Record<string, SchemaDescriptor>> = [];
  for (let c: object = ActorClass; c && c !== Function.prototype; c = Object.getPrototypeOf(c)) {
    const own = Object.prototype.hasOwnProperty.call(c, 'properties') && (c as ActorClass).properties;
    if (own) chain.unshift(own);
  }
  return chain.length ? Object.assign({}, ...chain) : null;
}

/** What the engine writes on an entity once its constructor has run. */
const ENGINE_FIELDS: ReadonlySet<string> = new Set(['sceneId', 'prefab', 'playerId', 'mesh', 'light', 'spawnInfo'] satisfies (keyof Entity)[]);

/**
 * Refuse an actor whose property is named after a field the engine writes:
 * the entity would lose what the scene set, silently.
 */
export function checkActorProperties(type: string, ActorClass: unknown): void {
  for (const name of Object.keys(actorPropertyFields(ActorClass) ?? {})) {
    if (ENGINE_FIELDS.has(name)) {
      throw new Error(`Actor '${type}' declares a property '${name}', which the engine sets on every entity. Give it another name.`);
    }
  }
}

/**
 * The schema for an actor's `properties`, from its `static properties` —
 * the actor-side twin of `constraintParamsSchema`, and what an inspector
 * walks to draw an entity's own fields.
 *
 * Defaults are recorded as `initial` for the same reason constraints do
 * it: a scene that sets one property must not thereby reset the rest.
 */
export function actorPropertiesSchema(ActorClass: unknown) {
  return s.object(actorPropertyFields(ActorClass) ?? {});
}

/**
 * A constraint attached by a prefab or by a placed object.
 *
 * `type` names a class registered with `game.registerConstraint`. It may
 * be omitted when the entry only retunes a constraint that is already
 * there — one the actor added in its constructor, or one the prefab
 * declared — which is how a single placed guard patrols faster than the
 * rest without a new prefab.
 */
function constraintEntry(inheritedType: string | null | undefined) {
  return s.object({
    type: s.ref('constraint', { label: 'Constraint' }),
    params: s.dynamic((_value, ctx) => {
      const type = (ctx.parent as ConstraintConfig | undefined)?.type ?? inheritedType;
      const ConstraintClass = type ? sceneContext(ctx).constraintTypes?.get(type) : null;
      // Nothing names a class here: the entry retunes a constraint its
      // actor attached in code, or there is no registry to ask because the
      // loader has no game. Either way the params are checked when they
      // are applied, where the entity makes the class known.
      //
      // A class whose `static params` is null opts out of the check — the
      // base's `{}` means "nothing settable", null means "anything": an
      // editor's placeholder for a constraint whose real class it cannot
      // load says null, so a project's scene still materializes.
      return ConstraintClass?.params ? constraintParamsSchema(ConstraintClass) : null;
    }, { label: 'Parameters' })
  });
}

const CONSTRAINTS = s.record(constraintEntry(null), {
  label: 'Constraints',
  description: 'By slot name, as passed to entity.getConstraint'
});

/**
 * The constraints block on a placed object.
 *
 * An entry here usually names no `type`, because it retunes one already
 * attached. When the prefab is the thing that attached it, the type is
 * knowable from this document, so the override's params are checked here
 * rather than left to load time — which is most of them.
 */
const OBJECT_CONSTRAINTS = s.dynamic((_value, ctx): SchemaDescriptor => {
  const declared = sceneContext(ctx).prefabs?.[(ctx.parent as Partial<ObjectConfig> | undefined)?.prefab!]?.constraints;
  return s.record(s.dynamic((_entry, entryCtx) => constraintEntry(declared?.[entryCtx.key!]?.type)));
}, { label: 'Constraints' });

// === Prefabs ===

const FOOTPRINT = s.object({
  width: s.number({ positive: true, unit: 'px' }),
  height: s.number({ required: true, positive: true, unit: 'px' }),
  headroom: s.number({ min: 0, max: 0.9, description: 'How much of the frame above the figure is empty, as a fraction of its height: where a health bar or a quest marker sits (entity.overhead)' })
}, { message: 'must be an object with a height and an optional width' });

const PHYSICS = s.object({
  bodyType: s.enumOf(BODY_TYPES, { label: 'Body type' }),
  // Which shapes exist depends on how many dimensions the scene runs in,
  // so the check belongs where that is known: the level's refine, below.
  shape: s.string({ label: 'Collider' }),
  angle: s.number({ unit: 'rad' }),
  lockRotation: s.boolean(),
  isSensor: s.boolean(),
  layer: s.ref('layer', { label: 'Layer', description: "One of the project's collision layers (m2d.project.json), or 'none' to collide with nothing; the first declared when unset" }),
  collidesWith: s.array(s.ref('layer'), { label: 'Collides with', description: 'Layers this body collides with; every layer when unset, nothing when empty' }),
  friction: s.number({ min: 0 }),
  frictionAir: s.number({ min: 0 }),
  restitution: s.number({ min: 0 }),
  density: s.number({ positive: true }),
  mass: s.number({ positive: true, description: 'The body\'s absolute mass (kg in 3D), instead of the density-derived one' }),
  footprint: FOOTPRINT
});

/**
 * How a 3D prefab is drawn. Without one, an entity draws its collider's
 * shape in grey; with one, a shape and a material. Colours are CSS, as
 * everywhere else in a scene file, and converted to linear light on load.
 */
const MESH = s.object({
  model: s.ref('model', { label: 'Model', description: 'A key in assets.models; drawn instead of a shape' }),
  scale: s.number({ positive: true, description: 'Multiplies the model\'s own size' }),
  offset: s.object({ x: s.number(), y: s.number(), z: s.number() }, { description: 'Moves the model against the body, in metres' }),
  shape: s.enumOf(MESH_SHAPES, { label: 'Shape', description: 'The collider shape unless stated' }),
  color: s.string({ label: 'Colour', description: 'CSS colour; sRGB' }),
  metallic: s.number({ min: 0, max: 1 }),
  roughness: s.number({ min: 0, max: 1 }),
  emissive: s.number({ min: 0, description: 'Self-illumination, as a multiple of the colour (or of emissiveColor when set)' }),
  emissiveColor: colour({ label: 'Emissive colour', description: 'The glow\'s own colour, apart from the surface\'s: a neon tube' }),
  opacity: s.number({ min: 0, max: 1, description: 'Below 1 the shape is blended over what is behind it and casts no shadow: glass, water' }),
  clearcoat: s.number({ min: 0, max: 1, description: 'A glossy lacquer over the surface: car paint, varnish' }),
  clearcoatRoughness: s.number({ min: 0, max: 1, label: 'Clearcoat roughness' }),
  specular: s.number({ min: 0, max: 2, description: 'Scales the dielectric reflectance (1 is glTF\'s 4%); 0 for a dead-matte surface, 2 for gemstone' }),
  checker: s.number({ min: 0, unit: 'm', description: 'A two-tone checker of this cell size; 0 for none' }),
  castShadow: s.boolean({ default: true, description: 'Off for a glowing shell around a light, which would otherwise shadow its own lamp' }),
  texture: s.object({
    url: s.string({ required: true, nonEmpty: true, description: 'An image, relative to the game\'s basePath; a .ktx2 file stays block-compressed on the GPU' }),
    size: s.number({ positive: true, initial: 1, unit: 'm', description: 'Metres per tile, mapped planar: from the world on a static body, so a floor and a wall tile alike; in the body\'s own frame on one that moves, so the texture moves with it' }),
    normal: s.string({ nonEmpty: true, description: 'A tangent-space normal map (OpenGL convention, +Y up), tiled as the colour is' }),
    arm: s.string({ nonEmpty: true, description: 'Occlusion, roughness and metal in red, green and blue; the mesh\'s roughness and metallic scale it' })
  }, { description: 'A tiling texture over the shape, dev-grid style' }),
  animation: s.object({
    clip: s.string({ required: true, description: 'A clip in the model' }),
    loop: s.boolean(),
    speed: s.number({ positive: true })
  }, { description: 'The clip a skinned model plays when it appears; game code may change it through entity.animator' }),
  visible: s.boolean()
}, { label: 'Mesh' });

/**
 * A light carried by a 3D prefab: a point light at the body, or a spot
 * light pointing along `direction`. Intensity is radiance at one metre
 * before the inverse-square falloff, so a 10 is a bright room lamp.
 */
const LIGHT = s.object({
  type: s.enumOf(LIGHT_TYPES, { label: 'Type' }),
  color: s.string({ label: 'Colour', description: 'CSS colour; sRGB' }),
  intensity: s.number({ min: 0 }),
  range: s.number({ positive: true, unit: 'm' }),
  offset: s.object({ x: s.number(), y: s.number(), z: s.number() }, { description: 'From the body\'s centre, in metres' }),
  direction: s.object({ x: s.number(), y: s.number(), z: s.number() }, { description: 'Where a spot points' }),
  innerCone: s.number({ min: 0, unit: 'rad' }),
  outerCone: s.number({ min: 0, unit: 'rad' }),
  shadow: s.boolean({ description: 'Whether the light casts a shadow — a map for a spot, a cube for a point; the nearest few do, by the quality setting' })
}, { label: 'Light' });

const PREFAB = s.object({
  actor: s.ref('actor', { required: true }),
  spritesheet: s.ref('spritesheet'),
  defaultAnimation: s.string(),
  physics: PHYSICS,
  mesh: MESH,
  light: LIGHT,
  constraints: CONSTRAINTS,
  properties: prefabProperties
}, {
  // An animation belongs to *this* prefab's sheet, so it cannot be a plain
  // `ref` — the namespace depends on a sibling field.
  refine(prefab: { spritesheet?: string; defaultAnimation?: string }, { path, fail, context }: RefineContext) {
    if (prefab.defaultAnimation === undefined) return;
    const animations = sceneContext({ context }).spritesheets?.[prefab.spritesheet!]?.animations;
    // A sheet with no `animations` block gets a single 'default' frame at
    // load time, so there is nothing to check against.
    if (!animations) return;
    if (!(prefab.defaultAnimation in animations)) {
      fail(`${path}.defaultAnimation`,
        `spritesheet '${prefab.spritesheet}' has no animation ` +
        `'${prefab.defaultAnimation}' (has: ${list(Object.keys(animations))})`);
    }
  }
});

/**
 * What a placed object may change about its prefab.
 *
 * Placement (`x`, `width`, `angle`) is the object's own and sits at the
 * top level; this is for the prefab's *definition* — a heavier crate, a
 * recoloured guard — so one object can differ without a prefab of its own.
 * `actor` is deliberately absent: a different actor is a different prefab,
 * not an override of one.
 */
const OVERRIDES = s.object({
  spritesheet: s.ref('spritesheet'),
  defaultAnimation: s.string(),
  physics: PHYSICS,
  mesh: MESH,
  light: LIGHT
}, { label: 'Overrides' });

// === Layers and objects ===

const OBJECT = s.object({
  id: identity('Id'),
  prefab: s.ref('prefab', { required: true }),
  x: s.number({ required: true, unit: 'px' }),
  y: s.number({ required: true, unit: 'px' }),
  z: s.number({ unit: 'px', description: 'Three-dimensional levels only' }),
  width: s.number({ positive: true, unit: 'px', default: DEFAULT_OBJECT_SIZE }),
  height: s.number({ positive: true, unit: 'px', default: DEFAULT_OBJECT_SIZE }),
  depth: s.number({ positive: true, unit: 'px', description: 'Three-dimensional levels only' }),
  angle: s.number({ unit: 'rad', message: (value: unknown) => `must be a number (radians), got ${JSON.stringify(value)}` }),
  rotation: s.tuple([s.number(), s.number(), s.number(), s.number()], {
    label: 'Rotation',
    editor: 'rotation',
    description: 'Three-dimensional levels only: the orientation as a unit quaternion [x, y, z, w] ' +
      '(the form the 3D physics reads; an editor shows it as yaw, pitch and roll)',
    message: 'must be a quaternion: an [x, y, z, w] tuple of numbers'
  }),
  zIndex: s.number({ label: 'Draw order' }),
  constraints: OBJECT_CONSTRAINTS,
  overrides: OVERRIDES,
  properties: actorProperties
});

/**
 * A prefab placed many times as scenery, in a 3D level. A prop is
 * presentation only: no entity, no body, no light — the prefab's `mesh`
 * draws it, resident on the GPU, and its `physics` and `light` are not
 * read. Each instance is `[x, y, z, yaw, scale]`: position in metres, a
 * turn about the up axis in radians, and a multiplier on the size.
 */
const PROP_INSTANCE = s.tuple(
  [
    s.number({ label: 'X', unit: 'm' }),
    s.number({ label: 'Y', unit: 'm' }),
    s.number({ label: 'Z', unit: 'm' }),
    s.number({ label: 'Turn', unit: 'rad' }),
    s.number({ label: 'Scale', positive: true })
  ],
  { message: 'must be an [x, y, z, yaw, scale] tuple of numbers' }
);

/**
 * What a prop's instances collide as, if anything: nothing by default (a
 * tuft of grass), the model's bounding box, or a shape standing on the
 * instance's origin — a tree wants a trunk-sized cylinder, not its canopy.
 */
const PROP_COLLIDER = s.union([
  s.enumOf(['none', 'bounds'], { match: (value: unknown): boolean => typeof value === 'string' }),
  s.object({
    shape: s.enumOf(['box', 'cylinder', 'sphere'], { required: true }),
    width: s.number({ positive: true, unit: 'm', required: true }),
    height: s.number({ positive: true, unit: 'm', required: true }),
    depth: s.number({ positive: true, unit: 'm' })
  }, { match: (value: unknown): boolean => typeof value === 'object' && value !== null })
], { message: 'must be "none", "bounds" or { "shape", "width", "height", "depth" }' });

const PROP = s.object({
  id: identity('Id'),
  prefab: s.ref('prefab', { required: true }),
  width: s.number({ positive: true, unit: 'm', default: DEFAULT_OBJECT_SIZE }),
  height: s.number({ positive: true, unit: 'm', default: DEFAULT_OBJECT_SIZE }),
  depth: s.number({ positive: true, unit: 'm' }),
  castShadow: s.boolean({ default: true }),
  collider: PROP_COLLIDER,
  instances: s.array(PROP_INSTANCE, { required: true, message: 'must be an array of [x, y, z, yaw, scale] tuples' })
});

/**
 * Another level scene placed whole inside this one (composition, the
 * Godot model). The instance's id prefixes every object and prop it
 * brings — `room-1/crate` — so a composed thing can never collide with an
 * authored one (an id cannot hold a slash). `overrides` writes fields over
 * the inner objects by their own ids before the instance's placement is
 * applied, so an override's `x` is still relative to the room. The inner
 * scene's tile layers, background, HUD and rules are not carried: those
 * belong to the level that is played.
 */
const SCENE_INSTANCE = s.object({
  id: identity('Id'),
  scene: s.ref('scene', { required: true, label: 'Scene' }),
  x: s.number({ required: true, unit: 'px' }),
  y: s.number({ required: true, unit: 'px' }),
  z: s.number({ unit: 'px', description: 'Three-dimensional levels only' }),
  angle: s.number({ unit: 'rad', description: 'Two-dimensional levels: the instance turned about its origin' }),
  yaw: s.number({ unit: 'rad', description: 'Three-dimensional levels: the instance turned about the up axis' }),
  overrides: s.record(s.any({ label: 'Fields' }), {
    label: 'Overrides',
    description: 'By inner object id: fields written over that object, in the instance\'s own frame'
  })
}, { label: 'Scene instance' });

const LAYER = s.object({
  name: s.string(),
  type: s.string(),
  objects: s.array(OBJECT, { required: true }),
  props: s.array(PROP, { description: 'Three-dimensional levels only' }),
  scenes: s.array(SCENE_INSTANCE, { label: 'Scene instances', description: 'Other level scenes placed whole; see composition' })
});

// === Paths ===

/**
 * A named line through the level: a patrol route, a platform's track, a
 * road's centre. `PathFollow` follows one by its `path`. Smooth paths
 * curve through their points (centripetal Catmull-Rom); closed ones join
 * the last point back to the first.
 */
const PATH = s.object({
  points: s.array(s.object({
    x: s.number({ required: true }),
    y: s.number({ required: true }),
    z: s.number(),
    w: s.number({ positive: true, unit: 'px', label: 'Half-width', description: 'For a path that is a place rather than a line: a road, a river. The engine carries it; the game reads it off the path\'s points' })
  }), { required: true, minLength: 2, label: 'Points' }),
  closed: s.boolean({ initial: false, label: 'Closed', description: 'Join the last point back to the first' }),
  smooth: s.boolean({ initial: false, label: 'Smooth', description: 'Curve through the points instead of straight segments' })
});

// === Tile layers ===

const PARALLAX = s.union([
  s.number({ match: (value: unknown): boolean => typeof value === 'number' }),
  s.object({ x: s.number(), y: s.number() },
    { match: (value: unknown): boolean => typeof value === 'object' && value !== null })
], { message: 'must be a number or { "x", "y" }' });

/**
 * One cell of a tile layer: `[column, row]` draws the layer's own
 * `tileX, tileY`; `[column, row, tileX, tileY]` picks its frame on the
 * sheet, which is what a painted layer holds (E8). Additive — every
 * two-entry cell means what it always did.
 */
const TILE_CELL = s.union([
  s.tuple([s.integer({ label: 'Column' }), s.integer({ label: 'Row' })],
    { match: (value: unknown): boolean => Array.isArray(value) && value.length === 2, message: 'must be a [column, row] pair of integers' }),
  s.tuple([s.integer({ label: 'Column' }), s.integer({ label: 'Row' }), s.integer({ label: 'Tile X' }), s.integer({ label: 'Tile Y' })],
    { match: (value: unknown): boolean => Array.isArray(value) && value.length === 4, message: 'must be a [column, row, tileX, tileY] tuple of integers' })
], { message: 'must be [column, row] or [column, row, tileX, tileY]' });

const TILE_LAYER = s.object({
  name: s.string({ required: true, nonEmpty: true }),
  spritesheet: s.ref('spritesheet', { required: true }),
  tileX: s.number(),
  tileY: s.number(),
  zIndex: s.number({ label: 'Draw order' }),
  parallax: PARALLAX,
  repeat: s.boolean(),
  tileSize: s.number({ positive: true, unit: 'px' }),
  scale: s.number({ positive: true }),
  stretch: s.boolean(),
  cells: s.array(TILE_CELL, { message: 'must be an array of [column, row] or [column, row, tileX, tileY] cells' })
});

const BACKGROUND = s.object({
  spritesheet: s.ref('spritesheet', { required: true }),
  tileX: s.number(),
  tileY: s.number()
});

// === UI elements ===

const ANCHORS = Object.keys(ANCHOR_ORIGINS) as AnchorName[];

/** A rect that fills the screen ignores position, so it needs none. */
const unlessFilling = (element: unknown) => !(element as { fill?: boolean }).fill;

const ELEMENT_COMMON = {
  type: s.string({ required: true }),
  id: identity('Id'),
  x: s.number({ required: unlessFilling, unit: 'px' }),
  y: s.number({ required: unlessFilling, unit: 'px' }),
  anchor: s.enumOf(ANCHORS, {
    message: (value: unknown) => `unknown anchor ${JSON.stringify(value)} (known: ${list(ANCHORS)})`
  })
};

/** How an element arrives or leaves; see ui/sceneEffects.ts. */
export const ELEMENT_MOTIONS = ['fade', 'slide-up', 'slide-down', 'slide-left', 'slide-right', 'scale', 'drop', 'type'] as const;

/** What a selected element does while selected. */
export const SELECT_EFFECTS = ['none', 'glow', 'shake', 'pulse', 'lift'] as const;

/** How a whole UI scene arrives and leaves; see ui/transitions.ts. */
export const SCENE_TRANSITIONS = ['none', 'fade', 'slide-up', 'slide-down', 'scale'] as const;

/** The edge a backdrop's wash darkens, where a menu's type sits. */
export const BACKDROP_WASH_SIDES = ['left', 'right', 'top', 'bottom'] as const;

/** How a menu item shows that it is selected; see ui/menuItem.ts. */
export const MENU_ITEM_VARIANTS = ['bar', 'bracket', 'underline', 'block', 'dot'] as const;

const MOTION = s.object({
  motion: s.enumOf(ELEMENT_MOTIONS, { required: true, description: 'type: the text types itself out' }),
  duration: s.number({ positive: true, unit: 's' }),
  delay: s.number({ min: 0, unit: 's' })
});

/**
 * An element's motion: how it enters when the scene shows (after the
 * scene's stagger), what it does while selected, and how it leaves when
 * the scene switches away. The switch waits for the exits.
 */
const EFFECTS = s.object({
  enter: MOTION,
  select: s.enumOf(SELECT_EFFECTS, { description: 'While selected by pointer or keys' }),
  exit: MOTION
}, { label: 'Effects' });

/** What every element of a UI scene has. */
const UI_COMMON = { ...ELEMENT_COMMON, effects: EFFECTS };

/** A choice a button records before whatever else it does; see core/choices.ts. */
const SET = s.object({
  choice: s.ref('choice', { required: true, label: 'Choice', description: 'A choice the project declares (m2d.project.json choices)' }),
  value: choiceValue({ required: true, description: 'What it is set to: one of the values the choice offers' })
}, {
  label: 'Set',
  description: 'A choice this line records before it switches or acts. A menu opens with the line whose set matches the value in force focused',
  // The value depends on the ref beside it, so it is checked here.
  refine(set: { choice: string; value: ChoiceValue }, { path, fail, context }: RefineContext) {
    const offered = sceneContext({ context }).choices?.values(set.choice);
    if (offered?.length && !offered.includes(set.value)) {
      fail(`${path}.value`, `${JSON.stringify(set.value)} is not a value '${set.choice}' offers (${offered.map((value) => JSON.stringify(value)).join(', ')})`);
    }
  }
});

/** A button does something, switches to one place at most, and the places exist. */
function refineButton(element: { properties?: { action?: string; onClick?: string; set?: unknown } }, { path, fail }: RefineContext): void {
  const { action, onClick, set } = element.properties ?? {};
  if (action && onClick) {
    fail(path, `has both action '${action}' and onClick '${onClick}'; ` +
      'a button does one or the other');
  }
  if (!action && !onClick && !set) {
    fail(path, 'has none of onClick, action and set, so clicking it does nothing');
  }
}

/** The kinds of element a UI scene may hold. */
export const UI_KINDS = ['button', 'menuItem', 'text', 'image', 'rect', 'backdrop', 'component'] as const;

/** A button's own fields, in a UI scene and in a level's HUD alike. */
const BUTTON_PROPERTIES = s.object({
  text: styled('text', 'Label'),
  // Cross-references the scene, so a button to an unregistered scene fails at load, not on click.
  onClick: s.ref('scene', { label: 'Switch to scene' }),
  action: s.string({ label: 'Action', description: 'settings opens the settings menu; anything else goes to the scene\'s onAction' }),
  set: SET,
  width: styled('size'),
  height: styled('size'),
  variant: s.enumOf(BUTTON_VARIANTS),
  fontSize: styled('size'),
  fontFamily: styled('font'),
  fontWeight: styled('font'),
  fontStyle: styled('font'),
  background: styled('color'),
  textColor: styled('color')
});

const ELEMENTS = s.tagged('type', {
  button: s.object({ ...UI_COMMON, properties: BUTTON_PROPERTIES }, { refine: refineButton }),

  text: s.object({
    ...UI_COMMON,
    properties: s.object({
      text: styled('text'),
      fontSize: styled('size'),
      fontFamily: styled('font'),
      fontWeight: styled('font'),
      fontStyle: styled('font'),
      letterSpacing: styled('size', 'Letter spacing'),
      color: styled('color'),
      align: styled('align')
    })
  }),

  image: s.object({
    ...UI_COMMON,
    sprite: s.string({ required: true, editor: 'asset' }),
    properties: s.object({
      width: styled('size'),
      height: styled('size'),
      scale: styled('size')
    })
  }),

  menuItem: s.object({
    ...UI_COMMON,
    properties: s.object({
      text: styled('text', 'Label'),
      onClick: s.ref('scene', { label: 'Switch to scene' }),
      action: s.string({ label: 'Action', description: 'settings opens the settings menu; anything else goes to the scene\'s onAction' }),
      set: SET,
      variant: s.enumOf(MENU_ITEM_VARIANTS, { description: 'How selection shows: a bar in the margin, brackets, an underline, a filled block, a dot' }),
      align: s.enumOf(['left', 'center', 'right']),
      width: styled('size'),
      height: styled('size'),
      uppercase: s.boolean({ initial: true }),
      fontSize: styled('size'),
      fontFamily: styled('font'),
      fontWeight: styled('font'),
      letterSpacing: styled('size'),
      color: styled('color'),
      selectedColor: styled('color', 'Selected colour'),
      accentColor: styled('color', 'Accent colour')
    })
  }, { refine: refineButton }),

  backdrop: s.object({
    type: s.string({ required: true }),
    id: identity('Id'),
    effects: EFFECTS,
    sprite: s.ref('image', { editor: 'asset', description: 'A still behind the gradient: a key in assets.images (or a sprite sheet)' }),
    properties: s.object({
      from: colour({ description: 'The gradient\'s first colour' }),
      to: colour({ description: 'Its last colour' }),
      angle: s.number({ unit: 'deg', initial: 90 }),
      imageOpacity: s.number({ min: 0, max: 1, initial: 1, label: 'Image opacity' }),
      drift: s.boolean({ initial: true, description: 'The still pans and zooms slowly' }),
      motes: s.integer({ min: 0, max: 240, initial: 0 }),
      moteColor: colour({ label: 'Mote colour' }),
      scanlines: s.number({ min: 0, max: 1, initial: 0 }),
      vignette: s.number({ min: 0, max: 1, initial: 0 }),
      seed: s.integer({ min: 0, initial: 1 }),
      layers: s.array(s.ref('backdropLayer'), { description: 'Painting of the game\'s own, drawn over the gradient and under the motes: names the game registers with game.registerBackdropLayer' }),
      wash: s.object({
        side: s.enumOf(BACKDROP_WASH_SIDES, { initial: 'left', description: 'The edge the type sits against' }),
        strength: s.number({ min: 0, max: 1, initial: 0.8, description: 'How dark it is at that edge' })
      }, { label: 'Wash', description: 'Darkness behind the type, fading toward the art, so a busy picture never takes the menu with it' })
    })
  }, { label: 'Backdrop' }),

  component: s.object({
    ...UI_COMMON,
    component: s.ref('uiComponent', { required: true, description: 'A UI widget the game registers with game.registerUIComponent' }),
    properties: s.any({ description: 'Handed to the widget' })
  }, { label: 'Component' }),

  rect: s.object({
    ...UI_COMMON,
    width: styled('size'),
    height: styled('size'),
    color: styled('color'),
    fill: s.boolean({ label: 'Fill the screen' }),
    properties: s.object({
      interactive: s.boolean()
    })
  })
}, {
  message: (value: unknown) => `unknown element type ${JSON.stringify(value)} ` +
    `(known: ${list(UI_KINDS)})`
});

/** The kinds of element a level's HUD may hold. */
export const HUD_KINDS = ['text', 'notice', 'meter', 'minimap', 'abilityBar', 'dialogue', 'component', 'button', 'image', 'rect'] as const;

/** A style a minimap plots with: what `UIMinimap` draws for one entity. */
const PLOT_STYLE = {
  shape: s.enumOf(['dot', 'ring', 'square', 'rect', 'area', 'trail'], { description: 'rect: the entity\'s footprint to scale, for walls and floors; area: a disc the size of the entity; trail: the line the entity gives as its trail (a worn track)' }),
  color: colour({ label: 'Colour' }),
  size: s.number({ positive: true, unit: 'px' })
};

/**
 * How a minimap plots one prefab: a colour, or a style — and with `by`,
 * a style that changes with one of the entity's properties (a gate's
 * `sealed`, a meteor's `sizeClass`), the matching entry merged over the
 * rest.
 */
const MINIMAP_PLOT = s.union([
  s.string({ editor: 'color', match: (value: unknown): boolean => typeof value === 'string' }),
  s.object({
    ...PLOT_STYLE,
    by: s.object({
      property: s.string({ required: true, description: 'Read off the entity' }),
      values: s.record(s.object(PLOT_STYLE), { required: true, description: 'The property\'s value, as text, to the style it takes' })
    }, { description: 'A style per value of an entity property' })
  }, { match: (value: unknown): boolean => typeof value === 'object' && value !== null })
], { message: 'must be a colour or { shape, color, size, by }' });

/** A level's HUD: the UI scene's elements plus the ones that read the game. */
const HUD_TEXT_LOOK = {
  fontSize: styled('size'), fontFamily: styled('font'), fontWeight: styled('font'), fontStyle: styled('font'),
  color: styled('color'), align: styled('align'),
  letterSpacing: s.number({ min: 0, unit: 'px', label: 'Letter spacing' }),
  outlineColor: colour({ label: 'Outline colour', description: 'A halo behind the glyphs, for text over the world' }),
  outlineWidth: s.number({ positive: true, unit: 'px', label: 'Outline width' })
};

const HUD_ELEMENTS = s.tagged('type', {
  text: s.object({ ...ELEMENT_COMMON, properties: s.object({ text: s.any({ editor: 'text', label: 'Text', description: '{name} shows the counter of that name' }), ...HUD_TEXT_LOOK }) }),
  notice: s.object({ ...ELEMENT_COMMON, properties: s.object({ ...HUD_TEXT_LOOK, seconds: s.number({ positive: true, initial: 2.5, unit: 's' }) }) }),
  meter: s.object({
    ...ELEMENT_COMMON,
    width: s.number({ positive: true, unit: 'px', initial: 180 }),
    height: s.number({ positive: true, unit: 'px', initial: 12 }),
    bind: BINDING,
    properties: s.object({
      label: styled('text'),
      color: styled('color'),
      background: styled('color'),
      low: colour({ label: 'Low colour', description: 'The bar below the low mark: health in the red' }),
      lowBelow: s.number({ min: 0, max: 1, initial: 0.35, label: 'Low mark' }),
      full: colour({ label: 'Full colour', description: 'The bar when it is full: a cooldown ready' })
    })
  }),
  minimap: s.object({
    ...ELEMENT_COMMON,
    size: s.number({ positive: true, unit: 'px', initial: 160 }),
    bounds: s.object({ width: s.number({ required: true, positive: true }), height: s.number({ required: true, positive: true }) }, { description: 'The world area mapped; the world\'s size when unset' }),
    plot: s.record(MINIMAP_PLOT, { label: 'Plot', description: 'Prefab name (or "players" for the other players) to a dot colour, or { shape, color, size, by }' }),
    target: s.string({ description: 'An object id the map rings: the objective' }),
    properties: s.object({ background: styled('color'), borderColor: colour({ label: 'Border colour' }) })
  }),
  abilityBar: s.object({
    ...ELEMENT_COMMON,
    bind: s.object({
      object: s.string({ initial: 'player', description: 'An object id, or "player"' }),
      constraint: s.string({ initial: 'abilities', description: 'The Abilities constraint\'s slot' })
    }, { label: 'Binding' }),
    icons: s.record(s.ref('image', { editor: 'asset' }), { description: 'Ability id to a key in assets.images (or a sprite sheet)' }),
    properties: s.object({
      slot: s.number({ positive: true, unit: 'px', initial: 50 }),
      gap: s.number({ min: 0, unit: 'px', initial: 8 }),
      background: styled('color'),
      borderColor: colour({ label: 'Border colour' })
    })
  }),
  component: s.object({
    ...ELEMENT_COMMON,
    component: s.ref('uiComponent', { required: true, description: 'A UI widget the game registers with game.registerUIComponent' }),
    properties: s.any({ description: 'Handed to the widget' })
  }, { label: 'Component' }),
  dialogue: s.object({
    ...ELEMENT_COMMON,
    width: s.number({ positive: true, unit: 'px', initial: 720 }),
    height: s.number({ positive: true, unit: 'px', initial: 128 }),
    properties: s.object({
      charsPerSecond: s.number({ positive: true, initial: 46, label: 'Characters per second' }),
      advance: s.string({ initial: 'interact', description: 'The input action that advances it; KeyE when the project names none. Empty: game code advances it' }),
      clock: s.enumOf(['frame', 'game'], { initial: 'frame', description: 'game: types on game time, for a conversation the tick drives (it replays the same)' }),
      textColor: colour({ label: 'Text colour' }),
      nameColor: colour({ label: 'Name colour' }),
      background: styled('color'),
      borderColor: colour({ label: 'Border colour' })
    })
  }),
  button: s.object({ ...ELEMENT_COMMON, properties: BUTTON_PROPERTIES }, { refine: refineButton, label: 'Button', description: 'An on-screen control over the level: a pause button a touch game wants, a step for a tool. action goes to the scene\'s onAction, onClick switches scenes' }),
  image: s.object({ ...ELEMENT_COMMON, sprite: s.string({ required: true, editor: 'asset' }), properties: s.object({ width: styled('size'), height: styled('size'), scale: styled('size') }) }),
  rect: s.object({ ...ELEMENT_COMMON, width: styled('size'), height: styled('size'), color: styled('color'), fill: s.boolean({ label: 'Fill the screen' }), properties: s.object({}) })
}, {
  message: (value: unknown) => `unknown HUD element type ${JSON.stringify(value)} (known: ${list(HUD_KINDS)})`
});

// === Scenes ===

const SCENE_COMMON = {
  version: s.integer({ required: true }),
  name: s.string(),
  type: s.string({ required: true }),
  title: s.string(),
  /**
   * The script that owns this file, when the scene is generated rather
   * than authored — `examples/scripts/buildRowScene.ts` writes
   * `scripts/buildRowScene.ts` here. Hand edits to a generated scene are
   * overwritten by the next run, so an editor shows such a scene
   * read-only until it is deliberately detached by deleting this field.
   * The engine itself ignores it.
   */
  generator: s.string({ label: 'Generated by', description: 'Path of the script that owns this file; an editor treats the scene as read-only while it is set' })
};

/**
 * External assets this scene uses, binding a uid to a short local name.
 *
 * Everything else in the scene refers to that name, so the body of a
 * scene file stays readable and reviewable while identity rests on the
 * uid, which survives a rename. Godot's `ext_resource` block is the same
 * idea. A used sprite sheet or prefab joins the inline ones; a name
 * declared in both places is an error rather than a precedence rule.
 */
const USES = s.record(s.ref('asset', { required: true, editor: 'asset' }), {
  label: 'Assets used',
  description: 'Local name to asset uid'
});

/**
 * What a registered actor says of the objects that name it: the one
 * dimension it is drawn in (`static dimensions`), and the combinations of
 * its properties that cannot work (`static refineProperties`, given the
 * object's properties over its prefab's). A sky in a 3D level, or smoke
 * in a 2D one, fails here naming its path instead of drawing nothing.
 * Without a registry to ask (a loader with no game) there is nothing to
 * check against.
 */
function checkActors(level: LevelDocument, actors: SceneSchemaContext['actors'] | undefined, fail: Fail): void {
  if (!actors) return;
  const dimensions = level.world?.dimensions ?? 2;
  for (const [name, prefab] of Object.entries(level.prefabs ?? {})) {
    const drawnIn = actors.get(prefab.actor)?.dimensions;
    if (drawnIn && drawnIn !== dimensions) {
      fail(`prefabs.${name}.actor`, `${prefab.actor} is for a ${drawnIn}D level, and this level is ${dimensions}D`);
    }
  }
  (level.layers ?? []).forEach((layer, li) => {
    layer.objects.forEach((object, oi) => {
      const prefab = level.prefabs?.[object.prefab];
      const Actor = prefab && actors.get(prefab.actor);
      if (typeof Actor?.refineProperties !== 'function') return;
      const where = `layers[${li}].objects[${oi}].properties`;
      Actor.refineProperties({ ...prefab!.properties, ...object.properties }, {
        dimensions,
        fail: (key, message) => fail(`${where}.${key}`, message)
      });
    });
  });
}

/**
 * The checks that depend on how many dimensions the level runs in.
 *
 * A dimension is not a field like the others: it decides what the rest of
 * the document is allowed to say. Which collider shapes exist, and whether
 * a third axis means anything, both follow from it — and a `z` quietly
 * ignored by a 2D level is exactly the failure this format exists to
 * prevent, so it is an error rather than a no-op.
 */
function checkDimension(level: LevelDocument, fail: Fail): void {
  const dimensions = level.world?.dimensions ?? 2;
  const shapes: readonly string[] = BODY_SHAPES[dimensions];

  for (const [name, prefab] of Object.entries(level.prefabs ?? {})) {
    const shape = prefab.physics?.shape;
    if (shape !== undefined && !shapes.includes(shape)) {
      fail(`prefabs.${name}.physics.shape`,
        `expected one of ${list(shapes)}, got ${JSON.stringify(shape)}` +
        ` (this level is ${dimensions}D)`);
    }
    if (dimensions === 3 && prefab.physics?.footprint) {
      // A footprint is the 2D perspective kit's answer to depth: the
      // collider is the feet and the sprite stands above it. With a real
      // third axis there is nothing to fake.
      fail(`prefabs.${name}.physics.footprint`,
        'a footprint fakes depth for a 2D perspective, and this level is 3D');
    }
    if (dimensions === 2 && prefab.mesh) {
      fail(`prefabs.${name}.mesh`, 'a mesh is drawn by the 3D renderer, and this level is 2D ' +
        '(set world.dimensions to 3, or give the prefab a spritesheet)');
    }
  }

  if (dimensions === 3) {
    (level.layers ?? []).forEach((layer, li) => {
      layer.objects.forEach((object, oi) => {
        const where = `layers[${li}].objects[${oi}]`;
        if (object.angle !== undefined) {
          fail(`${where}.angle`, "'angle' turns a 2D body in its plane; a 3D object turns by 'rotation', a quaternion");
        }
        if (object.rotation && Math.hypot(...object.rotation) < 1e-6) {
          fail(`${where}.rotation`, 'a rotation quaternion cannot be zero; [0, 0, 0, 1] is no rotation');
        }
      });
    });
    return;
  }
  for (const [name, path] of Object.entries(level.paths ?? {})) {
    (path.points ?? []).forEach((point, i) => {
      if (point?.z !== undefined) {
        fail(`paths.${name}.points[${i}].z`, "'z' needs a third axis, and this level is 2D (set world.dimensions to 3)");
      }
    });
  }
  if (level.world?.environment !== undefined) {
    fail('world.environment', 'an environment lights a 3D level, and this level is 2D ' +
      '(set world.dimensions to 3)');
  }
  if (level.world?.gravity?.z !== undefined) {
    fail('world.gravity.z', "'z' needs a third axis, and this level is 2D " +
      '(set world.dimensions to 3)');
  }
  (level.layers ?? []).forEach((layer, li) => {
    if (layer.props) {
      fail(`layers[${li}].props`, 'props are drawn by the 3D renderer, and this level is 2D ' +
        '(set world.dimensions to 3)');
    }
    layer.objects.forEach((object, oi) => {
      for (const key of ['z', 'depth', 'rotation'] as const) {
        if (object[key] !== undefined) {
          fail(`layers[${li}].objects[${oi}].${key}`,
            `'${key}' needs a third axis, and this level is 2D ` +
            "(set world.dimensions to 3)");
        }
      }
    });
  });
}

const LEVEL_FIELDS = {
  ...SCENE_COMMON,
  gameType: s.string({ description: 'Free text, unused by the engine' }),
  uses: USES,
  world: WORLD,
  assets: ASSETS,
  prefabs: s.record(PREFAB),
  layers: s.array(LAYER),
  background: BACKGROUND,
  tileLayers: s.array(TILE_LAYER),
  paths: s.record(PATH, { label: 'Paths', description: 'Named lines objects follow by name' }),
  hud: s.array(HUD_ELEMENTS, { label: 'HUD', description: 'The overlay drawn over the level: texts, meters, notices, a minimap' })
};

export const LEVEL_SCHEMA = s.object(LEVEL_FIELDS, {
  refine(level: LevelDocument, { fail, context }: RefineContext) {
    checkDimension(level, fail);
    checkActors(level, sceneContext({ context }).actors, fail);

    // Ids are unique across the scene, not per layer: an object keeps its
    // identity when an editor moves it from one layer to another.
    checkUniqueIds(
      (level.layers ?? []).flatMap((layer, li) => [
        ...layer.objects.map((object, oi) => ({ id: object.id, path: `layers[${li}].objects[${oi}].id` })),
        ...(layer.props ?? []).map((prop, pi) => ({ id: prop.id, path: `layers[${li}].props[${pi}].id` })),
        ...(layer.scenes ?? []).map((instance, si) => ({ id: instance.id, path: `layers[${li}].scenes[${si}].id` }))
      ]),
      fail);

    // A prop is drawn by its prefab's mesh and nothing else, so a prefab
    // without one has nothing to show for a thousand placements.
    (level.layers ?? []).forEach((layer, li) => {
      (layer.props ?? []).forEach((prop, pi) => {
        const prefab = level.prefabs?.[prop.prefab];
        if (prefab && !prefab.mesh) {
          fail(`layers[${li}].props[${pi}].prefab`,
            `prefab '${prop.prefab}' has no mesh, and a prop is drawn by its mesh alone`);
        }
      });
    });

    // Rules sequence by id: each named once, and every after or before
    // naming one that exists, or the chain would wait forever.
    const rules = level.world?.rules ?? [];
    const ruleIds = new Set<string>();
    rules.forEach((rule, i) => {
      if (rule.id === undefined) return;
      if (ruleIds.has(rule.id)) fail(`world.rules[${i}].id`, `duplicate rule id '${rule.id}'`);
      ruleIds.add(rule.id);
    });
    // A group's member that is not placed would count as gone from the
    // first tick and fire the rule at once.
    const placed = new Set((level.layers ?? []).flatMap((layer) => layer.objects.map((object) => object.id)));
    rules.forEach((rule, i) => {
      const group = rule.when?.event === 'death' ? rule.when.objects : undefined;
      group?.forEach((id, j) => {
        if (!placed.has(id)) fail(`world.rules[${i}].when.objects[${j}]`, `no placed object with id '${id}'`);
      });
    });
    const notifyIds = new Set(rules.filter((rule) => rule.id && rule.when?.event === 'notify').map((rule) => rule.id));
    rules.forEach((rule, i) => {
      for (const key of ['after', 'before'] as const) {
        (rule[key] ?? []).forEach((id, j) => {
          if (!ruleIds.has(id)) fail(`world.rules[${i}].${key}[${j}]`, `no rule with id '${id}' (ids: ${[...ruleIds].join(', ') || 'none'})`);
          // A notify rule runs on a client too, where the simulated rules never fire.
          else if (rule.when?.event === 'notify' && !notifyIds.has(id)) {
            fail(`world.rules[${i}].${key}[${j}]`, `a notify rule can only follow other notify rules; '${id}' runs in the simulation, which a client does not`);
          }
        });
      }
    });

    // A counter a rule or the HUD names must be declared, or it reads as
    // zero forever and the rule never fires.
    const counters = new Set(Object.keys(level.world?.counters ?? {}));
    const counterMissing = (name: string) => `no counter named '${name}' (world.counters: ${[...counters].join(', ') || 'none'})`;
    rules.forEach((rule, i) => {
      if (rule.when?.event === 'count' && typeof rule.when.counter === 'string' && !counters.has(rule.when.counter)) {
        fail(`world.rules[${i}].when.counter`, counterMissing(rule.when.counter));
      }
      (rule.then ?? []).forEach((action, j) => {
        if (action?.do === 'count' && typeof action.counter === 'string' && !counters.has(action.counter)) {
          fail(`world.rules[${i}].then[${j}].counter`, counterMissing(action.counter));
        }
        // A notify rule runs on the player's screen, a client's too, where
        // changing the world would be a second truth beside the server's.
        if (rule.when?.event === 'notify' && action?.do !== undefined && !(PRESENTATION_ACTIONS as readonly string[]).includes(action.do)) {
          fail(`world.rules[${i}].then[${j}].do`, `a notify rule runs where the player's screen is and may only ${list(PRESENTATION_ACTIONS)}; '${action.do}' changes the world`);
        }
      });
    });
    for (const [name, counter] of Object.entries(level.world?.counters ?? {})) {
      if (counter?.count !== undefined && counter.prefab === undefined) {
        fail(`world.counters.${name}.count`, 'count tallies a prefab\'s objects; name the prefab');
      }
      // A tally is read off the world, never set, so nothing could hold it.
      if (counter?.prefab !== undefined && (counter.min !== undefined || counter.max !== undefined)) {
        fail(`world.counters.${name}`, 'min and max hold a plain counter; a tally is what the world says');
      }
    }

    // A composed path is prefixed with its instance's id and a slash, so a
    // name of its own may not hold one.
    for (const name of Object.keys(level.paths ?? {})) {
      if (!ID_PATTERN.test(name)) {
        fail(`paths.${name}`, `'${name}' is not a valid path name: letters, digits, '-', '_' and '.', starting with a letter or digit`);
      }
    }

    // A tile layer is addressed by name, so two with the same one means the
    // second silently replaces the first.
    const names = new Set<string>(level.background ? ['background'] : []);
    (level.tileLayers ?? []).forEach((layer, i) => {
      if (names.has(layer.name)) {
        fail(`tileLayers[${i}].name`, `duplicate tile layer name '${layer.name}'`);
      }
      names.add(layer.name);
    });
  }
});

export const UI_SCHEMA = s.object({
  ...SCENE_COMMON,
  uses: USES,
  assets: ASSETS,
  transition: s.object({
    enter: s.enumOf(SCENE_TRANSITIONS),
    exit: s.enumOf(SCENE_TRANSITIONS),
    duration: s.number({ positive: true, unit: 's' })
  }, { label: 'Transition', description: 'How the whole scene arrives and leaves' }),
  stagger: s.number({ min: 0, unit: 's', description: 'Added to each entering element\'s delay, one step per element in order: a menu arriving line by line' }),
  music: s.object({
    track: s.string({ required: true, description: 'A key in assets.music (or one the project loaded)' })
  }, { label: 'Music', description: 'Played when the scene shows' }),
  elements: s.array(ELEMENTS, { required: true })
}, {
  refine(scene: { elements: Array<{ id: string }> }, { fail }: RefineContext) {
    checkUniqueIds(
      scene.elements.map((element, i) => ({ id: element.id, path: `elements[${i}].id` })),
      fail);
  }
});

/** The schema for a scene of this `type`, or null. */
export function schemaForType(type: unknown): SchemaDescriptor | null {
  if (type === 'level') return LEVEL_SCHEMA;
  if (type === 'ui') return UI_SCHEMA;
  return null;
}

// === The documents, as types ===

/** `T` with the members of `U` in place of its own. */
type With<T, U> = Omit<T, keyof U> & U;

/** A sprite sheet, as `assets.spritesheets` declares one. */
export type SpriteSheetConfig = Infer<typeof SPRITESHEET>;

/** A model, as `assets.models` declares one. */
export type ModelConfig = NonNullable<AssetsConfig['models']>[string];
/** An HDR panorama, as `assets.environments` declares one. */
export type EnvironmentConfig = NonNullable<AssetsConfig['environments']>[string];
export type AssetsConfig = Infer<typeof ASSETS>;

/** A constraint a prefab attaches or an object retunes. */
export interface ConstraintConfig {
  type?: string;
  params?: Record<string, unknown>;
}

/** What the constraints and properties blocks hold; their own classes say what is in them. */
interface ClassConfig {
  constraints?: Record<string, ConstraintConfig>;
  properties?: Record<string, unknown>;
}

export type PhysicsConfig = Infer<typeof PHYSICS>;
export type MeshConfig = Infer<typeof MESH>;
export type LightConfig = Infer<typeof LIGHT>;
export type PrefabConfig = With<Infer<typeof PREFAB>, ClassConfig>;

/** A placed object. `composed` names the scene instance it came from, when composition brought it. */
export type ObjectConfig = With<Infer<typeof OBJECT>, ClassConfig> & { composed?: string };

/** A prefab placed many times as scenery. `composed` is as on an object. */
export type PropConfig = Infer<typeof PROP> & { composed?: string };

export type SceneInstanceConfig = With<Infer<typeof SCENE_INSTANCE>, { overrides?: Record<string, Partial<ObjectConfig>> }>;
export type LayerConfig = With<Infer<typeof LAYER>, { objects: ObjectConfig[]; props?: PropConfig[]; scenes?: SceneInstanceConfig[] }>;

export type CameraConfig = Infer<typeof CAMERA>;
export type LightingConfig = Infer<typeof LIGHTING>;
export type PostConfig = Infer<typeof POST>;
export type CycleConfig = Infer<typeof CYCLE>;
export type PostBindingConfig = Infer<typeof POST_BINDING>;
export type WorldConfig = Infer<typeof WORLD>;
export type CounterConfig = Infer<typeof COUNTER>;
/** One rule of `world.rules`, its `when` and each `then` by what they name. */
export type RuleConfig = NonNullable<WorldConfig['rules']>[number];
export type PathConfig = Infer<typeof PATH>;
export type TileLayerConfig = Infer<typeof TILE_LAYER>;
export type BackgroundConfig = Infer<typeof BACKGROUND>;

/** What a button or a menu item does and how it looks, in a UI scene and a HUD alike. */
export type ButtonProperties = Infer<typeof BUTTON_PROPERTIES>;
export type UIElementConfig = Infer<typeof ELEMENTS>;
export type HudElementConfig = Infer<typeof HUD_ELEMENTS>;

/** A level scene's document, as it validates. */
export type LevelDocument = With<Infer<{ kind: 'object'; fields: typeof LEVEL_FIELDS }>, {
  type: 'level';
  prefabs?: Record<string, PrefabConfig>;
  layers?: LayerConfig[];
}>;

/** A UI scene's document, as it validates. */
export type UIDocument = With<Infer<typeof UI_SCHEMA>, { type: 'ui' }>;

/** A scene file, as the loader returns it: defaults applied, `uses` expanded. */
export type SceneDocument = LevelDocument | UIDocument;
