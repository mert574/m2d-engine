import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { checkOut, copyBuiltAssets } from '../src/checkout.ts';

let repo: string;
let parent: string;
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repo, encoding: 'utf8' }).trim();

async function commit(files: Record<string, string>): Promise<string> {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(repo, path, '..'), { recursive: true });
    await writeFile(join(repo, path), text);
  }
  git('add', '.');
  git('commit', '-qm', 'change');
  return git('rev-parse', '--short', 'HEAD');
}

const LOCK = JSON.stringify({ name: 'game', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'game', version: '1.0.0' } } });

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'm2d-bench-repo-'));
  parent = join(repo, '.bench/checkouts');
  git('init', '-q');
  await commit({ 'package.json': '{"name":"game","version":"1.0.0"}', 'package-lock.json': LOCK, '.gitignore': '*.glb\n/.bench/\n', 'examples/src/main.js': 'old' });
});
afterEach(() => rm(repo, { recursive: true }));

it('holds the files of its commit, not the folder\'s', async () => {
  await commit({ 'examples/src/main.js': 'new' });
  await writeFile(join(repo, 'examples/src/main.js'), 'being edited');
  const { folder } = await checkOut(repo, 'HEAD~1', parent);
  expect(await readFile(join(folder, 'examples/src/main.js'), 'utf8')).toBe('old');
});

it('is kept for the next time', async () => {
  const { folder, commit: name } = await checkOut(repo, 'HEAD', parent);
  await writeFile(join(folder, 'kept'), '');
  expect(await checkOut(repo, 'HEAD', parent)).toEqual({ folder, commit: name });
  await access(join(folder, 'kept'));
});

it('takes the built files it lacks and keeps the ones it has', async () => {
  const { folder } = await checkOut(repo, 'HEAD', parent);
  await writeFile(join(repo, 'examples/src/fox.glb'), 'fox');
  await writeFile(join(repo, 'examples/src/tree.glb'), 'new tree');
  await writeFile(join(folder, 'examples/src/tree.glb'), 'its own tree');
  expect(await copyBuiltAssets(repo, folder)).toBe(1);
  expect(await readFile(join(folder, 'examples/src/fox.glb'), 'utf8')).toBe('fox');
  expect(await readFile(join(folder, 'examples/src/tree.glb'), 'utf8')).toBe('its own tree');
});

it('refuses a name that is no commit', async () => {
  await expect(checkOut(repo, 'nowhere', parent)).rejects.toThrow();
});
