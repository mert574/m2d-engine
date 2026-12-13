/**
 * Rate limits: a token bucket, and a table of them keyed by something
 * (an address) that forgets idle keys so it cannot grow without bound.
 */

export class TokenBucket {
  /** Tokens per second. */
  rate: number;
  /** Most tokens held. */
  burst: number;
  tokens: number;
  /** When `tokens` was last brought up to date, in ms. */
  at: number;

  constructor(rate: number, burst: number, now: number = Date.now()) {
    this.rate = rate;
    this.burst = burst;
    this.tokens = burst;
    this.at = now;
  }

  /** Take one token. False when there is none. */
  take(now: number = Date.now()): boolean {
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.at) / 1000) * this.rate);
    this.at = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

export class KeyedLimiter {
  /** Per key, per second. */
  rate: number;
  /** Per key. */
  burst: number;
  /** Keys tracked at once. Past it, unknown keys are refused. */
  maxKeys: number;
  buckets: Map<string, TokenBucket>;

  constructor(rate: number, burst: number, maxKeys: number = 100000) {
    this.rate = rate;
    this.burst = burst;
    this.maxKeys = maxKeys;
    this.buckets = new Map();
  }

  take(key: string, now: number = Date.now()): boolean {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      if (this.buckets.size >= this.maxKeys) this.#sweep(now);
      if (this.buckets.size >= this.maxKeys) return false;
      bucket = new TokenBucket(this.rate, this.burst, now);
      this.buckets.set(key, bucket);
    }
    return bucket.take(now);
  }

  /** Forget keys whose buckets have refilled: they are indistinguishable from new ones. */
  #sweep(now: number): void {
    const full = (this.burst / this.rate) * 1000;
    for (const [key, bucket] of this.buckets) if (now - bucket.at >= full) this.buckets.delete(key);
  }
}
