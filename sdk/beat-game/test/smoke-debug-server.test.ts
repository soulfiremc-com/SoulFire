import { Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect";
import { SecureRandom } from "effect/crypto";
import { FetchHttpClient, HttpBody, HttpClient } from "effect/http";
import { describe, expect } from "bun:test";
import { effectTest } from "../../typescript/test/effect-test.js";

import {
  smokeDebugRequestError,
  SmokeDebugTimeline,
  startSmokeDebugServer,
} from "../smoke/debug-server.js";

const token = "test-token-with-enough-entropy";
const testLayer = Layer.mergeAll(SecureRandom.layerWebCrypto, FetchHttpClient.layer);

describe("smoke debug server", () => {
  effectTest("rejects an empty debug timeline", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(SmokeDebugTimeline.make(0));
      expect(error._tag).toBe("SmokeDebugServerError");
    }),
  );

  effectTest(
    "authenticates probes and preserves bigint values",
    () =>
      Effect.gen(function* () {
        const server = yield* startSmokeDebugServer({
          port: 0,
          token,
          operations: [
            {
              method: "GET",
              path: "/state",
              description: "Read state",
              execute: () => Effect.succeed({ revision: 42n }),
            },
          ],
        });

        const unauthorized = yield* HttpClient.get(`${server.url}/state`);
        expect(unauthorized.status).toBe(401);

        const response = yield* HttpClient.get(`${server.url}/state`, {
          headers: authorization(),
        });
        expect(response.status).toBe(200);
        const body: unknown = yield* response.json;
        expect(body).toStrictEqual({
          ok: true,
          result: { revision: "42" },
        });
      }),
    { layer: testLayer },
  );

  effectTest(
    "routes JSON input and reports typed request failures",
    () =>
      Effect.gen(function* () {
        const server = yield* startSmokeDebugServer({
          port: 0,
          token,
          operations: [
            {
              method: "POST",
              path: "/blocks/query",
              description: "Query blocks",
              execute: (input) =>
                typeof input === "object" && input !== null && "radius" in input
                  ? Effect.succeed(input)
                  : Effect.fail(smokeDebugRequestError("radius is required")),
            },
          ],
        });

        const accepted = yield* HttpClient.post(`${server.url}/blocks/query`, {
          headers: authorization(),
          body: HttpBody.text('{"radius":8}', "application/json"),
        });
        const acceptedBody: unknown = yield* accepted.json;
        expect(acceptedBody).toStrictEqual({
          ok: true,
          result: { radius: 8 },
        });

        const rejected = yield* HttpClient.post(`${server.url}/blocks/query`, {
          headers: authorization(),
          body: HttpBody.text("{}", "application/json"),
        });
        expect(rejected.status).toBe(400);
        const rejectedBody: unknown = yield* rejected.json;
        expect(rejectedBody).toMatchObject({
          ok: false,
          error: { message: "radius is required" },
        });
      }),
    { layer: testLayer },
  );

  effectTest(
    "rejects oversized and malformed request bodies",
    () =>
      Effect.gen(function* () {
        const server = yield* startSmokeDebugServer({
          port: 0,
          token,
          maximumBodyBytes: 16,
          operations: [
            {
              method: "POST",
              path: "/echo",
              description: "Echo input",
              execute: (input) => Effect.succeed(input),
            },
          ],
        });
        const post = (body: string) =>
          HttpClient.post(`${server.url}/echo`, {
            headers: authorization(),
            body: HttpBody.text(body),
          });

        const oversized = yield* post('{"value":"more than sixteen bytes"}');
        expect(oversized.status).toBe(413);
        const oversizedBody: unknown = yield* oversized.json;
        expect(oversizedBody).toStrictEqual({
          ok: false,
          error: { name: "SmokeDebugRequestError", message: "Request body exceeds 16 bytes" },
        });

        const malformed = yield* post("{");
        expect(malformed.status).toBe(400);
        const malformedBody: unknown = yield* malformed.json;
        expect(malformedBody).toStrictEqual({
          ok: false,
          error: { name: "SmokeDebugRequestError", message: "Request body must be valid JSON" },
        });
      }),
    { layer: testLayer },
  );

  effectTest(
    "generates a URL-safe token when none is configured",
    () =>
      Effect.gen(function* () {
        const server = yield* startSmokeDebugServer({ port: 0, operations: [] });
        expect(server.token).toMatch(/^[\w-]{43}$/u);
        const response = yield* HttpClient.get(server.url, {
          headers: { authorization: `Bearer ${server.token}` },
        });
        expect(response.status).toBe(200);
      }),
    { layer: testLayer },
  );

  effectTest(
    "interrupts running requests when its scope closes",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<undefined>();
        const interrupted = yield* Deferred.make<undefined>();
        const scope = yield* Scope.make();
        const server = yield* startSmokeDebugServer({
          port: 0,
          token,
          operations: [
            {
              method: "GET",
              path: "/wait",
              description: "Wait forever",
              execute: () =>
                Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                ),
            },
          ],
        }).pipe(Scope.provide(scope));
        const request = yield* HttpClient.get(`${server.url}/wait`, {
          headers: authorization(),
        }).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* Scope.close(scope, Exit.void);
        yield* Deferred.await(interrupted);
        const response = yield* Fiber.await(request);
        expect(Exit.isFailure(response)).toBe(true);
      }).pipe(Effect.timeout("5 seconds")),
    { layer: testLayer },
  );

  effectTest("keeps a bounded and filterable diagnostic timeline", () =>
    Effect.gen(function* () {
      const timeline = yield* SmokeDebugTimeline.make(3);
      timeline.append({ kind: "pathfind-started", id: 1 });
      timeline.append({ kind: "primitive-started", id: 2 });
      timeline.append({ kind: "pathfind-failed", id: 3 });
      timeline.append({ kind: "pathfind-started", id: 4 });

      expect(timeline.query()).toStrictEqual([
        { kind: "primitive-started", id: 2 },
        { kind: "pathfind-failed", id: 3 },
        { kind: "pathfind-started", id: 4 },
      ]);
      expect(
        timeline.query({
          kinds: ["pathfind-started", "pathfind-failed"],
          limit: 2,
        }),
      ).toStrictEqual([
        { kind: "pathfind-failed", id: 3 },
        { kind: "pathfind-started", id: 4 },
      ]);
    }),
  );
});

function authorization(): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}
