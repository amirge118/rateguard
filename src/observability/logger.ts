import pino from "pino";

/**
 * A structured (JSON) logger for code that runs OUTSIDE any Fastify
 * request — createRedisClient()'s connection-error handler, for instance
 * — so it emits the same structured output a real deployment would ship
 * to a log aggregator, instead of a raw console.error. Fastify constructs
 * its OWN separate pino instance (app.ts) rather than being handed this
 * one directly: Fastify's TypeScript types couple tightly to the exact
 * logger instance they're given, and this standalone instance doesn't
 * structurally match what Fastify's generics expect (a real pino/Fastify
 * version-typing friction point, not a behavioral difference). Both still
 * emit the same pino JSON shape, so the two streams are consistent with
 * each other even though they're not literally one shared object.
 *
 * Plain JSON lines, not pino-pretty: this is what a real deployment would
 * ship to a log aggregator. For readable local output while developing,
 * pipe it: `npm run gateway | npx pino-pretty` (not bundled as a
 * dependency here to keep this a genuine "what production sees" example).
 */
export const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
});
