/**
 * One KTX2 encoder on a thread of its own, for `ktx2Pool.ts`.
 *
 * Basis Universal's WebAssembly build is single-threaded and blocks while
 * it encodes, so a model's textures sharing one module encode one after
 * another however they are awaited. Each worker owns a module: N workers,
 * N textures at once.
 */
import { parentPort } from 'node:worker_threads';
import { encodeToKTX2 } from 'ktx2-encoder';
import sharp from 'sharp';

/** The encoder's settings, as plain data: they cross to the worker. */
export type EncodeOptions = Omit<NonNullable<Parameters<typeof encodeToKTX2>[1]>, 'imageDecoder'>;

export interface EncodeRequest {
  image: Uint8Array<ArrayBuffer>;
  options: EncodeOptions;
}

export type EncodeReply = { out: Uint8Array<ArrayBuffer> } | { error: string };

/** The encoder runs in Node, where it needs its images decoded for it. */
const imageDecoder = async (buffer: Uint8Array) => {
  const { data, info } = await sharp(buffer).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data: new Uint8Array(data), width: info.width, height: info.height };
};

const port = parentPort!;
const reply = (message: EncodeReply, transfer: ArrayBuffer[] = []): void => port.postMessage(message, transfer);

port.on('message', async ({ image, options }: EncodeRequest) => {
  try {
    const out = await encodeToKTX2(image, { ...options, imageDecoder }) as Uint8Array<ArrayBuffer>;
    reply({ out }, [out.buffer]);
  } catch (error) {
    reply({ error: (error as Error).message ?? String(error) });
  }
});
