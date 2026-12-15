/**
 * Builds the compiled Poly Haven models the examples load:
 * `node scripts/buildModels.ts [--missing] [--quality all|default] [--jobs N] [--download-only] [ids...]`.
 *
 * `--quality default` (the default) builds each model at the yard's
 * default quality levels only, the files the scenes name and the
 * published site ships; `all` adds every other combination of levels,
 * which the dev server builds so the settings menu can switch to them
 * (see `outputsOf` in compileModel.ts).
 *
 * Neither the sources nor the compiled files are committed — a scan is
 * hundreds of megabytes and the repository is not where that belongs —
 * so this fetches what `fetchPolyHaven.ts` lists and compiles it with
 * `compileModel.ts`, each model in a process of its own (a tree needs a
 * few gigabytes while it is cut). The dev server runs it with `--missing`
 * at start, as it generates the renderer showcase's sprites, so a fresh
 * checkout builds the lot on first run.
 *
 * Two stages, overlapped. Downloads run two at a time — Poly Haven's CDN
 * is the limit there, not this machine — and a model is handed to the
 * compile pool the moment its files are on disk, so compiling starts
 * while the rest is still arriving. The pool is sized to the machine:
 * one job per core, but never more than memory allows, since a tree
 * being decimated holds a few gigabytes (`--jobs` or `M2D_BUILD_JOBS`
 * overrides). Nothing is downloaded twice — a file whose md5 matches is
 * kept — and nothing here deletes a source; the directory is the cache.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { availableParallelism, totalmem } from 'node:os';
import { encodeImages } from 'm2d-editor-host/pipeline/ktx2Pool.ts';
import { ASSETS, PIECES, HDRIS, TEXTURES, TEXTURE_MAPS, TEXTURE_DIR, fetchAsset, fetchHDRI, fetchTexture, texturePath, textureSourcePath, HDRI_DIR } from './fetchPolyHaven.ts';
import { OUT_DIR, FORMAT, QUALITY, PACK_MODELS, sourceOf, outputsOf, type QualitySet } from './compileModel.ts';

const args = process.argv.slice(2);
const missingOnly = args.includes('--missing');
const downloadOnly = args.includes('--download-only');
const jobsArg = args.indexOf('--jobs');
const qualityArg = args.indexOf('--quality');
const quality = (qualityArg >= 0 ? args[qualityArg + 1] : 'default') as QualitySet;
if (!['all', 'default'].includes(quality)) throw new Error(`--quality: all or default, not '${quality}'`);
// The values after `--jobs` and `--quality` are not ids; without the flag there is no such value.
const valueOf = (flag: number): number => flag >= 0 ? flag + 1 : -1;
const ids = args.filter((a, i) => !a.startsWith('--') && i !== valueOf(jobsArg) && i !== valueOf(qualityArg));

/** Downloads in flight at once: the CDN is the limit, two saturates it. */
const DOWNLOADS = 2;
/**
 * Bytes a compile may need, measured on the largest scan (a tree, with its
 * encoder threads): sizes the pool against RAM. Texture encoding is most
 * of a compile and now runs on threads inside it, so a few compiles at
 * once keep every core busy; more would only queue on the same cores.
 */
const COMPILE_BYTES = 3.5e9;
const JOBS = Math.max(1, Number(
  jobsArg >= 0 ? args[jobsArg + 1]
    : process.env.M2D_BUILD_JOBS
    ?? Math.min(4, availableParallelism(), Math.floor(totalmem() / COMPILE_BYTES))));
/** The cores shared out between the compiles, as each one's encoder threads; `M2D_ENCODE_THREADS` takes fewer. */
const ENCODE_THREADS = Math.max(1, Number(process.env.M2D_ENCODE_THREADS) || Math.ceil(availableParallelism() / JOBS));

// A compiled model from an older format (say, WebP textures before KTX2),
// or from other quality levels, exists but is stale; the stamp makes
// --missing rebuild the lot once.
const stampPath = resolve(OUT_DIR, '.format');
const STAMP = JSON.stringify({ format: FORMAT, quality: QUALITY });
const stale = !existsSync(stampPath) || readFileSync(stampPath, 'utf8').trim() !== STAMP;
// A stale set's other levels go with it: a build of the defaults alone
// would otherwise leave them on disk, older than the stamp it writes.
if (stale && !ids.length && !downloadOnly && existsSync(OUT_DIR)) {
  for (const entry of readdirSync(OUT_DIR, { withFileTypes: true })) {
    if (entry.isDirectory()) rmSync(resolve(OUT_DIR, entry.name), { recursive: true, force: true });
  }
}
/** Whether a model key has a file still to build at the levels asked for. */
const unbuilt = (id: string): boolean => outputsOf(id, quality).some((output) => !existsSync(output.to));
// Every model key the scenes name: a source compiled whole, or a piece
// cut from one (`PIECES`). The same kit may be wanted several times over;
// a kit no scene places whole (the fort, the fence, the pine pair) is
// downloaded for its pieces and never compiled whole, which is minutes
// and a hundred megabytes nothing loads.
const named = new Set<string>();
const SCENES_DIR = resolve(import.meta.dirname, '..', 'src', 'yard', 'scenes');
for (const file of readdirSync(SCENES_DIR).filter((f) => f.endsWith('.json'))) {
  for (const [, id] of readFileSync(resolve(SCENES_DIR, file), 'utf8').matchAll(/models\/ph\/([\w-]+)\.glb/g)) named.add(id!);
}
const wanted = (ids.length ? ids.filter((id) => !(id in HDRIS) && !(id in TEXTURES)) : [...Object.keys(ASSETS), ...Object.keys(PIECES), ...Object.keys(PACK_MODELS)].filter((id) => named.has(id)))
  .filter((id) => !missingOnly || stale || unbuilt(id));
/** The sources to download, each once however many pieces come out of it. */
const sources = [...new Set(wanted.map(sourceOf))];

// HDR panoramas: fetched, never compiled, so they are their own step
// and the models' format stamp does not cover them. Only when named —
// no example lights with one yet (the yard's sky is procedural so its
// dusk can move), and a fresh checkout should not pay for what it does
// not draw. `node scripts/buildModels.ts kloofendal_43d_clear_puresky`.
const hdris = ids.filter((id) => id in HDRIS);
for (const id of hdris) {
  const resolution = HDRIS[id]!;
  if (missingOnly && existsSync(resolve(HDRI_DIR, `${id}_${resolution}.hdr`))) continue;
  const { bytes, name, authors } = await fetchHDRI(id, resolution);
  console.log(`${id} (${name}, by ${authors.join(', ')}) at ${resolution}: ${(bytes / 1e6).toFixed(1)} MB`);
}

/** Run `work` over `items`, at most `limit` at a time, in order of arrival. */
async function pool<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const queue = [...items];
  const results: R[] = [];
  const runners = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) results.push(await work(queue.shift()!));
  });
  await Promise.all(runners);
  return results;
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;

/** One model through the compiler in its own process, as a promise. */
function compile(id: string): Promise<string> {
  return new Promise((done, fail) => {
    // A stale set is rebuilt whole; otherwise only the files not on disk.
    const only = missingOnly && !stale ? ['--missing'] : [];
    execFile(process.execPath, ['--max-old-space-size=4096', resolve(import.meta.dirname, 'compileModel.ts'), id, '--quality', quality, ...only],
      { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, M2D_ENCODE_THREADS: String(ENCODE_THREADS) } }, (error, stdout, stderr) => {
        if (error) {
          fail(new Error(`${id}: compile failed\n${stderr.split('\n').filter((l) => l && !/^(Slice|Mode|Encoding|Total slices|basis_compressor|Flipping|Processing)/.test(l)).slice(-12).join('\n')}`));
          return;
        }
        done(stdout.split('\n').find((l) => l.startsWith(`${id}:`))?.replace(`${id}: `, '') ?? 'compiled');
      });
  });
}

// Textures the lot maps onto its roads and buildings: each map fetched
// as a JPEG and encoded to KTX2 with the settings of the model slot it
// fills, so the GPU holds it block-compressed, a quarter of RGBA8.
// Never compiled otherwise, and built with --missing because a scene names them.
const textures = (ids.length ? ids.filter((id) => id in TEXTURES) : Object.keys(TEXTURES))
  .filter((id) => !missingOnly || TEXTURE_MAPS.some(([, suffix]) => !existsSync(texturePath(id, TEXTURES[id]!, suffix))));
const maps = textures.flatMap((id) => TEXTURE_MAPS.map((map) => ({ id, map, to: texturePath(id, TEXTURES[id]!, map[1]) })))
  .filter(({ to }) => !missingOnly || !existsSync(to));
for (const { id, map } of maps) {
  const { bytes, name, authors, fetched } = await fetchTexture(id, TEXTURES[id]!, map);
  if (fetched) console.log(`${id} ${map[1]} (${name}, by ${authors.join(', ')}) at ${TEXTURES[id]}: ${(bytes / 1e6).toFixed(1)} MB`);
}
if (maps.length && !downloadOnly) {
  const t0 = Date.now();
  const encoded = await encodeImages(maps.map(({ id, map }) => ({ image: new Uint8Array(readFileSync(textureSourcePath(id, TEXTURES[id]!, map[1]))), slot: map[2] })), { threads: ENCODE_THREADS });
  mkdirSync(TEXTURE_DIR, { recursive: true });
  maps.forEach(({ to }, i) => writeFileSync(to, encoded[i]!));
  console.log(`${maps.length} texture maps encoded to KTX2 in ${seconds(Date.now() - t0)} → ${TEXTURE_DIR}`);
}

if (!wanted.length) {
  if (!hdris.length && !textures.length) console.log('Models are up to date');
} else {
  const started = Date.now();
  console.log(`Building ${wanted.length} model${wanted.length === 1 ? '' : 's'}: downloading ${DOWNLOADS} at a time, compiling ${JOBS} at a time with ${ENCODE_THREADS} encoder threads each (${availableParallelism()} cores, ${(totalmem() / 1e9).toFixed(0)} GB).`);

  // The compile pool is fed as downloads land, so the two stages overlap.
  // Each download resolves into a job the pool picks up; the pool itself
  // is one promise chain per slot pulling from a shared queue.
  const ready: string[] = [];
  let downloadsLeft = wanted.length;
  const compiles: Promise<void>[] = [];
  const failures: Error[] = [];
  let compiling = 0;
  let wake: (() => void) | null = null;
  const kick = () => { wake?.(); wake = null; };

  const compiler = (async () => {
    if (downloadOnly) return;
    while (downloadsLeft > 0 || ready.length) {
      if (!ready.length || compiling >= JOBS) {
        await new Promise<void>((resolve) => { wake = resolve; });
        continue;
      }
      const id = ready.shift()!;
      compiling++;
      const t0 = Date.now();
      compiles.push(compile(id).then((line) => {
        console.log(`  compiled  ${id}: ${line} (${seconds(Date.now() - t0)})`);
      }, (error) => {
        failures.push(error);
        console.error(`  FAILED    ${error.message}`);
      }).finally(() => { compiling--; kick(); }));
    }
    await Promise.all(compiles);
  })();

  await pool(sources, DOWNLOADS, async (source) => {
    const yields = wanted.filter((id) => sourceOf(id) === source);
    // A pack is committed (see trimPacks.ts): nothing to fetch.
    if (source.startsWith('lolipop:')) {
      console.log(`  in repo   ${source}`);
      ready.push(...yields);
      downloadsLeft -= yields.length;
      kick();
      return;
    }
    const t0 = Date.now();
    const { bytes, name, fetched } = await fetchAsset(source, ASSETS[source] ?? '2k');
    console.log(`  ${fetched ? 'fetched   ' : 'on disk   '}${source} (${name}, ${(bytes / 1e6).toFixed(0)} MB${fetched ? `, ${seconds(Date.now() - t0)}` : ''})`);
    // Every model this source yields is ready to compile.
    for (const id of wanted) if (sourceOf(id) === source) { ready.push(id); downloadsLeft--; }
    kick();
  });
  await compiler;

  if (failures.length) {
    console.error(`${failures.length} of ${wanted.length} models failed; the format stamp was not written.`);
    process.exit(1);
  }
  console.log(`${wanted.length} models in ${seconds(Date.now() - started)} → ${OUT_DIR}`);
  // Stamped only when the whole set compiled in this format — a failed
  // run exits above, and a hand-picked subset proves nothing about the
  // models it left alone.
  if (!ids.length && !downloadOnly) {
    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(stampPath, `${STAMP}\n`);
  }
}
