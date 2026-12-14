import { join, resolve } from 'node:path';
import { build, loadConfigFromFile, mergeConfig } from 'vite';
import type { Plugin } from 'vite';
import { existsSync } from 'node:fs';

/** Hands the page's game to the benchmark. It edits the source as it is built, so it reaches commits that know nothing of it. */
const exposeGame: Plugin = {
  name: 'm2d-bench-expose-game',
  enforce: 'pre',
  transform(code, id) {
    if (!/\/packages\/engine\/src\/core\/m2d\.[jt]s$/.test(id.replaceAll('\\', '/'))) return null;
    return `${code}
const benchedUpdate = M2D.prototype.update;
M2D.prototype.update = function (now) {
  if (globalThis.m2dBench) globalThis.m2dBench.game = this;
  return benchedUpdate.call(this, now);
};`;
  }
};

/** Builds a checkout's examples as they are published, into `out`. */
export async function buildExamples(checkout: string, examples: readonly string[], out: string): Promise<void> {
  const folder = resolve(checkout, 'examples');
  const configFile = ['vite.config.ts', 'vite.config.js'].map((name) => join(folder, name)).find((path) => existsSync(path));
  if (!configFile) throw new Error(`${checkout} has no examples/vite.config`);
  const loaded = await loadConfigFromFile({ command: 'build', mode: 'production' }, configFile, folder, 'silent', undefined, 'native');
  // Its own plugins build missing models and copy files for the site. A benchmark run does neither.
  const config = { ...loaded!.config, plugins: [exposeGame] };
  const rollupOptions = { input: Object.fromEntries(examples.map((name) => [name, resolve(folder, 'src', name, 'index.html')])) };
  await build(mergeConfig({ ...config, build: { ...config.build, rollupOptions: {} } }, {
    configFile: false, root: resolve(folder, 'src'), base: '/', logLevel: 'error',
    build: { outDir: out, emptyOutDir: true, rollupOptions, reportCompressedSize: false, chunkSizeWarningLimit: Infinity }
  }));
}
