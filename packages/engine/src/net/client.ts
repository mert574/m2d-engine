/**
 * A game as a client of an `m2d-server` match.
 *
 *   const net = await NetClient.connect(game, { url, ticket, schema: INPUT });
 *
 * Connecting turns the game into a replica (`game.replica`): it loads the
 * match's scene from its own scene module, checks that it built the same
 * entities the server did, and from then on shows what the server sends
 * instead of simulating. Each tick it encodes the local input snapshot as
 * a message for the server tick it should arrive in time for, and
 * `game.players.local.send(name, args)` goes to the server and resolves
 * with the server's answer. Events the server's simulation raises for this
 * player reach `game.players.local.on(name, ...)` listeners.
 *
 * Remote entities are drawn between the server's states, a little behind
 * the newest one, by the `ReplicaView` (see net/interpolation.ts). The
 * player's own avatar is run here, on the tick its input is sent, and
 * corrected against the server's answer (see net/prediction.ts).
 *
 * ## Messages
 *
 * To the server: `{ t: 'in', m: <input message> }` per tick,
 * `{ t: 'do', m: { seq, name, args } }` per intent and `{ t: 'ping', m: ms }`
 * every second. From it: `welcome` once, `state` (see net/replication.ts),
 * `pong` and `bye` with a reason before the server closes.
 *
 * ## Watching it work
 *
 * `net_log` decides how much reaches the developer console: `0` nothing,
 * `1` the connection's life (joining, joined, a scene change, the close and
 * its reason), `2` adds what changes tick to tick — every lead adjustment
 * with the margin that caused it, every correction with its size, and a
 * summary of rates once a second. `stats` carries the live numbers for the
 * readout and the `net` command.
 */

import { applyState } from './replication.ts';
import type { StateMessage } from './replication.ts';
import { ReplicaView } from './interpolation.ts';
import { Predictor } from './prediction.ts';
import { InputSnapshot } from '../core/input/snapshot.ts';
import type { InputSchema } from './input.ts';
import type { IntentAnswer } from './intents.ts';
import type { M2D } from '../core/m2d.ts';
import type { Entity } from '../core/entity.ts';

/** What a client needs of a socket: a browser WebSocket or a Node one. */
export interface ClientSocket {
  readonly readyState: number;
  send(text: string): void;
  close(code?: number, reason?: string): void;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

/** The welcome a server sends once per scene. */
interface Welcome {
  t: 'welcome';
  you: string;
  tick: number;
  tickRate: number;
  sendEvery?: number;
  /** Null from a match that has entered no scene, which a client refuses. */
  scene: string | null;
  /** A hash of the scene the server built; see `M2D.markSceneBuilt`. */
  signature: number;
  full: StateMessage;
  /** The server sends its ticks' profile to a client that asks (`NetClient.watchServer`). */
  debug?: boolean;
}

/** One server tick, as a client is told it. */
export interface ServerTick {
  /** The worker's time on it. */
  ms: number;
  /** How long after its time it began. */
  late: number;
  /** Its top-level zones' times, by name. */
  zones: Record<string, number>;
}

/** What a server with `debug` on sends a watching client, about twice a second. */
export interface ServerDebugMessage {
  /** The ticks since the last message, oldest first. */
  ticks: ServerTick[];
  /** What `profileReport` says of those ticks. */
  report: string[];
}

/** Anything the server sends, by its `t`. */
export type ServerMessage =
  | Welcome
  | ({ t: 'state' } & StateMessage)
  | { t: 'pong'; m?: unknown }
  | ({ t: 'debug' } & ServerDebugMessage)
  | { t: 'bye'; reason?: unknown };
/** The live numbers for the readout, the `net` command and the log. */
export interface NetStats {
  bytesIn: number; bytesOut: number; messagesIn: number; messagesOut: number;
  /** Bytes per second, averaged over the last second. */
  inRate: number; outRate: number;
  corrections: number; hidden: number;
}

/** What this client knows of the server's ticks; see `NetClient.watchServer`. */
export interface ServerProfile {
  /** The server sends its profile: its `debug` is on. */
  offered: boolean;
  /** This client asked for it. */
  watching: boolean;
  /** The last ticks told, oldest first. */
  ticks: ServerTick[];
  /** What the server said of the ticks in its last message. */
  report: string[];
}

/** Server ticks a client keeps for the graph. */
const SERVER_TICKS_KEPT = 150;

/** Ticks of input sent ahead of the server's estimated clock. */
const DEFAULT_LEAD = 2;
/** A gap longer than this is not filled in tick by tick. */
const MAX_FILL = 8;
/**
 * Bounds on the lead the client steers (see `#steerLead`). Wide, because
 * the lead absorbs whatever the round-trip estimate gets wrong as well as
 * the jitter around it; the loop settles it wherever the measured margin
 * comes out right, which is usually a handful of ticks.
 */
const MIN_LEAD = -30;
const MAX_LEAD = 120;
/** Ticks of margin the client aims to keep: enough for a little jitter, no more. */
const TARGET_MARGIN = 2;
/** Margin above the target that is pure delay, trimmed after a calm stretch. */
const SLACK = 2;
/** Reports in a row with margin to spare before the lead is trimmed by one. */
const CALM_REPORTS = 20;

const now = () => performance.now();

export class NetClient {
  /**
   * Open a connection and resolve once the scene is loaded and in sync.
   * `url` is `ws://` or `wss://`; `ticket` comes from the game's lobby;
   * `schema` is the game's input alphabet; `WebSocket` defaults to the
   * global; `predict` runs the local avatar's declared movement on the tick
   * its input is sent, correcting it against the server.
   */
  static async connect(game: M2D, { url, ticket, schema, WebSocket = globalThis.WebSocket, lead, predict }: {
    url: string;
    ticket: string;
    schema: InputSchema;
    WebSocket?: new (url: string) => unknown;
    lead?: number;
    predict?: boolean;
  }): Promise<NetClient> {
    if (typeof WebSocket !== 'function') throw new Error('M2D net: no WebSocket implementation available');
    const separator = url.includes('?') ? '&' : '?';
    const socket = new WebSocket(`${url}${separator}ticket=${encodeURIComponent(ticket)}`) as ClientSocket;
    const client = new NetClient(game, socket, { schema, lead, predict });
    client.log(1, `connecting to ${url}`);
    await client.ready;
    return client;
  }

  game: M2D;
  /** Anything with `send`, `close`, `onmessage` and `onclose`. */
  socket: ClientSocket;
  schema: InputSchema;
  lead: number;
  /** The server's id for this player. */
  you: string | null;
  tickRate: number;
  /** The server's ticks between state messages, from the welcome. */
  sendEvery = 2;
  /** The server tick of the newest message, and when it arrived. */
  serverTick: number;
  serverTickAt: number;
  /** Smoothed round trip, in ms. */
  rtt: number;
  /**
   * How the server's gate is finding this client's input. `margin` is how
   * many ticks early the earliest message arrived, which is what the lead
   * is steered by; `late` counts input that arrived for a tick already
   * simulated, and `missed` ticks the server had no input for at all.
   * See `#steerLead`.
   */
  gate: { missed: number; late: number; early: number; margin: number | null };
  calm: number;
  /** What has crossed the wire, and how the two clocks are getting on. */
  stats: NetStats;
  /** Drawing between the server's states. */
  view: ReplicaView | null;
  /** Running the local avatar early. */
  predictor: Predictor | null;
  predicts: boolean;
  lastSent: number;
  lastPing: number;
  /**
   * Presses from ticks that sent nothing (the clock estimate did not move
   * on), held for the next message so a tap in one of them still arrives.
   */
  carried: { keys: Set<string>; buttons: number };
  open: boolean;
  /** Why the connection ended: `{ code, reason }`, once it has. */
  closed: { code: number; reason: string } | null;
  /** The server's last word before it closes, from its `bye`. */
  byeReason: string | undefined;
  /** The server's id for this client's avatar, from `av`. */
  avatarId: number | null | undefined;
  /** Resolves once the scene is loaded and in sync. */
  ready: Promise<NetClient>;
  server: ServerProfile;

  constructor(game: M2D, socket: ClientSocket, { schema, lead = DEFAULT_LEAD, predict = true }: { schema?: InputSchema; lead?: number; predict?: boolean } = {}) {
    if (!schema?.encode) throw new Error('M2D net: a NetClient needs the game\'s InputSchema');
    this.game = game;
    this.socket = socket;
    this.schema = schema;
    this.lead = lead;
    this.you = null;
    this.tickRate = 60;
    this.serverTick = 0;
    this.serverTickAt = 0;
    this.rtt = 100;
    this.gate = { missed: 0, late: 0, early: 0, margin: null };
    this.calm = 0;
    this.stats = {
      bytesIn: 0, bytesOut: 0, messagesIn: 0, messagesOut: 0,
      inRate: 0, outRate: 0,
      corrections: 0, hidden: 0
    };
    this.#rateAt = 0;
    this.#rateIn = 0;
    this.#rateOut = 0;
    this.view = null;
    this.predictor = null;
    this.predicts = predict;
    this.lastSent = 0;
    this.lastPing = 0;
    this.carried = { keys: new Set(), buttons: 0 };
    this.open = true;
    this.closed = null;
    this.server = { offered: false, watching: false, ticks: [], report: [] };
    this.#seq = 0;
    this.#pending = new Map();
    this.#queue = [];
    this.#synced = false;
    this.#listeners = new Map();
    this.#settled = false;
    this.ready = new Promise<NetClient>((resolve, reject) => { this.#settle = { resolve, reject }; });

    socket.onmessage = (event) => this.#receive(event.data);
    socket.onclose = (event) => this.#ended(event.code, event.reason || this.byeReason || '');
    socket.onerror = () => {};
  }

  #seq: number;
  #pending: Map<number, (answer: IntentAnswer) => void>;
  #queue: StateMessage[];
  #synced: boolean;
  #listeners: Map<string, Set<(data: { code: number; reason: string }) => void>>;
  #settle!: { resolve: (client: NetClient) => void; reject: (error: Error) => void };
  #settled: boolean;
  #rateAt: number;
  #rateIn: number;
  #rateOut: number;

  /** `close` with `{ code, reason }` when the connection ends. Returns a function that stops listening. */
  on(name: 'close', handler: (data: { code: number; reason: string }) => void): () => void {
    let set = this.#listeners.get(name);
    if (!set) this.#listeners.set(name, set = new Set());
    set.add(handler);
    return () => set.delete(handler);
  }

  #emit(name: string, data: { code: number; reason: string }): void {
    for (const handler of [...(this.#listeners.get(name) ?? [])]) handler(data);
  }

  /**
   * How much of what happens reaches the developer console. Read from the
   * `net_log` cvar, so it can be turned up while connected.
   */
  get logLevel(): number {
    return (this.game as { netLogLevel?: number }).netLogLevel ?? 1;
  }

  /** A line in the console, if the level asks for it. */
  log(level: number, message: string): void {
    if (this.logLevel < level) return;
    if (level >= 2) console.debug(`[net] ${message}`);
    else console.info(`[net] ${message}`);
  }

  /** Tell the server the player's choices (`{ name: value }`); nothing is sent before the welcome. */
  choose(choices: Record<string, unknown>): void {
    if (this.#synced && Object.keys(choices).length) this.#send('choose', choices);
  }

  /**
   * Ask the server for its ticks' profile, or stop. A server with `debug`
   * on sends it about twice a second into `server`; any other ignores it.
   * The profiler overlay asks while it is open.
   */
  watchServer(on: boolean): void {
    if (this.server.watching === on) return;
    this.server.watching = on;
    if (!on) this.server.ticks = [];
    if (this.server.offered && this.#synced) this.#send('debug', on);
  }

  #send(type: string, payload: unknown): boolean {
    if (!this.open || this.socket.readyState !== 1) return false;
    const text = JSON.stringify({ t: type, m: payload });
    this.socket.send(text);
    this.stats.bytesOut += text.length;
    this.stats.messagesOut++;
    this.#rateOut += text.length;
    return true;
  }

  #receive(data: unknown): void {
    const size = typeof data === 'string' ? data.length : ((data as { byteLength?: number } | null)?.byteLength ?? 0);
    this.stats.bytesIn += size;
    this.stats.messagesIn++;
    this.#rateIn += size;
    let message: ServerMessage | null;
    try {
      // A frame that is not a string fails the parse as it always did.
      message = JSON.parse(data as string) as ServerMessage | null;
    } catch {
      console.warn('[net] a frame from the server was not JSON and was dropped');
      return;
    }
    switch (message?.t) {
      case 'welcome':
        // A second welcome means the match moved to another scene: everyone
        // builds it afresh, and nothing may be applied to the outgoing one
        // while that happens.
        if (this.#settled) this.log(1, `the match moved to scene '${message.scene}'; rebuilding it`);
        this.#synced = false;
        this.#queue.length = 0;
        this.#welcome(message).catch((error: Error) => {
          if (!this.#settled) this.#settle.reject(error);
          this.close(4100, error.message);
        });
        break;
      case 'state':
        if (this.#synced) this.#apply(message); else this.#queue.push(message);
        break;
      case 'pong':
        if (typeof message.m === 'number') this.rtt = this.rtt * 0.8 + (now() - message.m) * 0.2;
        break;
      case 'debug': {
        const server = this.server;
        server.ticks = [...server.ticks, ...message.ticks].slice(-SERVER_TICKS_KEPT);
        server.report = message.report;
        break;
      }
      case 'bye':
        this.byeReason = typeof message.reason === 'string' ? message.reason : '';
        this.log(1, `the server is closing the connection: ${this.byeReason || 'no reason given'}`);
        break;
    }
  }

  async #welcome(message: Welcome): Promise<void> {
    const game = this.game;
    this.you = message.you;
    this.tickRate = message.tickRate;
    if (Math.abs(1 / message.tickRate - game.time.fixedTimestep) > 1e-9) {
      throw new Error(`M2D net: the server ticks at ${message.tickRate} Hz and this game at ${1 / game.time.fixedTimestep} Hz`);
    }
    if (message.scene === null) throw new Error('M2D net: the match has entered no scene; its setup(game) must');
    game.replica = true;
    (game as { net: unknown }).net = this;
    this.sendEvery = message.sendEvery ?? 2;
    this.view = new ReplicaView(game, { tickRate: this.tickRate, sendEvery: this.sendEvery, now });
    this.predictor = this.predicts ? new Predictor(game, { tickRate: this.tickRate }) : null;
    await game.sceneManager!.switchTo(message.scene);
    if (game.sceneSignature !== message.signature) {
      throw new Error('M2D net: this client built a different scene from the server\'s; are both running the same game module?');
    }
    this.#apply(message.full);
    for (const queued of this.#queue.splice(0)) this.#apply(queued);
    this.#synced = true;
    this.server.offered = message.debug === true;
    if (this.server.watching && this.server.offered) this.#send('debug', true);
    // The player's choices go to the server, which decides whether they may
    // have them; its next state message is what the player's state becomes.
    this.choose((this.game.choices as { all: Record<string, unknown> }).all);
    this.log(1, `joined as '${this.you}' · scene '${message.scene}' · ${this.tickRate} Hz · state every ${this.sendEvery} tick${this.sendEvery === 1 ? '' : 's'}`
      + ` · ${this.predictor ? 'predicting' : 'not predicting'} · drawing ${this.view!.delay} ticks behind`);
    if (this.predicts && !this.predictor?.entity) {
      this.log(1, 'nothing to predict yet: waiting for the server to name an avatar');
    }
    if (!this.#settled) {
      this.#settled = true;
      this.#settle.resolve(this);
    }
  }

  #apply(message: StateMessage): void {
    applyState(this.game, message, { view: this.view ?? undefined, predictor: this.predictor ?? undefined });
    if (message.g) this.#steerLead(message.g);
    if (this.logLevel >= 2 && (message.spawn || message.remove || message.hide)) {
      const parts = [];
      if (message.spawn) parts.push(`+${message.spawn.length} spawned`);
      if (message.remove) parts.push(`-${message.remove.length} removed`);
      if (message.hide) parts.push(`${message.hide.length} out of range`);
      this.stats.hidden += message.hide?.length ?? 0;
      this.log(2, `tick ${message.tick}: ${parts.join(' · ')}`);
    }
    // The first message sets the clock even at tick 0, a match that just began.
    if (message.tick > this.serverTick || this.serverTickAt === 0) {
      this.serverTick = message.tick;
      this.serverTickAt = now();
    }
    for (const result of message.res ?? []) {
      const resolve = this.#pending.get(result.seq);
      if (!resolve) continue;
      this.#pending.delete(result.seq);
      resolve(result.ok ? { ok: true } : { ok: false, reason: result.reason });
    }
    if ('av' in message) this.avatarId = message.av;
    this.#follow();
  }

  /** Point `game.player` at this client's avatar, once the server has made it. */
  #follow(): void {
    const game = this.game;
    const avatar = this.avatarId == null ? null : game.entityById(this.avatarId);
    const local = game.players!.local;
    if (local.avatar === avatar && game.player === avatar) return;
    local.avatar = avatar;
    game.player = avatar;
    const before = this.predictor?.entity ?? null;
    this.predictor?.follow(avatar);
    if (this.predictor && this.predictor.entity !== before) {
      if (this.predictor.entity) this.log(1, `predicting the local avatar (#${this.predictor.entity.netId})`);
      else if (avatar) {
        this.log(1, `the local avatar (#${avatar.netId}) cannot be predicted here`
          + ` — its body is '${avatar.body?.bodyType}' and only a character body can be advanced on its own; drawing it from the server`);
      }
    }
    // Its own simulation is ahead of the server's states, so it is not
    // drawn from them.
    if (this.view) {
      this.view.predicted.clear();
      if (this.predictor?.entity) this.view.predicted.add(this.predictor.entity.netId!);
    }
    if (avatar && !game.headless) (game.camera as { follow(target: Entity): void }).follow(avatar);
  }

  /**
   * Steer the lead from what the server's gate reports.
   *
   * `[missed, late, early]` counts since the last state message. Input
   * that arrived late is input the server simulated without: lengthen the
   * lead at once, since every late tick is a tick the player's own press
   * did nothing. A long calm stretch trims it back a tick at a time, so a
   * connection that improves stops paying for a jitter it no longer has.
   */
  #steerLead([missed, late, early, margin]: [number, number, number, number | null]): void {
    this.gate = {
      missed: this.gate.missed + missed, late: this.gate.late + late, early: this.gate.early + early,
      margin: margin ?? this.gate.margin
    };
    // Input past the server's window: the lead is longer than the gate will
    // file (its `maxAhead`), so everything is dropped as early, the server
    // misses those ticks, and no margin is measured. Those misses are this
    // client's own doing and must never lengthen the lead further — that
    // was a lock-out: one stall that pushed the lead past the window made
    // every later message early, each report then asked for more lead, and
    // the player's input never reached the server again. Back off by half
    // until messages land inside the window and the margin steers again.
    if (early > 0 && late === 0) {
      this.calm = 0;
      const was = this.lead;
      // Halve, but always by at least one: a lead of 0 (or below) has to keep
      // stepping down while the round-trip estimate alone overshoots.
      this.lead = Math.max(MIN_LEAD, Math.min(this.lead - 1, Math.floor(this.lead / 2)));
      if (this.lead !== was) this.log(2, `lead ${was} → ${this.lead} (${early} input${early === 1 ? '' : 's'} arrived past the server's window)`);
      return;
    }
    if (typeof margin !== 'number') {
      // Nothing arrived to measure. Input the server had to do without is
      // still a reason to send further ahead.
      if (late > 0 || missed > 0) this.lead = Math.min(MAX_LEAD, this.lead + 1);
      return;
    }
    if (margin < TARGET_MARGIN) {
      this.calm = 0;
      // Half the shortfall per report: several reports are in flight at any
      // moment, all describing the same gap, and correcting fully for each
      // would overshoot by as many as there are.
      const short = TARGET_MARGIN - margin;
      const was = this.lead;
      this.lead = Math.min(MAX_LEAD, this.lead + Math.ceil(short / 2));
      if (this.lead !== was) this.log(2, `lead ${was} → ${this.lead} (input arrived ${margin} ticks ahead, aiming for ${TARGET_MARGIN})`);
      return;
    }
    // Margin to spare is delay the player is paying for nothing. Give it up
    // slowly, and only once it has held.
    if (margin > TARGET_MARGIN + SLACK) {
      this.calm++;
      if (this.calm >= CALM_REPORTS) {
        this.calm = 0;
        const was = this.lead;
        this.lead = Math.max(MIN_LEAD, this.lead - 1);
        if (this.lead !== was) this.log(2, `lead ${was} → ${this.lead} (${margin} ticks of margin to spare)`);
      }
    } else {
      this.calm = 0;
    }
  }

  /**
   * The server tick a message sent now should be filed under.
   *
   * The whole round trip, not half of it: `serverTick` is where the server
   * was when it sent the newest state, which is already one leg old, and
   * the input being sent now has the other leg still to travel. Half an RTT
   * would therefore name a tick the server has always already simulated.
   *
   * That is only a starting estimate — `rtt` begins as a guess and a tick
   * is a coarse unit — so `lead` carries the rest and is steered by the
   * margin the server actually measures. See `#steerLead`.
   */
  get targetTick(): number {
    const elapsed = (now() - this.serverTickAt) + this.rtt;
    return this.serverTick + Math.ceil((elapsed / 1000) * this.tickRate) + this.lead;
  }

  /**
   * Turn prediction on or off on a live connection, for seeing the
   * difference. Turning it off hands the avatar back to the server's
   * states; turning it on starts predicting from wherever it is now.
   */
  setPredicting(on: boolean): void {
    if (on === this.predicts) return;
    this.predicts = on;
    if (!on) {
      const entity = this.predictor?.entity;
      if (entity) {
        (entity.body as { renderOverride?: unknown }).renderOverride = null;
        this.view?.predicted.delete(entity.netId!);
      }
      this.predictor = null;
      this.log(1, 'prediction off: the local avatar now moves when the server says it did');
      return;
    }
    this.predictor = new Predictor(this.game, { tickRate: this.tickRate });
    this.predictor.follow(this.game.players!.local.avatar);
    if (this.predictor.entity) this.view?.predicted.add(this.predictor.entity.netId!);
    this.log(1, `prediction on${this.predictor.entity ? '' : ' (nothing to predict yet)'}`);
  }

  /**
   * Advance the view's clock and write every entity's drawn transform. The
   * frame loop calls it once a frame, before anything is drawn.
   */
  beforeDraw(deltaTime = 0): void {
    this.view?.update();
    // After the view, which clears the override on everything it does not
    // interpolate: the predicted avatar writes its own.
    this.predictor?.beforeDraw(deltaTime);
    this.#reportRates();
  }

  /** Once a second: the rates, and a line about them if the level asks. */
  #reportRates(): void {
    const time = now();
    if (this.#rateAt === 0) {
      this.#rateAt = time;
      return;
    }
    const elapsed = time - this.#rateAt;
    if (elapsed < 1000) return;
    const stats = this.stats;
    stats.inRate = Math.round((this.#rateIn * 1000) / elapsed);
    stats.outRate = Math.round((this.#rateOut * 1000) / elapsed);
    const corrections = this.predictor?.corrections ?? 0;
    const newCorrections = corrections - stats.corrections;
    stats.corrections = corrections;
    this.#rateIn = 0;
    this.#rateOut = 0;
    this.#rateAt = time;
    this.log(2, `${(stats.inRate / 1024).toFixed(1)} KB/s in · ${(stats.outRate / 1024).toFixed(1)} KB/s out`
      + ` · rtt ${Math.round(this.rtt)} ms · lead ${this.lead}`
      + ` · ${newCorrections} correction${newCorrections === 1 ? '' : 's'}`);
  }

  /** One client tick: send this tick's input. The engine calls it. */
  tick(snapshot: InputSnapshot): void {
    if (!this.#synced || !this.open) return;
    for (const code of snapshot.pressed) this.carried.keys.add(code);
    this.carried.buttons |= snapshot.pointer.pressedButtons ?? 0;
    const target = this.targetTick;
    // The estimate can move back when a late message lowers it; nothing to
    // send then, and this tick's presses wait in `carried`.
    if (target > this.lastSent) {
      const from = Math.max(this.lastSent + 1, target - MAX_FILL);
      const first = this.#withCarried(snapshot);
      for (let t = from; t <= target; t++) {
        const sent = t === from ? first : snapshot;
        this.#send('in', this.schema.encode(t, sent));
        // The same input, run here for the same tick: what the server will
        // do with it, done early. See net/prediction.ts.
        this.predictor?.predict(t, sent);
      }
      this.lastSent = target;
    }
    const time = now();
    if (time - this.lastPing > 1000) {
      this.lastPing = time;
      this.#send('ping', time);
    }
  }

  /** The snapshot with every carried press counted as held, once. */
  #withCarried(snapshot: InputSnapshot): InputSnapshot {
    const { keys, buttons } = this.carried;
    if (keys.size === 0 && buttons === 0) return snapshot;
    this.carried = { keys: new Set(), buttons: 0 };
    const json = snapshot.toJSON();
    json.down = [...new Set([...json.down!, ...keys])];
    json.pointer!.buttons! |= buttons;
    return InputSnapshot.from(json);
  }

  /** `game.players.local.send` while connected. */
  sendIntent(name: string, args: Record<string, unknown> = {}): Promise<IntentAnswer> {
    const seq = ++this.#seq;
    if (!this.#send('do', { seq, name, args })) return Promise.resolve({ ok: false, reason: 'offline' });
    return new Promise((resolve) => { this.#pending.set(seq, resolve); });
  }

  close(code = 1000, reason = ''): void {
    if (!this.open) return;
    this.open = false;
    try { this.socket.close(code, reason); } catch { /* already closing */ }
  }

  #ended(code: number, reason: string): void {
    this.open = false;
    this.closed = { code, reason };
    const clean = code === 1000;
    const text = `connection closed (${code}${reason ? ` ${reason}` : ''})`;
    if (clean) this.log(1, text);
    else if (this.logLevel >= 1) console.warn(`[net] ${text}`);
    for (const resolve of this.#pending.values()) resolve({ ok: false, reason: 'offline' });
    this.#pending.clear();
    if (!this.#settled) {
      this.#settled = true;
      this.#settle.reject(new Error(`M2D net: the connection closed before the game was in sync (${code}${reason ? ` ${reason}` : ''})`));
    }
    this.#emit('close', this.closed);
  }
}
