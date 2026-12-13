/**
 * Tickets: how a lobby tells a match server who may join which match.
 *
 * The lobby (your own service: accounts, matchmaking) signs a short-lived
 * ticket with a secret it shares with the match servers. The match server
 * checks the signature with no database and no call back to the lobby.
 *
 *   v1.<payload>.<signature>
 *
 * `payload` is base64url JSON with exactly four fields:
 *
 * | Field | Meaning |
 * | --- | --- |
 * | `sub` | The player id: letters, digits, `_` and `-`, 1 to 64 |
 * | `match` | The match id, same alphabet |
 * | `exp` | Expiry, in whole seconds since the epoch |
 * | `jti` | A random id, 8 to 64 of the same alphabet. A ticket is good once |
 *
 * `signature` is base64url HMAC-SHA256 over `v1.<payload>` with the
 * secret. There is one algorithm and it is not named in the ticket, so
 * there is nothing to downgrade. The verifier refuses a ticket that lives
 * longer than `maxTtl`, so a leaked one cannot be good for long, and
 * remembers every `jti` it accepted until it expires, so one cannot be
 * used twice.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isRecord } from './protocol.ts';

const VERSION = 'v1';
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const JTI = /^[A-Za-z0-9_-]{8,64}$/;
const SHAPE = /^v1\.([A-Za-z0-9_-]{1,700})\.([A-Za-z0-9_-]{43})$/;
const FIELDS = ['exp', 'jti', 'match', 'sub'];

/** Why a ticket was refused. */
export type TicketRefusal = 'missing' | 'malformed' | 'signature' | 'expired' | 'lifetime' | 'replayed' | 'busy';

export type TicketResult =
  | { ok: true; player: string; match: string }
  | { ok: false; reason: TicketRefusal };

export interface TicketClaims {
  player: string;
  match: string;
  /** Seconds it is good for; 60 by default. */
  ttl?: number;
  /** In ms. */
  now?: number;
}

export interface TicketVerifierOptions {
  /** Longest a ticket may be good for, in seconds; 300 by default. */
  maxTtl?: number;
  /** Clock skew tolerated, in seconds; 5 by default. */
  leeway?: number;
  /** Used ticket ids kept; 100000 by default. Past it, new tickets are refused until old ones expire. */
  maxRemembered?: number;
}

function keyOf(secret: string | Buffer): Buffer {
  const key = typeof secret === 'string' ? Buffer.from(secret, 'utf8') : secret;
  if (!Buffer.isBuffer(key) || key.length < 32) {
    throw new Error('m2d-server: a ticket secret must be at least 32 bytes');
  }
  return key;
}

const sign = (key: Buffer, body: string): string => createHmac('sha256', key).update(`${VERSION}.${body}`).digest('base64url');

/** Sign a ticket. For the lobby, and for tests. */
export function issueTicket(secret: string | Buffer, { player, match, ttl = 60, now = Date.now() }: TicketClaims): string {
  const key = keyOf(secret);
  if (!ID.test(player ?? '') || !ID.test(match ?? '')) throw new Error('m2d-server: player and match ids are 1 to 64 of A-Z a-z 0-9 _ -');
  if (!Number.isInteger(ttl) || ttl < 1) throw new Error('m2d-server: ttl is a whole number of seconds');
  const payload = { sub: player, match, exp: Math.floor(now / 1000) + ttl, jti: randomBytes(12).toString('base64url') };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${VERSION}.${body}.${sign(key, body)}`;
}

const refuse = (reason: TicketRefusal): TicketResult => ({ ok: false, reason });

export class TicketVerifier {
  key: Buffer;
  maxTtl: number;
  leeway: number;
  maxRemembered: number;
  /** For tickets already used, when each expires, by `jti`. */
  used: Map<string, number>;

  constructor(secret: string | Buffer, { maxTtl = 300, leeway = 5, maxRemembered = 100000 }: TicketVerifierOptions = {}) {
    this.key = keyOf(secret);
    this.maxTtl = maxTtl;
    this.leeway = leeway;
    this.maxRemembered = maxRemembered;
    this.used = new Map();
  }

  /** Check a ticket and use it up. Never throws. */
  verify(ticket: unknown, now: number = Date.now()): TicketResult {
    if (typeof ticket !== 'string') return refuse('missing');
    const parts = SHAPE.exec(ticket);
    if (!parts) return refuse('malformed');
    const body = parts[1]!;
    const signature = parts[2]!;
    const expected = Buffer.from(sign(this.key, body));
    const given = Buffer.from(signature);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return refuse('signature');

    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      return refuse('malformed');
    }
    if (!isRecord(payload)) return refuse('malformed');
    const keys = Object.keys(payload).sort();
    if (keys.length !== FIELDS.length || keys.some((key, i) => key !== FIELDS[i])) return refuse('malformed');
    const { sub, match, exp, jti } = payload;
    if (typeof sub !== 'string' || !ID.test(sub) || typeof match !== 'string' || !ID.test(match)) return refuse('malformed');
    if (typeof jti !== 'string' || !JTI.test(jti) || typeof exp !== 'number' || !Number.isSafeInteger(exp)) return refuse('malformed');

    const seconds = now / 1000;
    if (exp + this.leeway < seconds) return refuse('expired');
    if (exp - seconds > this.maxTtl + this.leeway) return refuse('lifetime');

    if (this.used.has(jti)) return refuse('replayed');
    if (this.used.size >= this.maxRemembered) {
      for (const [id, until] of this.used) if (until + this.leeway < seconds) this.used.delete(id);
      // Fail closed: forgetting a used ticket would let it be used again.
      if (this.used.size >= this.maxRemembered) return refuse('busy');
    }
    this.used.set(jti, exp);
    return { ok: true, player: sub, match };
  }
}
