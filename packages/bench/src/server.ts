import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout } from 'node:timers/promises';
import type { AddressInfo } from 'node:net';
import { extname, join, normalize, sep } from 'node:path';

const QUIET_MS = 500;

const TYPES: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.glb': 'model/gltf-binary',
  '.ogg': 'audio/ogg', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.woff2': 'font/woff2'
};

export interface SiteServer {
  url: string;
  /** Paths the page asked for and nothing had. */
  missing: Set<string>;
  /** Resolves once nothing was asked for or sent for a while. Music keeps its connection open, so a browser's own idea of idle never comes. */
  quiet(): Promise<void>;
  close(): Promise<void>;
}

/** Serves the first of `roots` that has a file, isolated from other origins: that is what gives a page the fine clock. */
export async function serveSite(roots: readonly string[]): Promise<SiteServer> {
  const missing = new Set<string>();
  let lastActivity = 0;
  const server = createServer((request, response) => {
    lastActivity = Date.now();
    void (async () => {
      const path = decodeURIComponent(new URL(request.url!, 'http://localhost').pathname);
      const file = await findFile(roots, path.endsWith('/') ? `${path}index.html` : path);
      if (!file) {
        if (path !== '/favicon.ico') missing.add(path);
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, {
        'Content-Type': TYPES[extname(file)] ?? 'application/octet-stream',
        'Cache-Control': 'no-store',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp'
      });
      createReadStream(file).on('data', () => { lastActivity = Date.now(); }).pipe(response);
    })().catch((error: unknown) => response.writeHead(500).end(String(error)));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    missing,
    async quiet() {
      while (Date.now() - lastActivity < QUIET_MS) await setTimeout(50);
    },
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    })
  };
}

async function findFile(roots: readonly string[], path: string): Promise<string | null> {
  for (const root of roots) {
    const file = normalize(join(root, path));
    if (!file.startsWith(normalize(root + sep))) continue;
    if (await stat(file).then((found) => found.isFile(), () => false)) return file;
  }
  return null;
}
