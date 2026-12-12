/**
 * All pricing math runs on integers: cents and basis points (1 bp = 0.01%).
 * Floats are converted once, here, so no rounding drift reaches a price.
 */
export const BP = 10_000;

export function toBp(rate: number): number {
  if (!Number.isFinite(rate) || rate < 0 || rate > 1) {
    throw new RangeError(`rate must be a fraction between 0 and 1, got ${rate}`);
  }
  return Math.round(rate * BP);
}

export function assertCents(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer number of cents, got ${value}`);
  }
}

/** ceil(a / b) for non-negative integers a and positive integer b. */
export function ceilDiv(a: number, b: number): number {
  return Math.floor((a + b - 1) / b);
}

/** Round half up of (cents * bp / BP). */
export function applyBp(cents: number, bp: number): number {
  return Math.floor((cents * bp + BP / 2) / BP);
}
