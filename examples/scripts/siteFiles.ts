/**
 * The runtime files an example ships beside its page: those scene JSON
 * names by URL, which Vite cannot discover as imports.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { qualityVariants } from 'm2d-engine/quality';

const FOLDERS = ['assets', 'textures', 'models', 'sounds', 'music', 'library'];

/**
 * The folders an example's models are built into at quality levels other
 * than the defaults: the dev server's, which the site does not ship.
 */
function variantFolders(root: string): Set<string> {
  const projectFile = join(root, 'm2d.project.json');
  if (!existsSync(projectFile)) return new Set();
  const { quality } = JSON.parse(readFileSync(projectFile, 'utf8'));
  return new Set(qualityVariants(quality).flatMap((variant) => variant.folder ?? []));
}

function filesUnder(root: string, folder: string): string[] {
  if (!existsSync(join(root, folder))) return [];
  return readdirSync(join(root, folder), { recursive: true })
    .map((name) => `${folder}/${String(name).replaceAll('\\', '/')}`)
    .filter((file) => statSync(join(root, file)).isFile());
}

/** The files to ship, as paths relative to the example's folder `root`. */
export function siteFiles(root: string): string[] {
  const variants = variantFolders(root);
  // A library's raw downloads (`library/sources`) are the editor's, not the
  // game's. Of `scenes/` only the navmeshes: the bundle holds the JSON.
  return [
    ...FOLDERS.flatMap((folder) => filesUnder(root, folder))
      .filter((file) => !file.startsWith('library/sources/') && !file.split('/').some((part) => variants.has(part))),
    ...filesUnder(root, 'scenes').filter((file) => file.endsWith('.navmesh'))
  ];
}
