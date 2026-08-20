export type CircuitState = "closed" | "open" | "half_open";

export interface CircuitBreakerOptions {
  /** Consecutive failures (in "closed" state) before the circuit trips open. */
  failureThreshold: number;
  /** How long the circuit stays open before allowing one trial call through. */
  cooldownMs: number;
  /**
   * Called every time the state actually changes. Deliberately a plain
   * callback, not a dependency on any specific metrics library: this class
   * stays generic (see the class comment) and observable at the same time
   * -- app.ts wires this to Prometheus gauges/counters (ADR 0007), but
   * nothing here needs to know that's what's on the other end.
   */
  onStateChange?: (state: CircuitState, previousState: CircuitState) => void;
}

/** Thrown when the circuit is open — the call was refused WITHOUT even attempting the dependency. */
export class CircuitOpenError extends Error {
  constructor() {
    super(
      "Circuit breaker is open: refusing to call a dependency that has been failing, " +
        "instead of piling up more slow/failing calls against it.",
    );
    this.name = "CircuitOpenError";
  }
}

/**
 * A minimal circuit breaker (Nygard's pattern, popularized as "Circuit
 * Breaker" in Release It!): wraps calls to a flaky dependency (here,
 * Redis) so that once it starts failing, subsequent calls fail FAST
 * instead of each one separately waiting out a connection timeout.
 *
 * Why this matters even though ioredis itself already retries/times out:
 * without a breaker, every single request during an outage still pays the
 * full timeout cost individually, one call at a time, for as long as the
 * outage lasts. With thousands of concurrent requests during a real
 * outage, that's thousands of slow, doomed calls piling up concurrently --
 * exactly the kind of pile-up that turns a dependency outage into a
 * cascading failure of the caller too. A tripped breaker turns that into
 * an immediate, cheap rejection instead.
 *
 * Deliberately generic (`execute<T>(fn)`), not Redis-specific: this class
 * is fully unit-testable with fake failing/succeeding functions and no
 * Redis at all (circuitBreaker.test.ts) -- a useful contrast with every
 * other primitive in this project, all of which insisted on testing
 * against real Redis because the property under test WAS Redis's own
 * atomicity. Here, the property under test is pure state-machine logic
 * that has nothing to do with Redis specifically. See ADR 0006.
 *
 * State machine:
 *   closed    -- normal operation. `failureThreshold` consecutive failures -> open.
 *   open      -- every call rejected immediately with CircuitOpenError, for `cooldownMs`.
 *   half_open -- after the cooldown, exactly one trial call is let through.
 *                success -> closed. failure -> open again (cooldown restarts).
 */
export class CircuitBreaker {
  private state: CircuitState = "closed";
  private consecutiveFailures = 0;
  private openedAt = 0;

  constructor(private readonly options: CircuitBreakerOptions) {}

  getState(): CircuitState {
    return this.state;
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    if (this.state === "open") {
      if (Date.now() - this.openedAt < this.options.cooldownMs) {
        throw new CircuitOpenError();
      }
      // Cooldown elapsed: let exactly one trial call through.
      this.setState("half_open");
    }

    try {
      const result = await fn();
      this.onSuccess();
      return result;
    } catch (err) {
      this.onFailure();
      throw err;
    }
  }

  private onSuccess(): void {
    this.consecutiveFailures = 0;
    this.setState("closed");
  }

  private onFailure(): void {
    this.consecutiveFailures += 1;
    // A failed trial call while half-open trips it back open immediately,
    // regardless of the ordinary threshold -- one failure is enough
    // evidence the dependency isn't back yet.
    if (this.state === "half_open" || this.consecutiveFailures >= this.options.failureThreshold) {
      this.openedAt = Date.now();
      this.setState("open");
    }
  }

  private setState(next: CircuitState): void {
    if (next === this.state) return;
    const previous = this.state;
    this.state = next;
    this.options.onStateChange?.(next, previous);
  }
}
