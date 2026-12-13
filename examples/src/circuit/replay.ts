/**
 * Lap recording and replay — the determinism made visible.
 *
 * While you drive, the recorder stores one byte per tick: the six inputs
 * the car reads, as a bitmask. A replay rebuilds the round (same seed,
 * same spills, fresh props), installs those bytes as the engine's input
 * snapshot source and lets the simulation run. Nothing else is stored —
 * no positions, no physics — and the car retraces the lap exactly,
 * because the simulation is a function of its ticks and its inputs.
 *
 * The recorder also keeps a sparse trail of car positions purely as a
 * *witness*: the replay compares itself against them and reports whether
 * it matched to the bit. It always should; the readout exists so the
 * player can see that it did.
 *
 * Best rounds persist in localStorage as { seed, spills, inputs } — a few
 * kilobytes that will replay a lap driven in an earlier session.
 */
import type { InputSnapshot, M2D, SceneConfig } from 'm2d-engine';
import type { WorldConfig } from 'm2d-engine/schema';
import type { RaceCar, Spill } from './actors.ts';

/** Where the car was at a tick: the witness a replay is checked against. */
type Check = [x: number, y: number];

/** A round that can be driven again: its inputs, a byte a tick, and the oil it started with. */
export interface Recording {
  inputs: number[];
  checks: Check[];
  spills: Spill[];
  /** The id of the car that drove; the chosen one when there is none. */
  car?: string;
}

/** The best round on a circuit, with the lap in it that scored. */
export interface BestLap extends Recording {
  car: string;
  signature: string;
  lapTicks: number;
  lapStart: number;
  lapEnd: number;
  /** Ticks at each checkpoint. */
  splits: number[];
  /** Every pose of the round, flat: [x, y, angle, ...] per tick. */
  ghost: number[];
}

/** Run-length pairs: a byte, and how many times over. */
type Runs = Array<[byte: number, run: number]>;

/** A best as localStorage holds it. */
type StoredBest = Omit<BestLap, 'inputs'> & { version: number; inputs: Runs };

const BITS: Array<[code: string, bit: number]> = [
  ['ArrowUp', 1], ['ArrowDown', 2], ['ArrowLeft', 4], ['ArrowRight', 8], ['Space', 16]
];
const NITRO_BIT = 32;

/** One tick of input as a byte. Held keys, plus the nitro press edge. */
function encode(snapshot: InputSnapshot): number {
  let byte = 0;
  for (const [code, bit] of BITS) if (snapshot.isDown(code)) byte |= bit;
  if (snapshot.justPressed('KeyX')) byte |= NITRO_BIT;
  return byte;
}

/** A byte back into what the car's CarControl reads. */
function decode(byte: number): { down: string[]; pressed: string[] } {
  const down: string[] = [];
  for (const [code, bit] of BITS) if (byte & bit) down.push(code);
  const pressed: string[] = [];
  if (byte & NITRO_BIT) { pressed.push('KeyX'); down.push('KeyX'); }
  return { down, pressed };
}

/** Run-length encode [a, a, a, b] → [[a, 3], [b, 1]], for storage. */
export function rle(bytes: number[]): Runs {
  const out: Runs = [];
  for (const byte of bytes) {
    if (out.length && out[out.length - 1]![0] === byte) out[out.length - 1]![1]++;
    else out.push([byte, 1]);
  }
  return out;
}

export function unrle(pairs: Runs): number[] {
  const out: number[] = [];
  for (const [byte, run] of pairs) for (let i = 0; i < run; i++) out.push(byte);
  return out;
}

/** Records a round: inputs every tick, a position witness every 20th. */
export class Recorder {
  game: M2D;
  car: RaceCar;
  inputs: number[];
  checks: Check[];

  constructor(game: M2D, car: RaceCar) {
    this.game = game;
    this.car = car;
    this.inputs = [];
    this.checks = [];
  }

  tick(): void {
    this.inputs.push(encode(this.game.input.snapshot));
    if (this.inputs.length % 20 === 0) {
      const { x, y } = this.car.body.position;
      this.checks.push([x, y]);
    }
  }
}

/**
 * Feeds a recorded round back through the input seam, tick by tick, and
 * verifies the witness positions as it passes them.
 */
export class Player {
  game: M2D;
  inputs: number[];
  checks: Check[];
  /** The tick of the recording being driven. */
  at: number;
  /** Furthest the car has been from a witness position, px. */
  maxDeviation: number;
  car: RaceCar | null;

  constructor(game: M2D, inputs: number[], checks?: Check[]) {
    this.game = game;
    this.inputs = inputs;
    this.checks = checks ?? [];
    this.at = 0;
    this.maxDeviation = 0;
    this.car = null;
    game.input.setSnapshotSource(() => {
      const byte = this.inputs[this.at];
      return byte === undefined ? null : decode(byte);
    });
  }

  get done(): boolean {
    return this.at >= this.inputs.length;
  }

  /** Called once per tick, after the simulation ran it. */
  tick(): void {
    this.at++;
    if (this.car && this.at % 20 === 0) {
      const check = this.checks[this.at / 20 - 1];
      if (check) {
        const { x, y } = this.car.body.position;
        const deviation = Math.max(Math.abs(x - check[0]), Math.abs(y - check[1]));
        if (deviation > this.maxDeviation) this.maxDeviation = deviation;
      }
    }
  }

  /** The line the HUD prints when the replay ends. */
  get verdict(): string {
    if (this.checks.length === 0) return 'replay finished';
    return this.maxDeviation === 0
      ? 'replay matched the recording to the bit'
      : `replay diverged by ${this.maxDeviation.toFixed(3)} px`;
  }

  stop(): void {
    this.game.input.setSnapshotSource(null);
  }
}

const STORE_PREFIX = 'm2d-circuit:best:';

/**
 * Bumped by hand when how the game plays changes — the car's handling,
 * the surfaces, the barriers — so every stored best stops pretending its
 * inputs would still drive the same lap.
 */
const RULES_REVISION = 4;

/**
 * What a stored best was recorded against: the driving rules and the map.
 * Only what the simulation sees goes into the hash — the world, the
 * prefabs, the placed objects, the paths — so editing a light or the HUD
 * keeps the bests, and moving a cone does not.
 * @param config - The loaded scene config
 */
export function raceSignature(config: SceneConfig): string {
  const { width, height, gravity }: Partial<WorldConfig> = config.world ?? {};
  const map = JSON.stringify({
    world: { width, height, gravity },
    prefabs: config.prefabs,
    objects: (config.layers ?? []).map((layer) => layer.objects),
    paths: config.paths
  });
  let hash = 0x811c9dc5;
  for (let i = 0; i < map.length; i++) {
    hash = Math.imul(hash ^ map.charCodeAt(i), 0x01000193) >>> 0;
  }
  return `${RULES_REVISION}.${hash.toString(36)}`;
}

/**
 * The stored best round for a map: enough to show the ghost and to re-run
 * the entire round from inputs alone, in a later session.
 */
export function saveBest(mapName: string, best: BestLap): void {
  try {
    localStorage.setItem(STORE_PREFIX + mapName, JSON.stringify({
      version: 1,
      lapTicks: best.lapTicks,
      lapStart: best.lapStart,
      lapEnd: best.lapEnd,
      inputs: rle(best.inputs),
      checks: best.checks,
      splits: best.splits ?? [],
      spills: best.spills,
      car: best.car,
      signature: best.signature,
      // The ghost rounds to a tenth of a pixel: display precision, a
      // quarter of the storage.
      ghost: best.ghost.map((v) => Math.round(v * 10) / 10)
    }));
  } catch {
    // Storage full or blocked: the session best still works from memory.
  }
}

/**
 * The stored best round for `mapName`, or null. A best driven under other
 * rules is dropped, and with a `signature` so is one from another map —
 * and removed, so the menu stops showing a time nothing can replay.
 */
export function loadBest(mapName: string, signature?: string): BestLap | null {
  try {
    const raw = localStorage.getItem(STORE_PREFIX + mapName);
    if (!raw) return null;
    const data = JSON.parse(raw) as StoredBest;
    if (data.version !== 1) return null;
    const sameRules = data.signature?.startsWith(`${RULES_REVISION}.`);
    if (!sameRules || (signature && data.signature !== signature)) {
      localStorage.removeItem(STORE_PREFIX + mapName);
      return null;
    }
    return { ...data, inputs: unrle(data.inputs) };
  } catch {
    return null;
  }
}
