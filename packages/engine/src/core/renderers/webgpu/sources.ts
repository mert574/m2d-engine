import type { Profiler, ZoneId } from '../../profiler/profiler.ts';

/** What the WebGPU renderer tells the profiler. */
export class WebGPUSources {
  profiler!: Profiler;
  planShadows!: ZoneId;
  upload!: ZoneId;
  layOutInstances!: ZoneId;
  encode!: ZoneId;
  submit!: ZoneId;

  constructor(profiler: Profiler) {
    this.attach(profiler);
  }

  attach(profiler: Profiler): void {
    this.profiler = profiler;
    this.planShadows = profiler.zone('plan shadows');
    this.upload = profiler.zone('upload');
    this.layOutInstances = profiler.zone('lay out instances');
    this.encode = profiler.zone('encode');
    this.submit = profiler.zone('submit');
  }
}
