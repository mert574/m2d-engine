/**
 * Writes the committed copies of LOLIPOP's packs: `node scripts/trimPacks.ts`.
 *
 * Sketchfab downloads need an account, so CI cannot fetch the packs the way
 * it fetches Poly Haven's. The repository holds a trimmed copy of each
 * instead (`examples/sources/lolipop/<pack>.glb`), which the model compiler
 * reads: only the models `PACK_MODELS` names, with their textures at no more
 * than the 2048 px the compiler keeps for a tree and stored as WebP. The
 * compiler encodes them to KTX2 again, so the WebP's loss is the only change.
 * Colour maps are lossy, at quality 80; normal and metallic-roughness maps
 * near-lossless, because lossy WebP halves the colour resolution, which is
 * where a normal map keeps its direction: at any quality it came back at
 * 23 dB, near-lossless at 41 or better.
 *
 * Run it after changing `PACK_MODELS`, with each pack downloaded as glTF
 * from its page (`PACKS`) and unzipped into `assets-src/lolipop/<pack>/pack/`.
 */
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, type Specular } from '@gltf-transform/extensions';
import { dedup, prune, textureCompress } from '@gltf-transform/functions';
import sharp from 'sharp';
import { PACKS, PACK_DIR, PACK_MODELS, packSource, type Pack } from './compileModel.ts';

/** The largest side a tree's texture keeps in the compiler (`TEXTURE_SIZE`); a larger source adds nothing. */
const SIDE = 2048;
/** sharp's default, for colour maps. */
const QUALITY = 80;
/** libwebp's near-lossless level for the other maps: 50 keeps them at 41 dB or better, at two thirds of the bytes of its default 80. */
const NEAR_LOSSLESS = 50;

const io = new NodeIO().registerExtensions(ALL_EXTENSIONS);

for (const pack of Object.keys(PACKS) as Pack[]) {
  const download = resolve(PACK_DIR, pack, 'pack', 'scene.gltf');
  if (!existsSync(download)) throw new Error(`${pack}: download ${PACKS[pack].url} as glTF and unzip it into ${dirname(download)}`);
  const doc = await io.read(download);
  const keep = new Set(Object.values(PACK_MODELS).filter((model) => model.pack === pack).map((model) => model.node));
  const models = doc.getRoot().listNodes().filter((node) => node.getParentNode()?.getName() === 'RootNode');
  for (const node of models) if (!keep.has(node.getName())) node.dispose();
  const missing = [...keep].filter((name) => !models.some((node) => node.getName() === name));
  if (missing.length) throw new Error(`${pack}: no model named ${missing.join(', ')}`);
  // The compiler drops specular maps (it reads the factor alone); they need not be stored.
  for (const material of doc.getRoot().listMaterials()) material.getExtension<Specular>('KHR_materials_specular')?.setSpecularTexture(null).setSpecularColorTexture(null);
  await doc.transform(
    prune(),
    dedup(),
    textureCompress({ encoder: sharp, targetFormat: 'webp', nearLossless: true, quality: NEAR_LOSSLESS, resize: [SIDE, SIDE], slots: /^(normalTexture|metallicRoughnessTexture)$/ }),
    textureCompress({ encoder: sharp, targetFormat: 'webp', quality: QUALITY, resize: [SIDE, SIDE], slots: /^baseColorTexture$/ })
  );
  const left = doc.getRoot().listTextures().filter((texture) => texture.getMimeType() !== 'image/webp');
  if (left.length) throw new Error(`${pack}: ${left.length} texture(s) in a slot this does not encode`);
  const to = packSource(pack);
  mkdirSync(dirname(to), { recursive: true });
  await io.write(to, doc);
  console.log(`${pack}: ${keep.size} models, ${(statSync(to).size / 1e6).toFixed(1)} MB → ${to}`);
}
