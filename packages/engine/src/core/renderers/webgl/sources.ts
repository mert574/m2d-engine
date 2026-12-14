import type { CounterId, Profiler, ZoneId } from '../../profiler/profiler.ts';

/**
 * What made the batch before it stop growing. A change of several things at
 * once is put down to the first that applies, in this order.
 */
export const BATCH_BREAKS = ['blend', 'drop shadow', 'gradient', 'texture', 'clip', 'buffer full', 'end of pass'] as const;
export type BatchBreak = typeof BATCH_BREAKS[number];

/** What the WebGL2 backend tells the profiler. Shared by everything in it that does timed work. */
export class WebGLSources {
  profiler!: Profiler;
  submitBatch!: ZoneId;
  rasterizeText!: ZoneId;
  composeWorld!: ZoneId;
  batchBreaks!: Record<BatchBreak, CounterId>;
  dropShadows!: CounterId;
  labels!: CounterId;
  shadowedLights!: CounterId;
  lightCasters!: CounterId;
  #bytesUploaded!: CounterId;

  constructor(profiler: Profiler) {
    this.attach(profiler);
  }

  attach(profiler: Profiler): void {
    this.profiler = profiler;
    this.submitBatch = profiler.zone('submit batch');
    this.rasterizeText = profiler.zone('rasterize text');
    this.composeWorld = profiler.zone('compose world');
    this.batchBreaks = profiler.countersFor(BATCH_BREAKS, (cause) => `batches ended: ${cause}`);
    this.dropShadows = profiler.counter('drop shadows');
    this.labels = profiler.counter('labels rasterized');
    this.shadowedLights = profiler.counter('shadowed lights');
    this.lightCasters = profiler.counter('light casters');
    this.#bytesUploaded = profiler.counter('bytes uploaded', { unit: 'bytes' });
  }

  uploaded(bytes: number): void {
    this.profiler.count(this.#bytesUploaded, bytes);
  }
}
