/**
 * Encodes a document's textures to KTX2 on a pool of worker threads.
 *
 * This replaces three passes of `ktx2-encoder`'s glTF-Transform plugin.
 * The plugin starts every texture at once but hands them all to one
 * WebAssembly encoder, which is single-threaded and blocks, so they ran
 * one after another: on a tree, 47 of a 51-second compile was nine
 * textures encoded in a row on one core. Here each worker owns an
 * encoder and the textures spread across them.
 *
 * The settings by slot are the plugin passes' own, in the order those
 * passes claimed a texture: a normal map first, then roughness and
 * occlusion, then colour.
 */
import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { Document } from '@gltf-transform/core';
import { KHRTextureBasisu } from '@gltf-transform/extensions';
import type { Texture, Transform } from '@gltf-transform/core';
import type { EncodeOptions, EncodeReply, EncodeRequest } from './ktx2Worker.ts';

/**
 * How a texture in each slot is encoded. UASTC's quality level is its
 * encoder effort: on a 3072 normal map level 2 takes 46 s, level 1 13 s
 * and level 0 3 s, for the same bytes and an error under what a block
 * format already costs. Normals get level 1, since a normal map shows
 * banding first; roughness and occlusion, never seen directly, level 0;
 * colour is ETC1S, whose quality 192 is where its artefacts stop showing
 * on photographed surfaces.
 */
const SLOT_OPTIONS: Array<[slot: RegExp, options: EncodeOptions]> = [
  [/normalTexture/, { generateMipmap: true, isUASTC: true, uastcLDRQualityLevel: 1, needSupercompression: true, isNormalMap: true, isPerceptual: false, isSetKTX2SRGBTransferFunc: false }],
  [/metallicRoughnessTexture|occlusionTexture/, { generateMipmap: true, isUASTC: true, uastcLDRQualityLevel: 0, needSupercompression: true, isPerceptual: false, isSetKTX2SRGBTransferFunc: false }],
  [/baseColorTexture|emissiveTexture/, { generateMipmap: true, isUASTC: false, qualityLevel: 192, isPerceptual: true, isSetKTX2SRGBTransferFunc: true }]
];

/**
 * Encoder threads per compile. One per core by default; `buildModels.mjs`,
 * which runs several compiles at once, divides the cores between them
 * through `M2D_ENCODE_THREADS` so the machine is not oversubscribed.
 */
export function encodeThreads(): number {
  const set = Number(process.env.M2D_ENCODE_THREADS);
  return Math.max(1, Number.isFinite(set) && set > 0 ? set : availableParallelism());
}

const slotsOf = (texture: Texture): string[] => {
  const root = Document.fromGraph(texture.getGraph())!.getRoot();
  return texture.getGraph().listParentEdges(texture).filter((edge) => edge.getParent() !== root).map((edge) => edge.getName());
};

/** One image through one worker. */
function encode(worker: Worker, request: EncodeRequest): Promise<Uint8Array<ArrayBuffer>> {
  return new Promise((resolve, reject) => {
    const done = (reply: EncodeReply) => {
      worker.off('error', fail);
      if ('error' in reply) reject(new Error(reply.error));
      else resolve(reply.out);
    };
    const fail = (error: Error) => { worker.off('message', done); reject(error); };
    worker.once('message', done);
    worker.once('error', fail);
    worker.postMessage(request);
  });
}

interface EncodeJob extends EncodeRequest {
  texture: Texture;
  /** What the cache knows the encode by: the image and the settings. */
  key: string;
}

/** Every PNG, JPEG or WebP texture in a slot the encoder has settings for. */
function jobsOf(document: Document): EncodeJob[] {
  const jobs: EncodeJob[] = [];
  for (const texture of document.getRoot().listTextures()) {
    const image = texture.getImage();
    if (!image || !/^image\/(png|jpeg|webp)$/.test(texture.getMimeType())) continue;
    const slots = slotsOf(texture);
    const options = SLOT_OPTIONS.find(([slot]) => slots.some((name) => slot.test(name)))?.[1];
    if (!options) continue;
    const key = `${createHash('sha1').update(image).digest('hex')}:${JSON.stringify(options)}`;
    jobs.push({ texture, image, options, key });
  }
  return jobs;
}

export interface Ktx2ParallelOptions {
  threads?: number;
  /**
   * Encodes by input and settings, shared between documents: the files one
   * source is built into at several sizes share a texture wherever two
   * sizes cap it the same, and it is encoded once.
   */
  cache?: Map<string, Uint8Array<ArrayBuffer>> | null;
}

/** A glTF-Transform transform: every PNG, JPEG or WebP texture in a known slot becomes KTX2. */
export function ktx2Parallel({ threads = encodeThreads(), cache = null }: Ktx2ParallelOptions = {}): Transform {
  const transform = async (document: Document): Promise<void> => {
    const jobs = jobsOf(document);
    if (!jobs.length) return;
    const waiting: EncodeJob[] = [];
    for (const job of jobs) {
      const known = cache?.get(job.key);
      if (known) job.texture.setImage(known).setMimeType('image/ktx2');
      else waiting.push(job);
    }
    // Largest first, so the long encodes start at once and the small ones fill in.
    waiting.sort((a, b) => b.image.byteLength - a.image.byteLength);
    const workers = Array.from({ length: Math.min(threads, waiting.length) }, () => new Worker(new URL('./ktx2Worker.ts', import.meta.url)));
    try {
      await Promise.all(workers.map(async (worker) => {
        for (let job = waiting.shift(); job; job = waiting.shift()) {
          const out = await encode(worker, { image: job.image, options: job.options });
          job.texture.setImage(out).setMimeType('image/ktx2');
          cache?.set(job.key, out);
        }
      }));
    } finally {
      await Promise.all(workers.map((worker) => worker.terminate()));
    }
    document.createExtension(KHRTextureBasisu).setRequired(true);
  };
  Object.defineProperty(transform, 'name', { value: 'ktx2Parallel' });
  return transform;
}
