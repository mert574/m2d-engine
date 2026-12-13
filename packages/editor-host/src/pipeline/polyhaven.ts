/**
 * Poly Haven, as a library source: search its catalogue, fetch an asset's
 * files, read its credit.
 *
 * Every file is checked against the md5 the API publishes, and a file
 * already on disk with that checksum is kept, so a fetch is also a
 * resume. Poly Haven assets are CC0; the engine credits them anyway, by
 * id and author, as it credits everything.
 *
 * In the host because the editor's library panel searches and imports
 * through it; the examples' build scripts fetch the lot's set with it.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { request, bytes as fetchBytes } from './http.ts';

/** A file as the API lists it. */
interface RemoteFile {
  url: string;
  md5: string;
  size: number;
}

/** An asset's files: by the map or format, then the resolution, then the file format. */
type FilesByResolution = Record<string, Record<string, RemoteFile>>;
type AssetFiles = Record<string, FilesByResolution> & {
  /** The glTF itself, with the files it names beside it. */
  gltf?: Record<string, { gltf?: RemoteFile & { include: Record<string, RemoteFile> } }>;
};

/** What the API says of an asset. */
export interface AssetInfo {
  name: string;
  /** What each author did, by name. */
  authors: Record<string, string>;
  categories?: string[];
  tags?: string[];
  download_count?: number;
}

/** An asset as the editor shows it and credits it. */
export interface AssetCard {
  source: string;
  type: AssetType;
  id: string;
  name: string;
  authors: string[];
  categories: string[];
  thumbnail: string;
  license: string;
  page: string;
}

/** One map or panorama, fetched. */
export interface FetchedFile {
  /** How many files were fetched; one already there is not. */
  fetched: number;
  bytes: number;
  to: string;
  name: string;
  authors: string[];
}

export interface FetchedModel extends Omit<FetchedFile, 'to'> {
  /** The `.gltf` path. */
  gltf: string;
  /** The resolution fetched: the one asked for, or the nearest there is. */
  resolution: string;
}

export const SOURCE = 'polyhaven';
export const LICENSE = 'CC0';

const API = 'https://api.polyhaven.com';

const api = <T>(path: string): Promise<T> => request(`${API}${path}`, (response) => response.json() as Promise<T>, { what: `Poly Haven API ${path}` });

const filesOf = (id: string): Promise<AssetFiles> => api(`/files/${id}`);

const md5 = (buffer: Buffer): string => createHash('md5').update(buffer).digest('hex');

/** One file, checked; returns whether it was fetched (false: already there). */
export async function download(url: string, to: string, expectedMd5: string): Promise<boolean> {
  if (existsSync(to) && md5(readFileSync(to)) === expectedMd5) return false;
  // A whole body with the wrong sum is almost always the file having
  // changed upstream, so it is asked for once more and no more.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const bytes = Buffer.from(await fetchBytes(url));
    if (md5(bytes) === expectedMd5) {
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, bytes);
      return true;
    }
  }
  throw new Error(`${url}: checksum mismatch, twice`);
}

/** The library's types, as Poly Haven names them. */
export const TYPES = ['models', 'textures', 'hdris'] as const;
export type AssetType = (typeof TYPES)[number];

export const isAssetType = (type: string): type is AssetType => (TYPES as readonly string[]).includes(type);

const catalogues = new Map<AssetType, Promise<Record<string, AssetInfo>>>();

/** Every asset of a type, `{ id: record }`, fetched once per process. */
export async function catalogue(type: AssetType): Promise<Record<string, AssetInfo>> {
  let found = catalogues.get(type);
  if (!found) {
    found = api<Record<string, AssetInfo>>(`/assets?type=${type}`).catch((error: unknown) => {
      catalogues.delete(type);
      throw error;
    });
    catalogues.set(type, found);
  }
  return found;
}

/**
 * Search a type by words in the name, id, categories and tags; every word
 * must match. Results are the editor's cards: id, name, authors,
 * categories, a thumbnail URL, the licence and the page to credit.
 */
export async function search(type: string, query: string = '', limit: number = 60): Promise<AssetCard[]> {
  if (!isAssetType(type)) throw new Error(`Poly Haven: no asset type '${type}' (${TYPES.join(', ')})`);
  const all = await catalogue(type);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const results: Array<{ id: string; record: AssetInfo }> = [];
  for (const [id, record] of Object.entries(all)) {
    const haystack = [id, record.name, ...(record.categories ?? []), ...(record.tags ?? [])].join(' ').toLowerCase();
    if (!words.every((word) => haystack.includes(word))) continue;
    results.push({ id, record });
  }
  // Most downloaded first: the catalogue's own measure of a good asset.
  results.sort((a, b) => (b.record.download_count ?? 0) - (a.record.download_count ?? 0));
  return results.slice(0, limit).map(({ id, record }) => card(id, record, type));
}

function card(id: string, record: AssetInfo, type: AssetType): AssetCard {
  return {
    source: SOURCE,
    type,
    id,
    name: record.name ?? id,
    authors: Object.keys(record.authors ?? {}),
    categories: record.categories ?? [],
    thumbnail: `https://cdn.polyhaven.com/asset_img/thumbs/${id}.png?width=256&height=256`,
    license: LICENSE,
    page: `https://polyhaven.com/a/${id}`
  };
}

/** An asset's record: name, authors, categories, tags. */
export async function info(id: string): Promise<AssetInfo> {
  return api(`/info/${id}`);
}

/** The credit the project records for an asset. */
export async function credit(id: string, type: AssetType): Promise<AssetCard> {
  return card(id, await info(id), type);
}

/**
 * A model's glTF, its buffers and textures, into `dir`, plus the alpha and
 * opacity maps the API publishes as PNG (the compiler folds them into the
 * colour) and an `info.json` with the credit.
 */
export async function fetchModel(
  id: string, resolution: string, dir: string, onProgress: (done: number, total: number) => void = () => {}
): Promise<FetchedModel> {
  const files = await filesOf(id);
  const available = Object.keys(files.gltf ?? {});
  const at = files.gltf?.[resolution] ? resolution : available.includes('2k') ? '2k' : available[0];
  const entry = at === undefined ? undefined : files.gltf?.[at]?.gltf;
  if (at === undefined || !entry) throw new Error(`${id}: no glTF (have ${available.join(', ') || 'none'})`);
  const jobs: Array<{ file: RemoteFile; to: string }> = [{ file: entry, to: resolve(dir, `${id}.gltf`) }];
  for (const [relative, file] of Object.entries(entry.include)) jobs.push({ file, to: resolve(dir, relative) });
  for (const [key, byResolution] of Object.entries<FilesByResolution>(files)) {
    // `wire_alpha`, `Alpha`, `wire_opacity`: the API's keys vary in case and prefix.
    if (!/(^|_)(alpha|opacity)$/i.test(key)) continue;
    const png = byResolution[at]?.png ?? Object.values(byResolution)[0]?.png;
    if (png) jobs.push({ file: png, to: resolve(dir, 'textures', `${id}_${key.toLowerCase()}_${at}.png`) });
  }
  const total = jobs.reduce((sum, { file }) => sum + (file.size ?? 0), 0);
  let done = 0;
  let fetched = 0;
  for (const { file, to } of jobs) {
    if (await download(file.url, to, file.md5)) fetched++;
    done += file.size ?? 0;
    onProgress(done, total);
  }
  const record = await info(id);
  writeFileSync(resolve(dir, 'info.json'), JSON.stringify({
    id, resolution: at, name: record.name, authors: record.authors, categories: record.categories, tags: record.tags
  }, null, 2));
  return { gltf: resolve(dir, `${id}.gltf`), resolution: at, fetched, bytes: total, name: record.name, authors: Object.keys(record.authors ?? {}) };
}

/** A texture's colour map, one JPEG, to `to`. */
export async function fetchTexture(id: string, resolution: string, to: string, map: string = 'Diffuse'): Promise<FetchedFile> {
  const files = await filesOf(id);
  // `map` is the API's name for one of the texture's maps: `Diffuse`,
  // `nor_gl` (an OpenGL-convention normal map), `arm` (occlusion,
  // roughness and metal in red, green and blue, glTF's own layout).
  const entry = files[map]?.[resolution]?.jpg;
  if (!entry) throw new Error(`${id}: no ${map} JPEG at ${resolution} (have ${Object.keys(files[map] ?? {}).join(', ') || 'none'})`);
  const fetched = await download(entry.url, to, entry.md5) ? 1 : 0;
  const record = await info(id);
  return { fetched, bytes: entry.size, to, name: record.name, authors: Object.keys(record.authors ?? {}) };
}

/** An HDR panorama, one `.hdr`, to `to`. */
export async function fetchHDRI(id: string, resolution: string, to: string): Promise<FetchedFile> {
  const files = await filesOf(id);
  const entry = files.hdri?.[resolution]?.hdr;
  if (!entry) throw new Error(`${id}: no .hdr at ${resolution} (have ${Object.keys(files.hdri ?? {}).join(', ')})`);
  const fetched = await download(entry.url, to, entry.md5) ? 1 : 0;
  const record = await info(id);
  return { fetched, bytes: entry.size, to, name: record.name, authors: Object.keys(record.authors ?? {}) };
}
