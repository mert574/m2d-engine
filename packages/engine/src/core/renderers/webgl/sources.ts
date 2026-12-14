import type { Profiler, ZoneId } from '../../profiler/profiler.ts';

/** What the WebGL2 backend tells the profiler. Shared by everything in it that does timed work. */
export class WebGLSources {
  profiler!: Profiler;
  submitBatch!: ZoneId;
  rasterizeText!: ZoneId;
  composeWorld!: ZoneId;

  constructor(profiler: Profiler) {
    this.attach(profiler);
  }

  attach(profiler: Profiler): void {
    this.profiler = profiler;
    this.submitBatch = profiler.zone('submit batch');
    this.rasterizeText = profiler.zone('rasterize text');
    this.composeWorld = profiler.zone('compose world');
  }
}
