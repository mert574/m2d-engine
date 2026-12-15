/**
 * Agent vision: the MCP `screenshot_scene`. The host has no GPU, so it
 * opens its own editor in a Chrome that does (`chrome.ts`) and grabs the
 * viewport. That tab is an editor tab like any other, so it shows the
 * open document as the host holds it, unsaved edits included — what an
 * agent just edited, drawn by the real renderer.
 *
 * One Chrome and one tab, started on the first call and closed after a
 * few idle minutes or with the host. Calls take turns.
 */

import type { Page } from 'playwright-core';
import { describeAdapter, launchGpuChrome, type GpuChrome } from './chrome.ts';

export interface ShotOptions {
  /** The scene's path in the project. */
  path: string;
  /** Play it for this many seconds first (no input) and shoot the running game. 0: the edit view. */
  play?: number;
  /** Frame this object (by id) before the shot, as F does. */
  focus?: string;
  /** `scene`: the viewport's canvas alone. `editor`: the whole window, panels and gizmos. */
  view?: 'scene' | 'editor';
  width?: number;
  height?: number;
  /** Play from here, or a prefab's stage: see `playtest.ts`. */
  from?: { x: number; y: number; z?: number };
  prefab?: string;
  /** The edit view at this phase of the lighting cycle. */
  phase?: number;
}

export interface Shot {
  png: Buffer;
  /** What the tab said about it: the adapter, the scene, anything it logged as an error. */
  notes: string[];
}

export interface ProfileOptions {
  path: string;
  /** Seconds recorded, after half a second of play to settle. */
  seconds: number;
  /** 1: zones, counters and GPU times; 2: also each actor and constraint class. */
  level: 1 | 2;
  width?: number;
  height?: number;
  from?: { x: number; y: number; z?: number };
  prefab?: string;
  /** Also return the frames as a trace. */
  trace?: boolean;
}

/** What `profilePlaying` in the editor returns; see `packages/editor/src/profileScene.ts`. */
export interface SceneProfile {
  level: number;
  frames: number;
  hint: { limit: string; text: string; frameMs: number; cpuMs: number; gpuMs: number | null; ticksPerFrame: number } | null;
  report: string[];
  slowest: Array<{ name: string; table: string; ms: number; calls: number }>;
  memory: { totals: Record<string, number>; largest: Array<{ kind: string; label: string; bytes: number }> };
  trace?: unknown;
}

const IDLE_MS = 5 * 60 * 1000;

interface EditorHook {
  openScene(path: string): Promise<void>;
  idle(): Promise<void>;
  togglePlay(): void;
  play(variant: { from?: ShotOptions['from']; prefab?: string }): Promise<void>;
  profile(options: { seconds: number; level: 1 | 2; trace?: boolean }): Promise<SceneProfile>;
  readonly playing: boolean;
  readonly loadError: string | null;
  readonly scenePath: string | null;
  viewport: { frame(id: string): void; placement(id: string): unknown; previewPhase(phase: number | null): void };
}
type Hooked = { m2dEditor?: EditorHook };

export class SceneCamera {
  #url: string;
  #chrome: Promise<GpuChrome> | null = null;
  #page: Page | null = null;
  #adapter = '';
  #errors: string[] = [];
  #turn: Promise<unknown> = Promise.resolve();
  #idle: ReturnType<typeof setTimeout> | null = null;

  /** @param url - This host's editor, e.g. `http://localhost:41234/` */
  constructor(url: string) {
    this.#url = url;
  }

  shoot(options: ShotOptions): Promise<Shot> {
    const run = this.#turn.then(() => this.#shoot(options));
    this.#turn = run.catch(() => {});
    return run;
  }

  /** Play the scene in the GPU tab and profile it. */
  profile(options: ProfileOptions): Promise<{ profile: SceneProfile; notes: string[] }> {
    const run = this.#turn.then(() => this.#profile(options));
    this.#turn = run.catch(() => {});
    return run;
  }

  async close(): Promise<void> {
    if (this.#idle) clearTimeout(this.#idle);
    this.#idle = null;
    const chrome = this.#chrome;
    this.#chrome = null;
    this.#page = null;
    if (chrome) await (await chrome.catch(() => null))?.close();
  }

  async #tab(): Promise<Page> {
    if (this.#page && !this.#page.isClosed()) return this.#page;
    this.#chrome ??= launchGpuChrome();
    let chrome: GpuChrome;
    try {
      chrome = await this.#chrome;
    } catch (error) {
      this.#chrome = null;
      throw error;
    }
    const context = await chrome.browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.on('pageerror', (error) => { this.#errors.push(error.message.slice(0, 300)); });
    page.on('console', (message) => { if (message.type() === 'error') this.#errors.push(message.text().slice(0, 300)); });
    // A tab that dies (GPU reset, out of memory) is abandoned; the next
    // shot gets a fresh one in the same browser.
    page.once('crash', () => {
      this.#page = null;
      void page.context().close().catch(() => {});
    });
    await page.goto(this.#url);
    await page.waitForFunction(() => (globalThis as unknown as Hooked).m2dEditor, undefined, { timeout: 60000 });
    this.#adapter = await describeAdapter(page);
    this.#page = page;
    return page;
  }

  async #profile(options: ProfileOptions): Promise<{ profile: SceneProfile; notes: string[] }> {
    if (this.#idle) clearTimeout(this.#idle);
    try {
      const page = await this.#open(options);
      await page.evaluate(async (variant) => {
        await (globalThis as unknown as Hooked).m2dEditor!.play(variant);
      }, { from: options.from, prefab: options.prefab });
      const profile = await page.evaluate(async ({ seconds, level, trace }) => {
        const editor = (globalThis as unknown as Hooked).m2dEditor!;
        if (!editor.playing) throw new Error('play did not start; the game probably threw on load (see errors)');
        try {
          return await editor.profile({ seconds, level, trace });
        } finally {
          if (editor.playing) { editor.togglePlay(); await editor.idle(); }
        }
      }, { seconds: options.seconds, level: options.level, trace: options.trace });
      const notes = [this.#adapter, `${options.path}${options.prefab ? `, prefab ${options.prefab} on its stage` : ''}${options.from ? ', from the given point' : ''}, ${options.width ?? 1280}x${options.height ?? 800}`];
      if (this.#errors.length) notes.push(`errors: ${[...new Set(this.#errors)].slice(0, 5).join(' | ')}`);
      return { profile, notes };
    } finally {
      this.#idle = setTimeout(() => { void this.close(); }, IDLE_MS);
      this.#idle.unref?.();
    }
  }

  /** The tab, sized, with nothing playing and the scene at `path` open. */
  async #open(options: { path: string; width?: number; height?: number }): Promise<Page> {
    const page = await this.#tab();
    this.#errors = [];
    await page.setViewportSize({ width: options.width ?? 1280, height: options.height ?? 800 });
    await page.evaluate(async () => {
      const editor = (globalThis as unknown as Hooked).m2dEditor!;
      await editor.idle();
      if (editor.playing) { editor.togglePlay(); await editor.idle(); }
    });
    const failed = await page.evaluate(async (path) => {
      const editor = (globalThis as unknown as Hooked).m2dEditor!;
      await editor.openScene(path);
      return editor.loadError;
    }, options.path);
    if (failed) throw new Error(`${options.path} did not load: ${failed}`);
    return page;
  }

  async #shoot(options: ShotOptions): Promise<Shot> {
    if (this.#idle) clearTimeout(this.#idle);
    try {
      const page = await this.#open(options);
      const notes = [this.#adapter, options.path];
      if (options.focus) {
        const found = await page.evaluate((id) => {
          const editor = (globalThis as unknown as Hooked).m2dEditor!;
          if (!editor.viewport.placement(id)) return false;
          editor.viewport.frame(id);
          return true;
        }, options.focus);
        notes.push(found ? `framed ${options.focus}` : `no object '${options.focus}' on screen; not framed`);
      }
      const plays = Boolean(options.play || options.prefab || options.from);
      if (options.phase !== undefined && !plays) {
        await page.evaluate((phase) => { (globalThis as unknown as Hooked).m2dEditor!.viewport.previewPhase(phase); }, options.phase);
        notes.push(`at cycle phase ${options.phase}`);
      }
      if (plays) {
        await page.evaluate(async (variant) => {
          await (globalThis as unknown as Hooked).m2dEditor!.play(variant);
        }, { from: options.from, prefab: options.prefab });
        const playing = await page.evaluate(() => (globalThis as unknown as Hooked).m2dEditor!.playing);
        if (!playing) throw new Error('play did not start; the game probably threw on load (see errors)');
        await page.waitForTimeout((options.play || 1) * 1000);
        notes.push(`${options.prefab ? `prefab ${options.prefab} on its stage, ` : ''}after ${options.play || 1}s of play${options.from ? ' from the given point' : ''}`);
      } else {
        // A few frames for streaming textures and the post stack to settle.
        await page.waitForTimeout(700);
      }
      const png = options.view === 'editor'
        ? await page.screenshot()
        : await page.locator('#screen').screenshot();
      if (plays) {
        await page.evaluate(async () => {
          const editor = (globalThis as unknown as Hooked).m2dEditor!;
          if (editor.playing) { editor.togglePlay(); await editor.idle(); }
        });
      }
      if (this.#errors.length) notes.push(`errors: ${[...new Set(this.#errors)].slice(0, 5).join(' | ')}`);
      return { png, notes };
    } finally {
      this.#idle = setTimeout(() => { void this.close(); }, IDLE_MS);
      this.#idle.unref?.();
    }
  }
}
