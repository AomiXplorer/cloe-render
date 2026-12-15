/**
 * Token buckets, keyed by client + scope. Small, in-process, no dependency:
 * a single worker instance is the whole deployment, so a shared store would
 * only add a failure mode.
 */
export function createBucketStore({ capacity, refillPerSecond }) {
  const buckets = new Map();

  const sweep = (now) => {
    if (buckets.size < 5_000) return;
    for (const [key, b] of buckets) if (now - b.seen > 10 * 60_000) buckets.delete(key);
  };

  return {
    take(key, now = Date.now()) {
      const refill = refillPerSecond > 0 ? refillPerSecond : 0;
      let b = buckets.get(key);
      if (!b) {
        b = { tokens: capacity, seen: now };
        buckets.set(key, b);
      }
      const elapsed = Math.max(0, now - b.seen) / 1000;
      b.tokens = Math.min(capacity, b.tokens + elapsed * refill);
      b.seen = now;
      sweep(now);
      if (b.tokens < 1) {
        return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((1 - b.tokens) / Math.max(refill, 0.001))) };
      }
      b.tokens -= 1;
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
}

/** Constant-time compare so a wrong key cannot be found by timing. */
export function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) {
    // Still burn a comparison of equal length so length alone is not a fast path.
    const padded = Buffer.alloc(left.length);
    right.copy(padded);
    // eslint-disable-next-line no-bitwise
    let diff = 0;
    for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ padded[i];
    return false;
  }
  // eslint-disable-next-line no-bitwise
  let diff = 0;
  for (let i = 0; i < left.length; i += 1) diff |= left[i] ^ right[i];
  return diff === 0;
}
