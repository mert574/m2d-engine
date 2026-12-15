import { describe, it, expect } from 'vitest';
import sharp from 'sharp';
import { encodeImages } from '../src/pipeline/ktx2Pool.ts';

const IDENTIFIER = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];
const MODEL = { 163: 'ETC1S', 166: 'UASTC' } as Record<number, string>;
const TRANSFER = { 1: 'linear', 2: 'sRGB' } as Record<number, string>;

/** What a KTX2 file says of itself: its data format descriptor's colour model and transfer function, and its levels. */
function describeKTX2(file: Uint8Array) {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  expect([...file.subarray(0, 12)]).toEqual(IDENTIFIER);
  // After the descriptor's total size and its block header: colour model, primaries, transfer.
  const block = view.getUint32(48, true) + 4 + 8;
  return { model: MODEL[file[block]!], transfer: TRANSFER[file[block + 2]!], levels: view.getUint32(40, true), width: view.getUint32(20, true) };
}

describe('encoding a scene\'s surface maps to KTX2', () => {
  it('encodes each map with its slot\'s settings: colour in sRGB, the rest linear, each with its mips', async () => {
    const image = new Uint8Array(await sharp({ create: { width: 64, height: 64, channels: 3, background: '#80a060' } }).jpeg().toBuffer());
    const [colour, normal, arm] = await encodeImages([
      { image, slot: 'baseColorTexture' }, { image, slot: 'normalTexture' }, { image, slot: 'metallicRoughnessTexture' }
    ], { threads: 2 });
    expect(describeKTX2(colour!)).toEqual({ model: 'ETC1S', transfer: 'sRGB', levels: 7, width: 64 });
    expect(describeKTX2(normal!)).toEqual({ model: 'UASTC', transfer: 'linear', levels: 7, width: 64 });
    expect(describeKTX2(arm!)).toEqual({ model: 'UASTC', transfer: 'linear', levels: 7, width: 64 });
  });

  it('refuses a slot it has no settings for', async () => {
    await expect(encodeImages([{ image: new Uint8Array(4), slot: 'albedo' }])).rejects.toThrow('no KTX2 settings for the slot \'albedo\'');
  });
});
