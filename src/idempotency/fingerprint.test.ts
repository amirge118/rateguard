import { describe, expect, it } from "vitest";
import { computeFingerprint } from "./fingerprint.js";

describe("computeFingerprint", () => {
  it("is stable across different key orderings of the same object", () => {
    const a = computeFingerprint({ amount: 500, currency: "usd", customer: "cus_1" });
    const b = computeFingerprint({ customer: "cus_1", amount: 500, currency: "usd" });

    expect(a).toBe(b);
  });

  it("is stable across nested key orderings", () => {
    const a = computeFingerprint({ amount: 500, meta: { orderId: "o1", note: "x" } });
    const b = computeFingerprint({ meta: { note: "x", orderId: "o1" }, amount: 500 });

    expect(a).toBe(b);
  });

  it("differs when the actual content differs", () => {
    const a = computeFingerprint({ amount: 500, currency: "usd" });
    const b = computeFingerprint({ amount: 501, currency: "usd" });

    expect(a).not.toBe(b);
  });
});
