import { defineConfig } from 'vite';
import type { Plugin, ServerOptions } from 'vite';
import { resolve } from 'node:path';
import { execSync } from 'child_process';
import { cpSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { ensureDevCert } from './scripts/devCert.ts';
import { workspaceResolve } from '../scripts/workspaceResolve.ts';
import { siteFiles } from './scripts/siteFiles.ts';

/** `serve` for the dev server, `build` for the site. */
let command: 'build' | 'serve' = 'build';

// Custom plugin to generate sprites
const assetsPlugin: Plugin = {
  name: 'assets-plugin',
  config(_, env) {
    command = env.command;
  },
  transformIndexHtml(html) {
    return html.replace(/\r\n?/g, '\n');
  },
  buildStart() {
    console.log('Building the assets that are not committed...');
    try {
      // The steps themselves are in scripts/buildAssets.ts, so the tests
      // and CI can build the same assets without Vite. The dev server
      // builds the lot at every quality level its settings menu offers;
      // the site ships the defaults, and offers none (see yard/main.ts).
      execSync(`node scripts/buildAssets.ts --missing --quality ${command === 'serve' ? 'all' : 'default'}`, { stdio: 'inherit' });
      console.log('Assets processed successfully');
    } catch (error) {
      console.error('Error processing assets:', error);
      throw error;
    }
  },
  writeBundle(output) {
    // Scene JSON names runtime files (images, models, sounds, navmeshes)
    // that Vite cannot discover as imports, so each example's are copied
    // beside its page in the build's output folder.
    const out = output.dir ?? resolve(import.meta.dirname, 'dist');
    const examples = readdirSync(resolve(import.meta.dirname, 'src'))
      .filter((name) => existsSync(resolve(import.meta.dirname, `src/${name}/index.html`)));
    for (const example of examples) {
      const root = resolve(import.meta.dirname, `src/${example}`);
      for (const file of siteFiles(root)) cpSync(resolve(root, file), resolve(out, example, file));
    }
  }
};

// The dev server on another machine. WebGPU (`navigator.gpu`) exists only in
// a secure context, so testing a 3D demo from a second computer on the LAN
// needs HTTPS as well as a reachable host. `npm run dev:lan` (Vite's `lan`
// mode) turns on both; the variables set them one at a time.
//
//   M2D_HOST=<address> listen there (default: localhost, every interface in `lan`)
//   M2D_HTTPS=1        serve HTTPS with the self-signed cert from scripts/devCert.ts
//   PORT=3100          the port; with PORT set, a busy port is an error, not a
//                      silent hop to the next one, since several agents share
//                      this machine and each must know which server is theirs
function devServer(mode: string): ServerOptions {
  const lan = mode === 'lan';
  const host = process.env.M2D_HOST || (lan ? '0.0.0.0' : undefined);
  const https = lan || process.env.M2D_HTTPS === '1';
  const port = process.env.PORT ? Number(process.env.PORT) : 3000;
  const server: ServerOptions = {
    port,
    strictPort: Boolean(process.env.PORT),
    host,
    // A LAN server is for a browser elsewhere; do not open one here.
    open: !host && !https
  };
  if (https) {
    const { keyPath, certPath } = ensureDevCert();
    server.https = { key: readFileSync(keyPath), cert: readFileSync(certPath) };
  }
  return server;
}

export default defineConfig(({ command, mode }) => ({
  root: 'src',
  // Deployed under the docs site: the demo hub lives at /m2d-engine/examples/.
  base: command === 'serve' ? '/' : '/m2d-engine/examples/',
  build: {
    // actor names are being minified, so we need to disable minification for now
    minify: false,
    outDir: '../dist',
    emptyOutDir: true,
    assetsDir: 'assets',
    rollupOptions: {
      input: {
        // The published index at /examples/ is docs/examples/index.md; src/index.html
        // is only the dev server's landing page.
        platformer: resolve(import.meta.dirname, 'src/platformer/index.html'),
        maze: resolve(import.meta.dirname, 'src/maze/index.html'),
        scroller: resolve(import.meta.dirname, 'src/scroller/index.html'),
        physics: resolve(import.meta.dirname, 'src/physics/index.html'),
        topdown: resolve(import.meta.dirname, 'src/topdown/index.html'),
        circuit: resolve(import.meta.dirname, 'src/circuit/index.html'),
        oblique: resolve(import.meta.dirname, 'src/oblique/index.html'),
        iso: resolve(import.meta.dirname, 'src/iso/index.html'),
        belt: resolve(import.meta.dirname, 'src/belt/index.html'),
        drift: resolve(import.meta.dirname, 'src/drift/index.html'),
        showcase: resolve(import.meta.dirname, 'src/showcase/index.html'),
        yard: resolve(import.meta.dirname, 'src/yard/index.html')
      }
    }
  },
  // The engine and the kit ship compiled (`dist`), which is what their
  // exports maps point at. In this repo the examples are built from their
  // source instead, so a change shows up without a build step and no stale
  // `dist` can be served. The editor host resolves the same way
  // (packages/editor-host/src/build.ts).
  ...workspaceResolve,
  server: devServer(mode),
  // The engine's model-loader worker imports shared modules, which only an
  // ES-format worker bundle can hold.
  worker: { format: 'es' },
  plugins: [assetsPlugin],
  publicDir: false
}));
