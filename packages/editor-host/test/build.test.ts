import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Assets } from '../src/assets.ts';
import { buildProject } from '../src/build.ts';
import { Project } from '../src/project.ts';
import { createProject } from '../src/templates.ts';

describe('a built template', () => {
  // The page's entry awaits `bootProject`, so a chunk the boot loads that
  // imports the entry back waits for it forever, and the game never starts.
  it.each(['2d', '3d'])('%s loads nothing that waits for its own entry', async (template) => {
    const folder = await mkdtemp(join(tmpdir(), 'm2d-build-'));
    try {
      const { root } = await createProject(join(folder, 'game'), template);
      const project = new Project(root);
      await buildProject(project, new Assets(project));

      const page = await readFile(join(root, 'dist/index.html'), 'utf8');
      const entry = page.match(/<script[^>]+src="\.\/assets\/([^"]+)"/)![1]!;
      const chunks = (await readdir(join(root, 'dist/assets'))).filter((file) => file.endsWith('.js') && file !== entry);
      const waiting: string[] = [];
      for (const chunk of chunks) {
        if ((await readFile(join(root, 'dist/assets', chunk), 'utf8')).includes(`./${entry}`)) waiting.push(chunk);
      }
      expect(chunks).not.toHaveLength(0);
      expect(waiting).toEqual([]);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }, 120_000);
});
