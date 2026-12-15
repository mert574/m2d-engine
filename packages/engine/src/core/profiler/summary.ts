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
  /** Larger than the noise, with no sample of one side among the other's. A few samples have a small spread by luck now and then. */
  real: boolean;
}

const FEWEST_SAMPLES_WITH_A_SPREAD = 3;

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
 * Whether two sets of samples differ by more than they vary themselves, and
 * stand apart.
 * Null when either has too few to tell.
 */
export function compareSamples(before: readonly number[], after: readonly number[]): Comparison | null {
  if (Math.min(before.length, after.length) < FEWEST_SAMPLES_WITH_A_SPREAD) return null;
  const a = summarize(before)!;
  const b = summarize(after)!;
  const difference = b.median - a.median;
  const noise = Math.max(a.spread, b.spread);
  const apart = Math.min(...after) > Math.max(...before) || Math.max(...after) < Math.min(...before);
  return { difference, noise, real: apart && Math.abs(difference) > noise };
}

function quantile(sorted: readonly number[], fraction: number): number {
  const at = (sorted.length - 1) * fraction;
  const below = Math.floor(at);
  const low = sorted[below]!;
  const high = sorted[Math.ceil(at)]!;
  return low + (high - low) * (at - below);
}
