import { cpus } from 'node:os';
import type { Browser, Page } from 'playwright-core';
import { launchGpuChrome } from 'm2d-editor-host/chrome.ts';
import { enterScene, graphicsAdapters, installBench, measureCosts, recordFrames, slowEveryFrame } from './page.ts';
import type { GraphicsAdapters } from './page.ts';
import { isSoftware, repeatOf } from './results.ts';
import type { BenchResult, CostResult, Machine, Repeat } from './results.ts';
import { SCENES } from './scenes.ts';
import { serveSite } from './server.ts';
import type { SiteServer } from './server.ts';

export interface View {
  width: number;
  height: number;
  /** Device pixels to a CSS pixel. */
  scale: number;
}

/** Frames played before measuring: rounds of this many, each followed by a wait for what they asked the server for. */
const WARM_UP = { rounds: 4, frames: 30 };
const STEP_TIMEOUT_MS = 180_000;
/** Every feature, off and on, on a slow GPU. */
const COSTS_TIMEOUT_MS = 30 * 60_000;
const UNCAPPED = ['--disable-frame-rate-limit', '--disable-gpu-vsync', '--mute-audio'];
/** More Chrome switches, space-separated, such as `--use-adapter-luid=0,11100044` to pick a GPU. */
const EXTRA = process.env.M2D_CHROME_FLAGS?.split(' ').filter(Boolean) ?? [];

/** A built checkout. */
export interface Subject {
  commit: string;
  /** Where its files are, the built ones first. */
  roots: readonly string[];
}

export interface RunOptions {
  scenes: readonly string[];
  repeats: number;
  frames: number;
  view: View;
  allowSoftware?: boolean;
  /** See `slowEveryFrame`. */
  delayMs?: number;
  log?: (line: string) => void;
}

/** Visits the subjects in turn within each repeat, so a machine that warms up slows them alike. */
export async function runBench(subjects: readonly Subject[], options: RunOptions): Promise<BenchResult[]> {
  const chrome = await launchGpuChrome({ args: [...UNCAPPED, ...EXTRA] });
  const sites = await Promise.all(subjects.map(({ roots }) => serveSite(roots)));
  try {
    const machine = await machineOf(chrome.browser, sites[0]!, options);
    const results = subjects.map(({ commit }): BenchResult => ({
      version: 1, commit, date: new Date().toISOString(),
      machine,
      settings: { ...options.view, frames: options.frames },
      scenes: Object.fromEntries(options.scenes.map((scene) => [scene, []]))
    }));
    for (let repeat = 0; repeat < options.repeats; repeat++) {
      for (const scene of options.scenes) {
        for (const i of inTurn(subjects.length, repeat)) {
          options.log?.(`${scene}, repeat ${repeat + 1} of ${options.repeats}${subjects.length > 1 ? `, ${subjects[i]!.commit}` : ''}`);
          results[i]!.scenes[scene]!.push(await withPage(chrome.browser, options.view, (page) => visit(page, sites[i]!, scene, options)));
        }
      }
    }
    return results;
  } finally {
    await Promise.all(sites.map((site) => site.close()));
    await chrome.close();
  }
}

/** What each rendering feature costs each scene, one visit a scene. */
export async function runCosts({ commit, roots }: Subject, options: RunOptions & { rounds: number }): Promise<CostResult> {
  const chrome = await launchGpuChrome({ args: [...UNCAPPED, ...EXTRA] });
  const site = await serveSite(roots);
  try {
    const result: CostResult = {
      version: 1, commit, date: new Date().toISOString(), machine: await machineOf(chrome.browser, site, options),
      settings: { ...options.view, frames: options.frames }, costs: {}
    };
    for (const scene of options.scenes) {
      options.log?.(`${scene}, measuring what each feature costs`);
      result.costs[scene] = await withPage(chrome.browser, options.view, async (page) => {
        const step = await enter(page, site, scene);
        return step('measuring costs', page.evaluate(measureCosts, options.rounds), COSTS_TIMEOUT_MS);
      });
    }
    return result;
  } finally {
    await site.close();
    await chrome.close();
  }
}

async function machineOf(browser: Browser, site: SiteServer, options: RunOptions): Promise<Machine> {
  const adapters: GraphicsAdapters = await withPage(browser, options.view, async (page) => {
    await page.goto(`${site.url}/${SCENES[options.scenes[0]!]!.example}/`);
    return page.evaluate(graphicsAdapters);
  });
  for (const adapter of Object.values(adapters)) {
    if (isSoftware(adapter) && !options.allowSoftware) throw new Error(`Chrome draws on the CPU here (${adapter}). Pass --software to measure that anyway.`);
  }
  return { ...adapters, platform: process.platform, cpu: cpus()[0]!.model, browser: `Chrome ${browser.version()}` };
}

/** Whoever goes first changes from one repeat to the next. */
function inTurn(count: number, repeat: number): number[] {
  return Array.from({ length: count }, (_, i) => (i + repeat) % count);
}

async function withPage<T>(browser: Browser, { width, height, scale }: View, use: (page: Page) => Promise<T>): Promise<T> {
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale });
  try {
    return await use(await context.newPage());
  } finally {
    await context.close();
  }
}

async function visit(page: Page, site: SiteServer, name: string, { frames, delayMs }: RunOptions): Promise<Repeat> {
  const step = await enter(page, site, name);
  if (delayMs) await page.evaluate(slowEveryFrame, delayMs);
  const samples = await step('measuring', page.evaluate((count) => window.m2dBench.play(count), frames));
  const snapshot = await step('recording', page.evaluate(recordFrames, frames));
  return repeatOf(samples, snapshot);
}

/** Opens the scene and warms it up. Answers with a way to run a step that fails with the scene's name. */
async function enter(page: Page, site: SiteServer, name: string) {
  const { example, scene } = SCENES[name]!;
  await page.route((url) => url.protocol.startsWith('http') && url.origin !== site.url, (route) => route.abort());
  await page.addInitScript(installBench);
  const step = async <T>(what: string, work: Promise<T>, timeoutMs = STEP_TIMEOUT_MS): Promise<T> => {
    try {
      return await orFail(page, work, timeoutMs);
    } catch (error) {
      refuseMissing(site);
      throw new Error(`${name}: ${what} failed. ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  };

  await step('opening the page', page.goto(`${site.url}/${example}/`));
  await step('entering the scene', page.evaluate(enterScene, scene));
  for (let round = 0; round < WARM_UP.rounds; round++) {
    await step('warming up', page.evaluate((count) => window.m2dBench.play(count), WARM_UP.frames));
    await step('loading', site.quiet());
  }
  refuseMissing(site);
  return step;
}

/** Fails when the page throws or takes too long, which `page.evaluate` would wait out forever. */
async function orFail<T>(page: Page, work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let fail: (error: Error) => void = () => {};
  const failure = new Promise<never>((_, reject) => {
    fail = reject;
    timer = setTimeout(() => reject(new Error(`It took longer than ${timeoutMs / 1000} seconds.`)), timeoutMs);
  });
  page.on('pageerror', fail);
  try {
    return await Promise.race([work, failure]);
  } finally {
    clearTimeout(timer);
    page.off('pageerror', fail);
  }
}

function refuseMissing({ missing }: SiteServer): void {
  if (!missing.size) return;
  throw new Error(`Files are missing, so the scene is not the one to measure:\n${[...missing].map((path) => `  examples/src${path}`).join('\n')}\nBuild them with \`npm run build-assets\`.`);
}
