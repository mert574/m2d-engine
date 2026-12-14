/** The arithmetic over measurements, shared by everything that reports them. */

export interface Summary {
  count: number;
  median: number;
  p95: number;
  p99: number;
  worst: number;
  /** The distance between the quarter and three-quarter points: how much the samples vary, outliers aside. */
  spread: number;
}

export interface Comparison {
  /** The second median minus the first. */
  difference: number;
  /** The larger spread of the two. A difference within it is noise. */
  noise: number;
  /** Whether the difference stands clear of the noise. */
  real: boolean;
}

/** With fewer samples than this a spread says nothing. */
const FEWEST_COMPARED = 3;

/** What a set of samples looks like, or null when there are none. */
export function summarize(samples: readonly number[]): Summary | null {
  if (!samples.length) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    count: sorted.length,
    median: quantile(sorted, 0.5),
    p95: quantile(sorted, 0.95),
    p99: quantile(sorted, 0.99),
    worst: sorted.at(-1)!,
    spread: quantile(sorted, 0.75) - quantile(sorted, 0.25)
  };
}

/**
 * Whether two sets of samples differ by more than they vary themselves.
 * Null when either has too few to tell.
 */
export function compareSamples(before: readonly number[], after: readonly number[]): Comparison | null {
  if (Math.min(before.length, after.length) < FEWEST_COMPARED) return null;
  const a = summarize(before)!;
  const b = summarize(after)!;
  const difference = b.median - a.median;
  const noise = Math.max(a.spread, b.spread);
  return { difference, noise, real: Math.abs(difference) > noise };
}

/** The value `fraction` of the way through sorted samples, between two of them when it falls there. */
function quantile(sorted: readonly number[], fraction: number): number {
  const at = (sorted.length - 1) * fraction;
  const below = Math.floor(at);
  const low = sorted[below]!;
  const high = sorted[Math.ceil(at)]!;
  return low + (high - low) * (at - below);
}
