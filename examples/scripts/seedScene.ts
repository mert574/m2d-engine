import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { relative } from 'node:path';
import type { ObjectConfig } from 'm2d-engine/schema';

/**
 * A scene builder is a seed. It lays a scene out by rules once — hundreds
 * of placed things are easier to describe than to type — and from then on
 * the JSON is the scene: the editor edits it, a person edits it, a save
 * diffs against it. Rerunning a builder over that file would throw the
 * edits away, so a builder writes only a scene that is not there.
 *
 *   node scripts/buildLotScene.ts            # refuses if lot.json exists
 *   node scripts/buildLotScene.ts --missing  # the dev server at boot: quiet
 *   node scripts/buildLotScene.ts --force    # rebuild, discarding edits
 *
 * Call before doing any work; returns the path to write, or exits. With
 * `skip`, a scene that exists returns null instead.
 *
 * @param url - The scene file, relative to the calling script
 */
export function seedTarget(url: URL): string;
export function seedTarget(url: URL, options: { skip: true }): string | null;
export function seedTarget(url: URL, { skip = false }: { skip?: boolean } = {}): string | null {
  const path = fileURLToPath(url);
  if (!existsSync(path) || process.argv.includes('--force')) return path;
  // A builder of several scenes seeds the ones that are missing and passes the rest by.
  if (skip) return null;
  if (!process.argv.includes('--missing')) {
    console.log(`${relative(process.cwd(), path)} exists, and it is the editor's now: this script only seeds it. ` +
      'Pass --force to rebuild it from the script, discarding every edit made since.');
  }
  process.exit(0);
}

/** An object as a scene file may write it: without a size, it takes the default. */
export type PlacedObject = Omit<ObjectConfig, 'width' | 'height'> & { width?: number; height?: number };

type Placement = Partial<Omit<PlacedObject, 'id' | 'prefab' | 'x' | 'y' | 'width' | 'height' | 'properties'>>;

/** Places one object; see `placer`. */
export type Place = (
  prefab: string, x: number, y: number, width?: number, height?: number, properties?: Record<string, unknown>, extra?: Placement
) => void;

/**
 * A list of placed objects for a builder to fill: `add(prefab, x, y,
 * width, height, properties, extra)` rounds the placement and gives each
 * object a stable id, readable in a diff — the prefab and its ordinal
 * (`hedge-42`), in the order placed. `extra` carries the object's own
 * fields beside its placement: `angle`, `constraints`, `zIndex`.
 */
export function placer(): { objects: PlacedObject[]; add: Place } {
  const objects: PlacedObject[] = [];
  const counts = new Map<string, number>();
  const add: Place = (prefab, x, y, width, height, properties, extra) => {
    const n = (counts.get(prefab) ?? 0) + 1;
    counts.set(prefab, n);
    const object: PlacedObject = { id: `${prefab}-${n}`, prefab, x: Math.round(x), y: Math.round(y) };
    if (width !== undefined) { object.width = Math.round(width); object.height = Math.round(height!); }
    Object.assign(object, extra);
    if (properties) object.properties = properties;
    objects.push(object);
  };
  return { objects, add };
}
