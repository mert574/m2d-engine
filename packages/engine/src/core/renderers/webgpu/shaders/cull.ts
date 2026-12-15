import { MAX_CULL_PASSES } from './constants.ts';
import { COMMON } from './chunks/frame.ts';

/**
 * Frustum culling on the GPU, for every pass at once. One invocation per
 * instance: find its group (binary search over the group starts), then
 * for each pass whose six planes it is inside — the camera's for pass 0,
 * a shadow map's after — take a slot from that pass and group's indirect
 * instance count and write the instance's index into the remap list
 * there. The draws read the counts; the vertex shaders read the remap. A
 * non-caster skips the shadow passes.
 */
export const CULL_SHADER = /* wgsl */ `
${COMMON}

struct CullParams {
  // x pass count, y instance count, z group count, w the index of the
  // first shadow pass (every pass before it is a camera view).
  counts: vec4u,
  planes: array<vec4f, ${MAX_CULL_PASSES * 6}>,
  // Per pass, four to a vector: one over a sun cascade's half-width, or 0
  // for a pass that takes the camera's level of detail.
  detail: array<vec4f, ${Math.ceil(MAX_CULL_PASSES / 4)}>,
  // x: how long a camera view takes to cross-fade an instance to the
  // level it has crossed into, in seconds; 0 switches at once.
  // y: a debug scale on every switch distance (lodDistance), 1 as built.
  // z: the frame's time, in seconds.
  fade: vec4f,
};

struct DrawArgs {
  indexCount: u32,
  instanceCount: atomic<u32>,
  firstIndex: u32,
  baseVertex: i32,
  firstInstance: u32,
};

@group(1) @binding(0) var<uniform> cull: CullParams;
@group(1) @binding(1) var<storage, read> groupStarts: array<u32>;
@group(1) @binding(2) var<storage, read_write> args: array<DrawArgs>;
@group(1) @binding(3) var<storage, read_write> remapOut: array<u32>;
// Per group: the screen coverage (fraction of the view's height) an
// instance must be within [x, y) of to be drawn at this level of detail.
@group(1) @binding(4) var<storage, read> groupLod: array<vec2f>;
// Per camera view and instance: x whether it was in its group's level
// range (2) or not (1), or 0 when unknown; y when that last changed, the
// bits of an f32 in seconds.
@group(1) @binding(5) var<storage, read_write> fadeState: array<vec2u>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  let total = cull.counts.y;
  if (i >= total) { return; }
  let inst = instances[i];
  let b = inst.bounds;
  // The group whose range holds i: groupStarts is ascending, with a
  // sentinel equal to total after the last group.
  var lo = 0u;
  var hi = cull.counts.z;
  while (hi - lo > 1u) {
    let mid = (lo + hi) / 2u;
    if (groupStarts[mid] <= i) { lo = mid; } else { hi = mid; }
  }
  let g = lo;
  // Level of detail: how much of the screen's height the sphere covers,
  // from the camera. A sun cascade takes no finer a level than the share
  // of its map the sphere covers, so a wide one casts close casters coarse.
  let range = groupLod[g];
  let distance = max(length(b.xyz - frame.camera.xyz), 1e-3);
  let coverage = b.w / (distance * frame.lens.y) * cull.fade.y;
  let fading = cull.fade.x;
  // Below its range at every pass, with nothing to fade out.
  if (coverage < range.x && fading <= 0.0) { return; }
  let passes = cull.counts.x;
  for (var p = 0u; p < passes; p++) {
    // A shadow pass sees only casters; every camera view sees everything.
    let view = p < cull.counts.w;
    if (!view && inst.skin.w < 0.5) { continue; }
    let detail = cull.detail[p / 4u][p % 4u];
    let level = select(coverage, min(coverage, b.w * detail), detail > 0.0);
    // A camera view fades an instance in, or out, over fade.x seconds
    // from the moment it crosses into or out of its range, in the view's
    // fading slot (after every pass's own), with how far the fade has got;
    // a shadow map switches at once.
    let inRange = level >= range.x && level < range.y;
    var out = p;
    var fade = 0u;
    // A group of one level never crosses into or out of it.
    let oneLevel = range.x <= 0.0 && range.y >= 3e38;
    if (view && fading > 0.0 && !oneLevel) {
      let t = fadeProgress(p * total + i, inRange, fading);
      if (t >= 1.0) {
        if (!inRange) { continue; }
      } else {
        out = passes + p;
        fade = select(0u, 0x80u, inRange) | u32(t * 127.0);
      }
    } else if (!inRange) { continue; }
    var inside = true;
    for (var k = 0u; k < 6u; k++) {
      let plane = cull.planes[p * 6u + k];
      if (dot(plane.xyz, b.xyz) + plane.w < -b.w) { inside = false; break; }
    }
    if (!inside) { continue; }
    let slot = atomicAdd(&args[out * cull.counts.z + g].instanceCount, 1u);
    remapOut[out * total + groupStarts[g] + slot] = i | (fade << 24u);
  }
}

// How far an instance's fade into or out of its range has got, 0 to 1,
// keeping its state. One that turns back before its fade is done starts
// back from where it had got to, so the two levels never jump.
fn fadeProgress(at: u32, inRange: bool, seconds: f32) -> f32 {
  let now = cull.fade.z;
  let state = fadeState[at];
  let side = select(1u, 2u, inRange);
  var start = bitcast<f32>(state.y);
  if (state.x == 0u) {
    // First seen: long settled. now - seconds could round to a hair short of done.
    start = -1e30;
  } else if (state.x != side) {
    start = now - max(seconds - (now - start), 0.0);
  }
  if (state.x != side) { fadeState[at] = vec2u(side, bitcast<u32>(start)); }
  return clamp((now - start) / seconds, 0.0, 1.0);
}
`;
