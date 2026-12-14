/** Token bucket: short bursts pass, a model stuck in a loop does not. */
export class RateLimit {
  private readonly burst: number;
  private readonly perSecond: number;
  private readonly now: () => number;
  private tokens: number;
  private updatedAt: number;

  constructor(burst: number, perSecond: number, now: () => number) {
    this.burst = burst;
    this.perSecond = perSecond;
    this.now = now;
    this.tokens = burst;
    this.updatedAt = now();
  }

  /** Takes one token. False when none is left. */
  take(): boolean {
    const at = this.now();
    // A clock set back must not freeze the bucket.
    const elapsed = Math.max(0, at - this.updatedAt) / 1000;
    this.updatedAt = at;
    this.tokens = Math.min(this.burst, this.tokens + elapsed * this.perSecond);
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}
