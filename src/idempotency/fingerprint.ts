import { createHash } from "node:crypto";

/**
 * Deterministic fingerprint of a request, used to detect when an
 * Idempotency-Key gets reused with a different payload (which must be
 * rejected as a conflict, not silently replayed).
 *
 * Plain `JSON.stringify` is NOT good enough here: object key order isn't
 * guaranteed to be stable across two serializations of "the same" request
 * body (different HTTP client, different object construction order, a
 * proxy that re-serializes the body, etc). Two logically-identical
 * requests could otherwise hash to two different fingerprints and
 * incorrectly trip the "conflict" path. We sort object keys recursively
 * before hashing to make the fingerprint depend only on content.
 */
export function computeFingerprint(input: unknown): string {
  const canonical = JSON.stringify(canonicalize(input));
  return createHash("sha256").update(canonical).digest("hex");
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a.localeCompare(b),
    );
    const sorted: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      sorted[k] = canonicalize(v);
    }
    return sorted;
  }
  return value;
}
