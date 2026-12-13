/**
 * What a match's worker and the main thread say to each other: the main
 * thread owns the sockets (`matchHost.ts`), the worker the game
 * (`matchWorker.ts`). A `pid` is a player's id.
 */
import type { ServerMessage } from 'm2d-engine/net';

/** What a worker is started with. */
export interface MatchWorkerData {
  /** URL of the match definition module. */
  module: string;
  matchId: string;
}

export type ToWorker =
  | { type: 'join'; pid: string }
  /** A player's message, its envelope checked. */
  | { type: 'in' | 'do' | 'choose'; pid: string; m: unknown }
  /** The player's connection closed. */
  | { type: 'drop'; pid: string }
  | { type: 'stop' };

export type FromWorker =
  | { type: 'ready' }
  | { type: 'send'; pid: string; message: ServerMessage }
  | { type: 'kick'; pid: string; code: number; reason: string }
  | { type: 'beat'; tick: number; entities: number; players: number }
  | { type: 'ended'; reason: string };
