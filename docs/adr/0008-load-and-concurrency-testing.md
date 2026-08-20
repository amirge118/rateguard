# 0008. Load and concurrency testing under real HTTP, with k6

Status: Accepted

## Context

Every concurrency proof in this project so far — the sliding-window, GCRA, and idempotency
"never admits more than X" tests — ran `Promise.all()` inside a single Node process talking
directly to Redis. That's a real proof of atomicity, but it's not a proof that the *gateway*
holds up under real concurrent traffic: real TCP connections, real Docker networking, real
Node.js/Fastify request scheduling, all of which vitest's in-process `.inject()` and `Promise.all()`
bypass entirely. This phase closes that gap: the same correctness properties, proven again against
the actual running HTTP server, plus a genuine performance baseline this project never established.

## Decision

**k6, run via Docker (`grafana/k6` image, a `tools`-profiled compose service), not installed on the
host.** Consistent with how every other piece of infrastructure in this project is reached
(Redis, Prometheus, Grafana all via `docker-compose.yml`) rather than requiring a system-level
install. `docker compose run --rm k6 run /scripts/<file>.js`, targeting `host.docker.internal:4000`
— the gateway runs on the host, same reasoning as Prometheus's scrape target in ADR 0007.

**Three scripts, each proving something the others don't:**

- `rateLimitCorrectness.js` — targets `/login` (`SlidingWindowLimiter`, ADR 0001) specifically
  because its 60-second window gives an exact-count assertion enormous headroom against real-world
  timing jitter. 30 real concurrent HTTP requests, a k6 `threshold` on a custom counter asserting
  **exactly** 5 got past the limiter — the run's exit code itself is the proof, not a number someone
  has to read and judge.
- `idempotencyCorrectness.js` — targets `/charges` (ADR 0002) with every VU sharing one
  `Idempotency-Key`. Deliberately does **not** assert an exact split between `201` and `409`; real
  concurrent timing makes that split vary run to run, and asserting it is a red herring anyway. What
  it does assert (via a `checks` threshold plus a documented grep over logged `chargeId`s — see
  Verification) is the actual point of idempotency: every successful response, no matter how many
  there are, carries the identical `chargeId`.
- `loadBaseline.js` — a ramping load test with **no correctness assertion at all**, only latency
  (`p95`, `p99`) and error-rate thresholds. Every VU uses its own API key and idempotency key
  specifically so this measures raw gateway performance, not rate-limit rejection — mixing "am I
  fast enough" with "did the limiter correctly reject me" in one test would make a real latency
  regression and an intentional `429` indistinguishable from each other.

## What writing these scripts actually found

This section is the real content of this ADR, not a footnote — every one of these was found by
running the script for real and refusing to accept an unexplained number, the same standard applied
throughout this project:

1. **The host's Docker Desktop VM disk was completely full (0 bytes free)**, unrelated to this
   project's own data (which totals kilobytes) — accumulated image/container/build-cache bloat
   across the whole machine, tipped over the edge by pulling `prometheus`, `grafana`, and `k6`'s
   images in the same session. Redis's `stop-writes-on-bgsave-error` setting meant this silently
   blocked every Redis write the moment it happened, which surfaced as unexplained non-429/401
   responses in the very first load-test run. Fixed with `docker system prune` (confirmed with the
   user first, since it affects every Docker project on the machine, not just this one) — 21.7GB
   freed. Worth naming as its own lesson: a "the app is misbehaving under load" symptom is not
   automatically a bug in the app.
2. **`rateLimitCorrectness.js`'s own request was malformed** — sending a `null` body with a
   `Content-Type: application/json` header made Fastify reject it with `400` *before* the route
   handler ran, for exactly the 5 requests that the rate limiter had legitimately admitted through
   `onRequest`. The rate limiter was correct the entire time; the test script's HTTP request wasn't.
   Fixed by not sending a body/content-type `/login` never reads.
3. **k6 re-evaluates a script's top-level code independently per VU** — `idempotencyCorrectness.js`
   originally computed its shared `Idempotency-Key` as a module-level `const Date.now()`-based
   value, which *looked* shared but silently wasn't: each VU is its own isolated JS instance, so
   each got its own timestamp and therefore its own key. The result looked exactly like a real
   double-execution bug (six distinct `chargeId`s from what was supposed to be one logical request)
   until traced back to the test script. Fixed using k6's `setup()` function, which genuinely runs
   once, before any VU starts, and hands its return value to every VU.
4. **The same script also shared one API key across every VU "to keep things simple,"** which meant
   some of the "concurrent idempotency retries" were legitimately rejected by the *per-API-key* rate
   limiter before ever reaching the idempotency check — a real mechanism working correctly, but one
   the test hadn't isolated itself from. Fixed by giving each VU its own API key (removing that
   dimension as a factor) while keeping the Idempotency-Key shared (the one thing actually under
   test) — see the *global* dimension note below for the one confound that's accepted rather than
   engineered away.

## Alternatives considered

- **autocannon** (the other tool this phase's original scope named) instead of k6. Rejected: k6's
  scripting model (`setup()`, custom metrics, `thresholds` that fail a run's exit code
  automatically) is what makes "the test proves the property" possible here — autocannon is a
  simpler, faster HTTP hammer with much less room to express "assert exactly 5 admitted" as
  something the tool itself checks rather than a human reading a number.
- **Installing k6 natively** (`brew install k6`) instead of via Docker. Rejected for the same reason
  every other piece of infrastructure in this project goes through `docker-compose.yml`: reproducible
  or "clone and run" for anyone, not dependent on what's already on a given machine.
- **Asserting an exact admitted count for `/charges` too**, matching `rateLimitCorrectness.js`'s
  style. Rejected: GCRA's millisecond-scale refill window means real k6/Docker/network jitter across
  a burst of concurrent VUs can legitimately let one extra request "drip" through during the test
  itself — an outcome that's correct GCRA behavior, not a bug, but would make an exact-count
  assertion flaky for reasons that have nothing to do with correctness. The 60-second-window
  `/login` test is where an exact count is actually a safe, deterministic assertion; `/charges`'s
  tests are designed around properties that hold regardless of exact timing instead.
- **Resetting the global GCRA dimension's Redis state before every idempotency test run**, to get a
  clean exact-count baseline every time. Rejected once traced through: the whole point of the global
  dimension (ADR 0005) is that it does **not** reset per client or per burst — it's protecting a
  real downstream resource's *cumulative* capacity, and a production load test that artificially
  resets it before every run would be testing a scenario that can't happen in production. Accepting
  an occasional legitimate global-dimension `429` as a valid outcome (and asserting the real
  invariant — identical `chargeId` — regardless) is more honest than hiding it.

## Consequences

- These scripts require the gateway running on the host (`npm run gateway`) — they are not part of
  `npm test` and don't run in CI-without-a-live-server. That's intentional: this phase is explicitly
  about testing something vitest's `.inject()`-based suite structurally cannot (real network
  concurrency), not a replacement for it.
- The global GCRA dimension is genuinely shared, persistent Redis state across every test run in a
  session (see the rejected alternative above) — running these scripts repeatedly in quick
  succession can produce legitimate global-dimension `429`s that vary by how much cumulative load
  has already passed through that bucket. Documented and accepted, not hidden.
- k6's per-VU isolation (finding #3/#4 above) is a real, generally-applicable gotcha for anyone
  writing k6 scripts beyond this project, not something specific to RateGuard — worth remembering
  independent of this codebase.

## Verification

Run against the real gateway (`npm run gateway`, port 4000) and real Redis, after the disk-space fix:

```
docker compose run --rm k6 run /scripts/rateLimitCorrectness.js
  -> 5 admitted / 25 rate-limited, threshold count==5 PASS, exit code 0

docker compose run --rm k6 run /scripts/idempotencyCorrectness.js
  -> exit code 0 across 6 repeated runs; cross-VU uniqueness confirmed each time with:
     grep -oE 'CHARGE_ID ch_[0-9]+' <output> | sort -u | wc -l   # => 1, every time

docker compose run --rm k6 run /scripts/loadBaseline.js
  -> 310/310 checks passed, 0% http_req_failed, p(95)=27.89ms (threshold <100ms),
     p(99)=71.04ms (threshold <250ms), ~14.8 req/s sustained
```

All three thresholds are self-verifying (non-zero exit code on failure) — these are proofs a CI
pipeline could gate on, not summaries requiring a human to eyeball a number and judge it.
