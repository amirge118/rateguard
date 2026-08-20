# Contributing

RateGuard is primarily a solo learning project, built and documented one phase at a time. Forks and
suggestions are welcome, but development pace is intentionally deliberate — see the [design
principles](README.md#design-principles) and [ADRs](docs/adr/) before proposing a change to core
behavior.

## Running tests locally

```bash
docker compose up -d   # Redis + RedisInsight + Prometheus + Grafana
npm install
npm run test            # vitest against a real Redis instance — no mocks, see README
npm run typecheck        # tsc --noEmit (strict) — required; vitest/tsx transpile, they don't type-check
```

Both must pass clean before opening a PR. `npm run test:redis-cell` and
`npm run benchmark:gcra-vs-redis-cell` are optional, separate flows — see the README's
[Running it](README.md#running-it) section for the extra setup they need.

## ADR process

Non-obvious architectural decisions are documented as ADRs, not just left in code comments or a PR
description. To propose one:

1. Copy [`docs/adr/template.md`](docs/adr/template.md).
2. Number it sequentially (next after [`0009`](docs/adr/0009-redis-cell-benchmark.md)).
3. Fill in Context / Decision / Consequences.
4. Add a row to [`docs/adr/README.md`](docs/adr/README.md)'s index and to the root
   [README's ADR table](README.md#architecture-decision-records).

## Code style expectations

- Strict TypeScript — `tsc --noEmit` must pass with no errors, no `any` escape hatches without a
  comment explaining why.
- English only, in code, comments, and docs.
- Tests run against a real Redis instance, never mocked — see
  [Why tests run against real Redis, not a mock](README.md#why-tests-run-against-real-redis-not-a-mock).
- Any Redis state check-and-update stays atomic: a single Lua script, one round trip. This is the
  project's core design principle — see [ADR 0001](docs/adr/0001-atomic-sliding-window-rate-limiter.md).
