import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import {
  SmokeDebugRequestError,
  SmokeDebugTimeline,
  startSmokeDebugServer,
} from "../smoke/debug-server.js";

const token = "test-token-with-enough-entropy";

describe("smoke debug server", () => {
  it("authenticates probes and preserves bigint values", async () => {
    await Effect.runPromise(
      Effect.scoped(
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

          const unauthorized = yield* Effect.promise(() => fetch(`${server.url}/state`));
          expect(unauthorized.status).toBe(401);

          const response = yield* Effect.promise(() =>
            fetch(`${server.url}/state`, { headers: authorization() }),
          );
          expect(response.status).toBe(200);
          const body: unknown = yield* Effect.promise(() => response.json());
          expect(body).toStrictEqual({
            ok: true,
            result: { revision: "42" },
          });
        }),
      ),
    );
  });

  it("routes JSON input and reports typed request failures", async () => {
    await Effect.runPromise(
      Effect.scoped(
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
                    : Effect.fail(new SmokeDebugRequestError("radius is required")),
              },
            ],
          });

          const accepted = yield* Effect.promise(() =>
            fetch(`${server.url}/blocks/query`, {
              method: "POST",
              headers: {
                ...authorization(),
                "content-type": "application/json",
              },
              body: '{"radius":8}',
            }),
          );
          const acceptedBody: unknown = yield* Effect.promise(() => accepted.json());
          expect(acceptedBody).toStrictEqual({
            ok: true,
            result: { radius: 8 },
          });

          const rejected = yield* Effect.promise(() =>
            fetch(`${server.url}/blocks/query`, {
              method: "POST",
              headers: {
                ...authorization(),
                "content-type": "application/json",
              },
              body: "{}",
            }),
          );
          expect(rejected.status).toBe(400);
          const rejectedBody: unknown = yield* Effect.promise(() => rejected.json());
          expect(rejectedBody).toMatchObject({
            ok: false,
            error: { message: "radius is required" },
          });
        }),
      ),
    );
  });

  it("rejects oversized and malformed request bodies", async () => {
    await Effect.runPromise(
      Effect.scoped(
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
            Effect.promise(() =>
              fetch(`${server.url}/echo`, {
                method: "POST",
                headers: authorization(),
                body,
              }),
            );

          const oversized = yield* post('{"value":"more than sixteen bytes"}');
          expect(oversized.status).toBe(413);
          const oversizedBody: unknown = yield* Effect.promise(() => oversized.json());
          expect(oversizedBody).toStrictEqual({
            ok: false,
            error: { name: "SmokeDebugRequestError", message: "Request body exceeds 16 bytes" },
          });

          const malformed = yield* post("{");
          expect(malformed.status).toBe(400);
          const malformedBody: unknown = yield* Effect.promise(() => malformed.json());
          expect(malformedBody).toStrictEqual({
            ok: false,
            error: { name: "SmokeDebugRequestError", message: "Request body must be valid JSON" },
          });
        }),
      ),
    );
  });

  it("keeps a bounded and filterable diagnostic timeline", () => {
    const timeline = new SmokeDebugTimeline(3);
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
  });
});

function authorization(): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}
