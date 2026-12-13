import { describe, it, expect, beforeAll } from 'vitest';
import { execFile, execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

/**
 * The published form, built first so it is never a stale one: every entry
 * loads in plain Node from `dist` with a declaration beside it, and a
 * server run from `dist` starts its match worker and welcomes a player.
 */

type Entry = { 'm2d-source': string; types: string; default: string };

const root = fileURLToPath(new URL('..', import.meta.url));
const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  name: string; exports: Record<string, Entry>;
};

/** Run a module in Node without the repo's source condition, which `npm run` puts in NODE_OPTIONS. */
async function inPlainNode(script: string): Promise<string> {
  const { stdout } = await promisify(execFile)(process.execPath, ['-e', script], {
    cwd: root, env: { ...process.env, NODE_OPTIONS: '' }, encoding: 'utf8', timeout: 20000
  });
  return stdout.trim();
}

beforeAll(() => {
  execSync('npm run --silent build', { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
}, 120000);

describe('the server\'s published form', () => {
  it('loads every entry from dist, with a declaration beside it', async () => {
    for (const [sub, entry] of Object.entries(pkg.exports)) {
      const specifier = pkg.name + sub.slice(1);
      expect(await inPlainNode(`
        console.log(import.meta.resolve('${specifier}').endsWith('${entry.default.slice(1)}'), Object.keys(await import('${specifier}')).length > 0);
      `), specifier).toBe('true true');
      expect(existsSync(new URL(`../${entry.types}`, import.meta.url)), entry.types).toBe(true);
      expect(existsSync(new URL(`../${entry['m2d-source']}`, import.meta.url)), entry['m2d-source']).toBe(true);
    }
  });

  it('runs a match', async () => {
    const match = new URL('./fixtures/arenaMatch.ts', import.meta.url).href;
    expect(await inPlainNode(`
      import { createServer, issueTicket } from 'm2d-server';
      const secret = 's'.repeat(40);
      const server = createServer({ match: '${match}', secret, host: '127.0.0.1' });
      const port = await server.start();
      const socket = new WebSocket('ws://127.0.0.1:' + port + '/play?ticket=' + issueTicket(secret, { player: 'ada', match: 'm1' }));
      const first = await new Promise((resolve) => { socket.onmessage = (event) => resolve(JSON.parse(event.data)); });
      console.log(first.t, first.you, first.scene);
      await server.stop();
    `)).toBe('welcome ada arena');
  });
});
