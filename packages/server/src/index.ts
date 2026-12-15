/**
 * m2d-server: run m2d-engine games as authoritative matches.
 *
 *   import { createServer } from 'm2d-server';
 *   const server = createServer({
 *     match: new URL('./keepMatch.js', import.meta.url),
 *     secret: process.env.TICKET_SECRET,
 *     origins: ['https://play.example.com']
 *   });
 *   await server.start();
 *
 * The match module's default export is `defineMatch(...)`; see match.ts.
 */

export { createServer } from './server.ts';
export type { Connection, MatchEnded, MatchServer, ServerOptions } from './server.ts';
export { defineMatch, removeEntitiesOf } from './match.ts';
export type { Match, MatchDefinition } from './match.ts';
export type { CaptureOptions, MatchHost, MatchStats } from './matchHost.ts';
export { issueTicket, TicketVerifier } from './tickets.ts';
export type { TicketClaims, TicketRefusal, TicketResult, TicketVerifierOptions } from './tickets.ts';
export { CLOSE, decodeEnvelope } from './protocol.ts';
export type { Envelope } from './protocol.ts';
export { TokenBucket, KeyedLimiter } from './limits.ts';
