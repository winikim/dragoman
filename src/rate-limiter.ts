/**
 * 60-second sliding window rate limiter.
 */
export class RateLimiter {
  private sends: number[] = [];
  constructor(private maxPerMinute: number) {}

  canSend(): boolean {
    const now = Date.now();
    while (this.sends.length && this.sends[0] < now - 60_000) this.sends.shift();
    return this.sends.length < this.maxPerMinute;
  }

  record() {
    this.sends.push(Date.now());
  }

  remaining(): number {
    const now = Date.now();
    while (this.sends.length && this.sends[0] < now - 60_000) this.sends.shift();
    return Math.max(0, this.maxPerMinute - this.sends.length);
  }
}
