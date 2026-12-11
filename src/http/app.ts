import Fastify, { type FastifyInstance, type FastifyServerOptions } from "fastify";
import { Event } from "../protocol.js";
import type { ComputeRace } from "../core/types.js";
import type { Store } from "../db/store.js";

export interface AppDeps {
  store: Store;
  compute: ComputeRace;
}

const STATUS_BY_RESULT = { created: 201, duplicate: 200, conflict: 409 } as const;

export function buildApp(deps: AppDeps, opts: { logger?: FastifyServerOptions["logger"] } = {}): FastifyInstance {
  const app = Fastify({
    // Default fastify request logging logs method/url/status only, never bodies.
    logger: opts.logger ?? false,
    bodyLimit: 1024 * 1024,
  });

  // Malformed JSON, body too large, wrong content type, etc. All responses stay JSON.
  app.setErrorHandler((err: Error & { statusCode?: number }, request, reply) => {
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 500;
    if (status >= 500) {
      request.log.error({ err }, "unhandled error");
      return reply.code(500).send({ error: "internal server error" });
    }
    return reply.code(status).send({ error: err.message, issues: [] });
  });

  app.post("/events", async (request, reply) => {
    const parsed = Event.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid event",
        issues: parsed.error.issues.map((i) => ({ path: i.path.map(String).join("."), message: i.message })),
      });
    }
    const result = await deps.store.insertEvent(parsed.data);
    const status = STATUS_BY_RESULT[result];
    if (result === "conflict") {
      return reply.code(status).send({ error: "an event with the same key and a different payload already exists" });
    }
    return reply.code(status).send({ status: result });
  });

  app.get<{ Params: { raceId: string } }>("/races/:raceId/results", async (request, reply) => {
    const input = await deps.store.loadRaceInput(request.params.raceId);
    if (!input) return reply.code(404).send({ error: "race not found" });
    return reply.code(200).send(deps.compute(input).results);
  });

  app.get<{ Params: { raceId: string } }>("/races/:raceId/report", async (request, reply) => {
    const input = await deps.store.loadRaceInput(request.params.raceId);
    if (!input) return reply.code(404).send({ error: "race not found" });
    return reply.code(200).send(deps.compute(input));
  });

  app.get("/health", async (request, reply) => {
    try {
      await deps.store.ping();
      return reply.code(200).send({ status: "ok" });
    } catch (err) {
      request.log.warn({ err }, "health check failed");
      return reply.code(503).send({ status: "db_unreachable" });
    }
  });

  return app;
}
