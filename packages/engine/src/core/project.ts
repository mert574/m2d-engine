/**
 * A game as a project: `m2d.project.json`, read by one boot.
 *
 * A project is one game's folder. Its declaration says which module
 * defines the game (`register(game)`, the actors, constraints and
 * intents), which holds its presentation hooks, where its scenes live,
 * which one it opens on, how it is displayed and which named input
 * actions it has. The editor opens the same file, so what the page boots
 * and what the editor plays agree, and an agent changes either over MCP.
 *
 * `bootProject` is the page's whole job:
 *
 * ```js
 * import { bootProject } from 'm2d-engine';
 * import project from './m2d.project.json';
 * import * as definition from './game.js';
 * import * as hooks from './hooks.js';
 *
 * await bootProject(document.getElementById('screen'), {
 *   project, definition, hooks,
 *   scenes: import.meta.glob('./scenes/*.json', { import: 'default' }),
 *   basePath: import.meta.env.BASE_URL + 'my-game/'
 * });
 * ```
 *
 * The scene list is the scenes folder: each file is a scene named after
 * its file. The world's size is each scene's own (`world.width`), not an
 * option declared a second time beside it.
 */

import { M2D } from './m2d.ts';
import { showUnsupported } from './unsupported.ts';
import { DISPLAY_KEYS, checkProject, sceneNameOf } from './projectSchema.ts';
import { initPhysics } from './physics/index.ts';
import { SettingsMenu } from './ui/settingsMenu.ts';
import type { M2DOptions } from './m2d.ts';
import type { ProjectDeclaration } from './projectSchema.ts';
import type { SceneHooks } from './scene.ts';

export { PROJECT_FILE, PROJECT_SCHEMA, checkProject, projectIssues, sceneNameOf } from './projectSchema.ts';

/** A game's hooks for each of its scenes, by scene name. */
export type SceneHooksByName = Record<string, SceneHooks>;

/** A project's definition module: the game, with nothing that shows it. */
export interface GameDefinition {
  /** Registers the actors, constraints, intents and asset manifest. */
  register(game: M2D): void;
  /** The options the simulation needs. */
  GAME?: M2DOptions;
  /** Simulation hooks, which a headless server runs too. */
  sceneHooks?(game: M2D): SceneHooksByName | undefined;
}

/** A project's hooks module: presentation. */
export interface GameHooks {
  /** Options for the look. */
  OPTIONS?: M2DOptions;
  sceneHooks?(game: M2D): SceneHooksByName | undefined;
}

/** What `bootProject` boots. */
export interface ProjectParts {
  /** `m2d.project.json`, parsed; one that is not valid is refused. */
  project: unknown;
  definition: GameDefinition;
  hooks?: GameHooks | null;
  /** Scene file path to its data, or to a loader for it (`import.meta.glob`). */
  scenes?: Record<string, object | (() => Promise<unknown>)>;
  /** What the scenes' asset URLs resolve against. */
  basePath?: string;
  /** M2D options over everything else (a query string's choice of opening scene). */
  options?: M2DOptions;
  /** Called after the scenes are added and before `start`: what the page adds that is not the project's. */
  setup?: ((game: M2D) => void) | null;
}

/** M2D options a project declares: its display, actions, opening scene and boot music. */
export function projectOptions(project: ProjectDeclaration, { basePath = '' }: { basePath?: string } = {}): M2DOptions {
  const display = project.display ?? {};
  return {
    ...Object.fromEntries(DISPLAY_KEYS.filter((key) => display[key] !== undefined).map((key) => [key, display[key]])),
    ...(project.input?.actions && { actions: project.input.actions }),
    ...(project.input?.gamepad && { gamepad: project.input.gamepad }),
    ...(project.choices && { choices: project.choices }),
    ...(project.layers && { layers: project.layers }),
    ...(project.navAreas && { navAreas: project.navAreas }),
    ...(project.navAgents && { navAgents: project.navAgents }),
    ...(project.initialScene && { initialScene: project.initialScene }),
    ...(project.quality && { quality: project.quality }),
    ...(project.music && {
      music: Object.fromEntries(Object.entries(project.music).map(([key, track]) => [key, { src: basePath + track.url, volume: track.volume ?? 1 }]))
    })
  };
}

/**
 * A scene's hooks from both modules: the definition's simulation hooks
 * (`onEnter`, `onFixedUpdate`, `onExit`, which a headless server runs too)
 * and the hooks module's presentation ones, per scene. A hook both name
 * runs the definition's first.
 */
export function combineSceneHooks(simulation?: SceneHooksByName | null, presentation?: SceneHooksByName | null): SceneHooksByName {
  const combined: SceneHooksByName = {};
  for (const name of new Set([...Object.keys(simulation ?? {}), ...Object.keys(presentation ?? {})])) {
    const a: Record<string, unknown> = { ...simulation?.[name] };
    const b: Record<string, unknown> = { ...presentation?.[name] };
    const scene: Record<string, unknown> = { ...a, ...b };
    for (const key of Object.keys(a)) {
      const first = a[key];
      const second = b[key];
      if (typeof first === 'function' && typeof second === 'function') {
        scene[key] = (...args: unknown[]) => { first.call(a, ...args); return second.call(b, ...args); };
      }
    }
    combined[name] = scene;
  }
  return combined;
}

/**
 * Boot a project: physics (and WebGPU for a 3D game), the game with the
 * project's options, its definition registered, every scene added with
 * its hooks, the settings menu, and `start`.
 */
export async function bootProject(
  canvas: HTMLCanvasElement | null,
  { project: declaration, definition, hooks = null, scenes = {}, basePath = '', options = {}, setup = null }: ProjectParts
): Promise<M2D> {
  const project = checkProject(declaration);
  if (typeof definition?.register !== 'function') {
    throw new Error(`M2D project '${project.name}': the definition module does not export register(game)`);
  }
  const game = definition.GAME ?? {};
  const dimensions = (options.dimensions ?? game.dimensions) === 3 ? 3 : 2;
  if (dimensions === 3) {
    const { initWebGPU, webgpuSupported } = await import('./renderers/index.ts');
    const device = (webgpuSupported()
      ? initWebGPU()
      : Promise.reject(new Error(`M2D project '${project.name}' is 3D and needs WebGPU: Chrome or Edge with a GPU`))
    ).catch((error) => {
      showUnsupported(canvas, options.unsupportedText, 'WebGPU');
      throw error;
    });
    await Promise.all([device, initPhysics({ dimensions: 3 })]);
  } else {
    await initPhysics();
  }

  const m2d = new M2D(canvas, {
    ...game,
    ...hooks?.OPTIONS,
    ...projectOptions(project, { basePath }),
    basePath,
    saveId: project.name,
    ...options
  });
  definition.register(m2d);
  const sceneHooks = combineSceneHooks(definition.sceneHooks?.(m2d), hooks?.sceneHooks?.(m2d));
  for (const [path, source] of Object.entries(scenes)) {
    const name = sceneNameOf(path);
    const fetch = typeof source === 'function'
      ? async () => { const loaded = await source(); return (loaded as { default?: unknown } | null)?.default ?? loaded; }
      : async () => source;
    m2d.sceneManager.addScene(name, { fetch, ...sceneHooks[name] });
  }
  if (project.settings !== false && !m2d.headless) {
    new SettingsMenu(m2d, typeof project.settings === 'object' ? project.settings : {});
  }
  setup?.(m2d);
  await m2d.start();
  return m2d;
}
