import { describe, expect, it, vi } from "vitest";
import { CircuitBreaker, CircuitOpenError } from "./circuitBreaker.js";

// No Redis anywhere in this file, deliberately -- see the class-level
// comment in circuitBreaker.ts for why that's the right call here.

function failing(message = "boom") {
  return vi.fn(async () => {
    throw new Error(message);
  });
}

function succeeding<T>(value: T) {
  return vi.fn(async () => value);
}

describe("CircuitBreaker", () => {
  it("starts closed and passes calls straight through", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1000 });
    const fn = succeeding("ok");

    expect(breaker.getState()).toBe("closed");
    await expect(breaker.execute(fn)).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("trips open after `failureThreshold` consecutive failures", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1000 });
    const fn = failing();

    for (let i = 0; i < 3; i++) {
      await expect(breaker.execute(fn)).rejects.toThrow("boom");
    }

    expect(breaker.getState()).toBe("open");
    expect(fn).toHaveBeenCalledTimes(3); // all 3 genuinely attempted the call
  });

  it("rejects immediately with CircuitOpenError while open, WITHOUT calling the dependency", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 10_000 });
    const fn = failing();

    await expect(breaker.execute(fn)).rejects.toThrow("boom"); // trips it open
    expect(breaker.getState()).toBe("open");

    fn.mockClear();
    await expect(breaker.execute(fn)).rejects.toThrow(CircuitOpenError);
    expect(fn).not.toHaveBeenCalled(); // the dependency was never touched
  });

  it("a single success resets the consecutive-failure count while closed", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownMs: 1000 });
    const fail = failing();
    const succeed = succeeding("ok");

    await expect(breaker.execute(fail)).rejects.toThrow();
    await expect(breaker.execute(fail)).rejects.toThrow();
    await expect(breaker.execute(succeed)).resolves.toBe("ok"); // resets the streak
    await expect(breaker.execute(fail)).rejects.toThrow();
    await expect(breaker.execute(fail)).rejects.toThrow();

    // 4 total failures logged, but never 3 *consecutive* -- still closed.
    expect(breaker.getState()).toBe("closed");
  });

  it("moves to half_open after the cooldown and admits one trial call", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, cooldownMs: 50 });
    const fail = failing();
    const succeed = succeeding("recovered");

    await expect(breaker.execute(fail)).rejects.toThrow(); // trips open
    expect(breaker.getState()).toBe("open");

    await new Promise((resolve) => setTimeout(resolve, 80)); // past the cooldown

    // The trial call is genuinely attempted (not short-circuited), and
    // succeeding closes the circuit again.
    await expect(breaker.execute(succeed)).resolves.toBe("recovered");
    expect(succeed).toHaveBeenCalledTimes(1);
    expect(breaker.getState()).toBe("closed");
  });

  it("a failed trial call during half_open trips it open again immediately", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 5, cooldownMs: 50 });
    const fail = failing();

    await expect(breaker.execute(fail)).rejects.toThrow();
    // Only 1 failure so far -- below the threshold of 5 -- but the SAME
    // failure that just happened is what actually opened the circuit here
    // because failureThreshold=5 wasn't hit yet, so let's force it open
    // properly first with enough failures.
    for (let i = 0; i < 4; i++) {
      await expect(breaker.execute(fail)).rejects.toThrow();
    }
    expect(breaker.getState()).toBe("open");

    await new Promise((resolve) => setTimeout(resolve, 80));

    // One failed trial call while half-open -- trips back open immediately,
    // NOT after another `failureThreshold` failures.
    await expect(breaker.execute(fail)).rejects.toThrow("boom");
    expect(breaker.getState()).toBe("open");

    // And it's genuinely open again: the next call is short-circuited.
    fail.mockClear();
    await expect(breaker.execute(fail)).rejects.toThrow(CircuitOpenError);
    expect(fail).not.toHaveBeenCalled();
  });

  it("calls onStateChange exactly on real transitions, with (next, previous), never on a no-op", async () => {
    const transitions: Array<[string, string]> = [];
    const breaker = new CircuitBreaker({
      failureThreshold: 2,
      cooldownMs: 50,
      onStateChange: (next, previous) => transitions.push([next, previous]),
    });
    const fail = failing();
    const succeed = succeeding("ok");

    await expect(breaker.execute(fail)).rejects.toThrow(); // 1st failure: still closed, no transition
    expect(transitions).toEqual([]);

    await expect(breaker.execute(fail)).rejects.toThrow(); // 2nd failure: trips open
    expect(transitions).toEqual([["open", "closed"]]);

    await new Promise((resolve) => setTimeout(resolve, 80));
    await expect(breaker.execute(succeed)).resolves.toBe("ok"); // half_open trial succeeds

    expect(transitions).toEqual([
      ["open", "closed"],
      ["half_open", "open"],
      ["closed", "half_open"],
    ]);
  });
});
