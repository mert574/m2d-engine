/**
 * What `m2d.project.json` may hold, as schema descriptors: the project's
 * single definition, which `bootProject`, the editor's project panel and
 * the MCP `read_project` and `edit_project` tools all read. Pure data, so
 * a tool can import it without the engine. See project.ts.
 */

import { s, validate, type Infer, type SchemaOptions, type RefineContext } from './schema.ts';
import { qualityIssues, type QualityDeclaration } from './quality.ts';

/** The file that makes a folder a project. */
export const PROJECT_FILE = 'm2d.project.json';

const colour = (options: SchemaOptions = {}) => s.string({ editor: 'color', ...options });

/** One quality axis: its levels by name, each the number the asset compiler caps at, and the one shown first. */
const qualityAxis = (label: string, unit: string, description: string) => s.object({
  levels: s.record(s.integer({ positive: true, unit }), { required: true, description: 'Level name to its cap, highest first: the settings menu lists them in this order' }),
  default: s.string({ required: true, nonEmpty: true, description: 'The level a player starts on, and the one built at each model\'s own url' })
}, { label, description });

/**
 * A choice's value: a name, a number or a flag, as the game likes. Each
 * branch says what it matches, or the first would claim every value.
 */
export const choiceValue = <const O extends SchemaOptions = {}>(options?: O) => s.union([
  s.string({ match: (value: unknown): boolean => typeof value === 'string' }),
  s.number({ match: (value: unknown): boolean => typeof value === 'number' }),
  s.boolean({ match: (value: unknown): boolean => typeof value === 'boolean' })
], { message: 'must be a string, a number or a boolean', ...options } as NoInfer<O>);

/** A choice starts on one of its own values. */
function refineChoice(choice: { initial?: unknown; values?: unknown }, { path, fail }: RefineContext) {
  if (choice.initial !== undefined && Array.isArray(choice.values) && !choice.values.includes(choice.initial)) {
    fail(`${path}.initial`, `${JSON.stringify(choice.initial)} is not among the values offered`);
  }
}

/**
 * What `m2d.project.json` may hold. The editor's project panel and the
 * MCP `read_project` tool both draw from this, and `bootProject` refuses
 * a file that fails it.
 */
export const PROJECT_SCHEMA = s.object({
  name: s.string({ required: true, nonEmpty: true }),
  definition: s.string({ nonEmpty: true, description: 'The game-definition module: exports register(game), and may export GAME (its simulation options)' }),
  hooks: s.string({ nonEmpty: true, description: 'The presentation hooks module: exports sceneHooks(game), and may export OPTIONS' }),
  scenes: s.string({ initial: 'scenes', description: 'The folder the scene files are in' }),
  basePath: s.string({ initial: '.', description: 'What asset URLs in the scenes are relative to' }),
  initialScene: s.ref('scene', { label: 'Initial scene', description: 'The scene the game opens on: a scene file\'s name' }),
  choices: s.record(s.object({
    values: s.array(choiceValue({ required: true }), { required: true, description: 'What may be chosen, in the order a screen would list them' }),
    initial: choiceValue({ required: true, description: 'What a new player has chosen' })
  }, { refine: refineChoice }), {
    label: 'Choices',
    description: 'What a player picks on a screen and keeps: the car in the garage, a difficulty. A UI line records one with set, it is remembered between sessions, and the simulation reads it as player.state.<name>'
  }),
  display: s.object({
    width: s.number({ positive: true, unit: 'px', initial: 1280, description: 'The design width the UI and view are laid out for' }),
    height: s.number({ positive: true, unit: 'px', initial: 720 }),
    aspectMode: s.enumOf(['letterbox', 'expand'], { label: 'Aspect', description: 'letterbox keeps the designed view; expand shows more world on a wider display' }),
    textureFilter: s.enumOf(['linear', 'nearest'], { label: 'Texture filter', description: 'nearest keeps pixel art crisp' }),
    worldFilter: s.enumOf(['linear', 'nearest'], { label: 'World filter' }),
    pointerLock: s.boolean({ label: 'Pointer lock' }),
    performanceStats: s.boolean({ label: 'Performance stats', description: 'The F3 readout' }),
    clearColor: colour({ label: 'Clear colour' })
  }, { label: 'Display' }),
  input: s.object({
    actions: s.record(s.array(s.string({ nonEmpty: true }), { minLength: 1, message: 'must be a list of key codes, e.g. ["Escape"]' }), {
      label: 'Actions', description: 'Action name to the physical key codes that perform it; rules fire on them and the settings menu rebinds them'
    }),
    gamepad: s.record(s.string(), {
      label: 'Gamepad', description: 'Gamepad control (A, B, X, Y, LB, RB, LT, RT, Back, Start, Up, Down, Left, Right, LeftStickUp…) to the key code it stands for, over the defaults; an empty string for nothing'
    })
  }, { label: 'Input' }),
  layers: s.array(s.string({ nonEmpty: true }), {
    label: 'Collision layers', maxLength: 16,
    description: "Collision layers by name, in bit order: a prefab's physics says its layer and what it collidesWith; 'none' is the engine's own and collides with nothing"
  }),
  navAreas: s.record(s.object({
    cost: s.number({ positive: true, initial: 1, description: 'How much a metre over this area costs against a metre of plain ground' })
  }), {
    label: 'Nav areas',
    description: "Nav areas by name, each with a traversal cost, painted over the ground by NavVolume; 'walkable' and 'blocked' are the engine's own and are not declared"
  }),
  navAgents: s.record(s.object({
    radius: s.number({ required: true, positive: true, description: 'The agent\'s radius in world units; the navmesh keeps paths this far off the walls' }),
    height: s.number({ positive: true, description: 'How tall a gap the agent fits through; four radii when unset' }),
    step: s.number({ min: 0, description: 'The tallest ledge the agent walks up; half a radius when unset' }),
    slope: s.number({ min: 0, max: 90, unit: 'deg', description: 'The steepest ground the agent walks; 45 when unset' }),
    dynamic: s.boolean({ initial: false, description: 'Bake this profile as a tile cache, so NavObstacle entities cut the mesh in play; costly nav areas are then refused at bake' })
  }), {
    label: 'Nav agents',
    description: 'Agent profiles by name: the editor bakes one navmesh per profile into each scene that navigates, and findPath names the profile it asks for'
  }),
  settings: s.union([
    s.boolean({ match: (value: unknown): boolean => typeof value === 'boolean' }),
    s.object({
      pauseWhenOpen: s.boolean({ initial: false, label: 'Pause while open', description: 'Hold the game still while the menu is up: what a race or a timed level wants' })
    }, { match: (value: unknown): boolean => typeof value === 'object' && value !== null })
  ], { initial: true, label: 'Settings', description: 'Mount the settings menu (O), with a Controls section for the actions. An object mounts it and tunes it', message: 'must be true, false or { pauseWhenOpen }' }),
  quality: s.object({
    textures: qualityAxis('Textures', 'px', 'The largest texture side a model keeps'),
    models: qualityAxis('Models', 'triangles', 'The most triangles a model keeps up close')
  }, {
    label: 'Quality',
    description: 'Levels the models marked quality are built at, every combination in a folder of its own beside each model; the settings menu offers them unless the game is booted with offerQuality: false'
  }),
  music: s.record(s.object({
    url: s.string({ required: true, nonEmpty: true, description: 'Relative to basePath' }),
    volume: s.number({ min: 0, max: 1, initial: 1 })
  }), { label: 'Music', description: 'Tracks loaded at boot, for screens that are not scenes' })
}, { label: 'Project' });

/** A project declaration: `m2d.project.json`, checked. */
export type ProjectDeclaration = Infer<typeof PROJECT_SCHEMA>;

/** Display options as `M2D` takes them. */
export const DISPLAY_KEYS = ['width', 'height', 'aspectMode', 'textureFilter', 'worldFilter', 'pointerLock', 'performanceStats', 'clearColor'] as const;

/**
 * Check a project declaration — `m2d.project.json`, parsed — throwing on
 * the first problem with its path. Returns the declaration, validated.
 */
export function checkProject(project: unknown): ProjectDeclaration {
  const issues = projectIssues(project);
  const first = issues[0];
  if (first) throw new Error(`M2D project: ${first.path || '(file)'}: ${first.message}`);
  return project as ProjectDeclaration;
}

/** Every problem with a project declaration, each with its path. */
export function projectIssues(project: unknown): Array<{ path: string; message: string }> {
  const issues: Array<{ path: string; message: string }> = [];
  class Issue extends Error {
    declare path: string;
  }
  validate(PROJECT_SCHEMA, project, {
    fail: (path, message) => { throw Object.assign(new Issue(message), { path }); },
    collect: (error) => {
      if (!(error instanceof Issue)) return false;
      issues.push({ path: error.path, message: error.message });
      return true;
    }
  });
  if (!issues.length) issues.push(...qualityIssues((project as { quality?: QualityDeclaration } | null | undefined)?.quality));
  return issues;
}

/** A scene file's name: its file name without the folder and `.json`. */
export function sceneNameOf(path: string): string {
  return path.split('/').pop()!.replace(/\.json$/i, '');
}
