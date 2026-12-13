/**
 * Seeds Ember Valley's painted-tile sheet and coin strip:
 * `node scripts/buildPlatformerArt.ts [--missing]`.
 *
 * Images are built, never committed (the repo ignores `*.png`), so a
 * fresh checkout needs `assets/tiles.png` and `assets/coin.png` for the
 * level the editor painted (E8). Like `seedScene.ts`, this **seeds**:
 * with `--missing` (how the dev server runs it) a file that exists is
 * left exactly as it is, so hand-swapped art survives — as long as it has
 * the shape the scene addresses: an 8x2 grid of 70px tiles, and a strip of
 * nine 32px coin frames that `spin` plays end to end. A file of another
 * shape is moved aside into the cache's `replaced/` and built again: a
 * strip of the wrong length plays the wrong frames.
 *
 * What it builds:
 * - `tiles.png` (560x140): twelve tiles of Kenney's **Platformer Art
 *   Deluxe** (CC0), composed onto the 8x2 grid the scene paints from.
 * - `coin.png` (288x32): MedicineStorm's **Spinning Gold Coin**
 *   (CC BY 3.0), its nine 32px frames in one strip at their own size.
 *
 * Both are fetched from OpenGameArt with pinned URLs into
 * `examples/assets-src/platformer/` (gitignored; the directory is the
 * cache). Credits: THIRD_PARTY_NOTICES.md at the repository root.
 */

import { existsSync } from 'node:fs';
import { mkdir, writeFile, readFile, rename } from 'node:fs/promises';
import { join, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unzipSync } from 'fflate';
import sharp from 'sharp';
import { bytes } from 'm2d-editor-host/pipeline/http.ts';

const here = dirname(fileURLToPath(import.meta.url));
const assets = join(here, '..', 'src', 'platformer', 'assets');
const cache = join(here, '..', 'assets-src', 'platformer');

const SOURCES = {
  deluxe: 'https://opengameart.org/sites/default/files/platformerGraphicsDeluxe_Updated.zip',
  coin: 'https://opengameart.org/sites/default/files/goldCoin.zip'
};

/** The 8x2 tile grid the scene's cells address, as Deluxe tile names. */
const TILES = [
  ['Tiles/grassLeft.png', 'Tiles/grassMid.png', 'Tiles/dirt.png', 'Tiles/grassMid.png', 'Tiles/grassMid.png', 'Tiles/grassRight.png', 'Tiles/grassCenter_rounded.png', 'Tiles/liquidWaterTop_mid.png'],
  ['Tiles/grass.png', 'Tiles/grassMid.png', 'Tiles/grassHalf.png', 'Tiles/dirtCenter.png', 'Tiles/stoneCenter.png', 'Tiles/fence.png', 'Tiles/signRight.png', 'Items/plant.png']
];

/** The grid of 70px tiles and the strip of coin frames the scene addresses. */
const TILE = 70;
const COIN = { size: 32, frames: 9 };
const SHAPES = {
  'tiles.png': { width: 8 * TILE, height: 2 * TILE },
  'coin.png': { width: COIN.frames * COIN.size, height: COIN.size }
};

type Sheet = keyof typeof SHAPES;

/** Whether `name` exists in the shape the scene addresses. */
async function fits(name: Sheet): Promise<boolean> {
  const file = join(assets, name);
  if (!existsSync(file)) return false;
  const { width, height } = await sharp(file).metadata();
  return width === SHAPES[name].width && height === SHAPES[name].height;
}

/** Keep a sheet of the wrong shape, out of the way, rather than delete it. */
async function moveAside(name: Sheet): Promise<void> {
  const file = join(assets, name);
  if (!existsSync(file)) return;
  const aside = join(cache, 'replaced', `${Date.now()}-${name}`);
  await mkdir(dirname(aside), { recursive: true });
  await rename(file, aside);
  console.log(`buildPlatformerArt: ${name} is not the shape the scene addresses; moved to ${aside}`);
}

/** Whether to build `name`: always without `--missing`, and with it when it is absent or misshapen. */
async function wanted(name: Sheet): Promise<boolean> {
  if (process.argv.includes('--missing') && await fits(name)) return false;
  await moveAside(name);
  return true;
}

const wantTiles = await wanted('tiles.png');
const wantCoin = await wanted('coin.png');
if (!wantTiles && !wantCoin) process.exit(0);

/** Writes a zip's files under `dir`, refusing an entry that names a path outside it. */
async function extract(zip: Uint8Array, dir: string): Promise<void> {
  const files = Object.entries(unzipSync(zip)).filter(([name]) => !name.endsWith('/'));
  for (const [name, data] of files) {
    const to = resolve(dir, name);
    if (!to.startsWith(resolve(dir) + sep)) throw new Error(`buildPlatformerArt: '${name}' leaves the archive`);
    await mkdir(dirname(to), { recursive: true });
    await writeFile(to, data);
  }
}

async function fetched(name: keyof typeof SOURCES, url: string): Promise<string> {
  const file = join(cache, `${name}.zip`);
  if (!existsSync(file)) {
    await mkdir(cache, { recursive: true });
    const zip = await bytes(url, { what: `fetching ${url}`, headers: { 'User-Agent': 'm2d-engine asset builder' } });
    await writeFile(file, Buffer.from(zip));
  }
  const dir = join(cache, name);
  if (!existsSync(dir)) {
    await extract(await readFile(file), dir);
  }
  return dir;
}

await mkdir(assets, { recursive: true });

if (wantTiles) {
  const dir = await fetched('deluxe', SOURCES.deluxe);
  const cells = await Promise.all(TILES.flat().map(async (name) => {
    const file = join(dir, name);
    if (!existsSync(file)) {
      console.warn(`buildPlatformerArt: no ${name} in the pack; its cell stays empty`);
      return null;
    }
    return sharp(await readFile(file))
      .resize(TILE, TILE, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png().toBuffer();
  }));
  await sharp({ create: { ...SHAPES['tiles.png'], channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite(cells.flatMap((buffer, i) => (buffer ? [{ input: buffer, left: (i % 8) * TILE, top: Math.floor(i / 8) * TILE }] : [])))
    .png().toFile(join(assets, 'tiles.png'));
  console.log('built src/platformer/assets/tiles.png');
}

if (wantCoin) {
  const dir = await fetched('coin', SOURCES.coin);
  const frames = await Promise.all(Array.from({ length: COIN.frames }, (_, i) =>
    sharp(join(dir, `goldCoin${i + 1}.png`)).resize(COIN.size, COIN.size).png().toBuffer()));
  await sharp({ create: { ...SHAPES['coin.png'], channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite(frames.map((buffer, i) => ({ input: buffer, left: i * COIN.size, top: 0 })))
    .png().toFile(join(assets, 'coin.png'));
  console.log('built src/platformer/assets/coin.png');
}
