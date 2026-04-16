/**
 * Approximate rolling-window usage tracker to protect subscription limits.
 * Anthropic does not expose an exact quota API, so we apply a defensive message-count cap.
 */
export class UsageTracker {
  private windowMs = 5 * 60 * 60 * 1000;
  private events: number[] = [];

  constructor(private fiveHourBudget: number) {}

  private trim() {
    const cutoff = Date.now() - this.windowMs;
    while (this.events.length && this.events[0] < cutoff) this.events.shift();
  }

  canSpend(): boolean {
    this.trim();
    return this.events.length < this.fiveHourBudget;
  }

  spend() {
    this.events.push(Date.now());
  }

  status() {
    this.trim();
    return {
      used: this.events.length,
      budget: this.fiveHourBudget,
      remaining: Math.max(0, this.fiveHourBudget - this.events.length),
    };
  }
}
