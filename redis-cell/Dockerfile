# Redis with the `redis-cell` module loaded — a real, native (Rust)
# implementation of GCRA, exposed as CL.THROTTLE. Used only to benchmark
# against our hand-rolled GcraLimiter (ADR 0009) -- the main `redis` service
# in docker-compose.yml stays stock redis:7-alpine; this is a second,
# separate instance so the benchmark compares apples to apples without
# either implementation contending with the other's traffic.
#
# `redis:7` (Debian), not `redis:7-alpine`: the redis-cell release binaries
# are built against glibc ("-unknown-linux-gnu"), not Alpine's musl libc.
# There is no musl build published, so Alpine isn't an option here.
FROM redis:7

# Defaults match Apple Silicon under Docker Desktop. On an x86_64 host,
# override at build time: --build-arg REDIS_CELL_ARCH=x86_64-unknown-linux-gnu
ARG REDIS_CELL_VERSION=0.5.0
ARG REDIS_CELL_ARCH=aarch64-unknown-linux-gnu

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /usr/lib/redis/modules \
  && curl -fsSL -o /tmp/redis-cell.tar.gz \
       "https://github.com/brandur/redis-cell/releases/download/v${REDIS_CELL_VERSION}/redis-cell-v${REDIS_CELL_VERSION}-${REDIS_CELL_ARCH}.tar.gz" \
  && tar xzf /tmp/redis-cell.tar.gz -C /usr/lib/redis/modules libredis_cell.so \
  && rm /tmp/redis-cell.tar.gz \
  && apt-get purge -y curl && apt-get autoremove -y

CMD ["redis-server", "--loadmodule", "/usr/lib/redis/modules/libredis_cell.so"]
