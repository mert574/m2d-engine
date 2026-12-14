import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { serveSite } from '../src/server.ts';
import type { SiteServer } from '../src/server.ts';

let folder: string;
let site: SiteServer;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'm2d-bench-test-'));
  for (const [path, text] of Object.entries({ 'built/yard/index.html': 'built', 'source/yard/index.html': 'source', 'source/yard/fox.glb': 'fox', 'secret': 'secret' })) {
    await mkdir(join(folder, path, '..'), { recursive: true });
    await writeFile(join(folder, path), text);
  }
  site = await serveSite([join(folder, 'built'), join(folder, 'source')]);
});
afterEach(async () => {
  await site.close();
  await rm(folder, { recursive: true });
});

it('serves the built file first and the source file where nothing was built', async () => {
  expect(await (await fetch(`${site.url}/yard/`)).text()).toBe('built');
  expect(await (await fetch(`${site.url}/yard/fox.glb`)).text()).toBe('fox');
  expect(site.missing.size).toBe(0);
});

it('isolates the page, for the fine clock', async () => {
  const { headers } = await fetch(`${site.url}/yard/`);
  expect(headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
  expect(headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
});

it('names what was missing, but not the icon a browser asks for by itself', async () => {
  expect((await fetch(`${site.url}/yard/tree.glb`)).status).toBe(404);
  await fetch(`${site.url}/favicon.ico`);
  expect([...site.missing]).toEqual(['/yard/tree.glb']);
});

it('serves nothing outside its folders', async () => {
  const status = await new Promise((resolve) => get(`${site.url}/%2e%2e%2fsecret`, (response) => resolve(response.resume().statusCode)));
  expect(status).toBe(404);
});
