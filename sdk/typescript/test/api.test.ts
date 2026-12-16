import { create, createRegistry } from "@bufbuild/protobuf";
import { anyPack } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError, createRouterTransport } from "@connectrpc/connect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { Cause, Deferred, Effect, FiberSet, Stream } from "effect";
import { describe, expect, it, vi } from "bun:test";
import { effectTest, rejectionOf } from "./effect-test.js";
import { serveStream } from "./fake-rpc.js";

import { examplePlugin } from "../src/example-plugin.js";
import {
  BossBarEventKind,
  BotActionStatus,
  BotEventSchema,
  BotLiveService,
  EntityEventKind,
  PlayerListEventKind,
  ResourcePackEventKind,
  ScoreboardEventKind,
  WeatherEventKind,
} from "../src/generated/soulfire/bot_live_pb.js";
import { BotLiveStateSchema } from "../src/generated/soulfire/bot_pb.js";
import { UserRole } from "../src/generated/soulfire/common_pb.js";
import { PathfinderService, PathPlanStatus } from "../src/generated/soulfire/pathfinding_pb.js";
import {
  ExamplePluginService,
  file_soulfire_plugin_example_v1_example,
} from "../src/generated/soulfire/plugin/example/v1/example_pb.js";
import { PluginApiDescriptorSchema } from "../src/generated/soulfire/plugin_api_pb.js";
import {
  SdkService,
  SdkTransport,
  type SdkHandshakeRequest,
} from "../src/generated/soulfire/sdk_pb.js";
import {
  BotTaskEventSchema,
  BotTaskFailureSchema,
  BotTaskSchema,
  BotTaskService,
  BotTaskStatus,
  GoToTaskResultSchema,
  GoToTaskSchema,
} from "../src/generated/soulfire/task_pb.js";
import { SoulFire } from "../src/index.js";
import { operationError } from "../src/errors.js";
import { resolveRelease } from "../src/local-server.js";
import { goals } from "../src/pathfinding.js";
import { makeEffectHttpClientFetch } from "../src/platform.js";
import { ReflectivePlugin } from "../src/plugins.js";
import { emptyBotSessionState, reduceBotSessionState } from "../src/session.js";
import { objectContaining } from "./matchers.js";

describe("SoulFire", () => {
  effectTest("creates a scoped bot through the public connection hierarchy", () =>
    Effect.gen(function* () {
      const soulfire = yield* SoulFire.unauthenticated({
        baseUrl: "https://soulfire.example.com/",
        token: "token",
      });
      const bot = soulfire.instance("instance-id").bot("bot-id");
      expect(bot.instanceId).toBe("instance-id");
      expect(bot.id).toBe("bot-id");
      expect(soulfire.localServer).toBeUndefined();
      yield* soulfire.close();
    }),
  );

  effectTest("negotiates capabilities before returning a ready Promise client", () =>
    Effect.gen(function* () {
      let request: SdkHandshakeRequest | undefined;
      const transport = createRouterTransport(({ service }) => {
        service(SdkService, {
          handshake(value) {
            request = value;
            return handshakeResponse();
          },
        });
        registerExamplePlugin(service);
      });
      const soulfire = yield* SoulFire.connect({
        baseUrl: "https://soulfire.example.com",
        requiredCapabilities: ["plugin.rpc.v1"],
        requiredPlugins: [{ pluginId: "example", versionRange: "^1.0.0" }],
        transport,
      });
      expect(request).toMatchObject({
        sdkName: "@soulfiremc/sdk",
        minimumApiVersion: { major: 1, minor: 0, patch: 0 },
        maximumApiVersion: { major: 1, minor: 0, patch: 0 },
        requiredCapabilities: ["plugin.rpc.v1"],
        requiredPlugins: [
          {
            pluginId: "example",
            versionRange: "^1.0.0",
          },
        ],
      });
      expect(soulfire.server.id).toBe("server-id");
      expect(soulfire.capabilities.supports("plugin.rpc.v1")).toBe(true);
      const exampleDescriptor = yield* Effect.fromResult(
        soulfire.plugins.requireDescriptor("example"),
      );
      expect(exampleDescriptor.apiMajorVersion).toBe(1);
      const example = yield* soulfire.plugins.require(examplePlugin);
      expect((yield* example.echo("instance-id", "hello")).message).toBe("hello");
      yield* soulfire.close();
    }),
  );

  effectTest("preserves structured RPC diagnostics in the Effect error channel", () =>
    Effect.gen(function* () {
      const runPromise = yield* FiberSet.makeRuntimePromise();
      const transport = createRouterTransport(({ service }) => {
        service(BotLiveService, {
          sendChat() {
            return runPromise(
              Effect.fail(
                new ConnectError(
                  "temporarily unavailable",
                  Code.Unavailable,
                  new Headers({ "x-request-id": "request-42" }),
                ),
              ),
            );
          },
        });
      });
      const soulfire = yield* SoulFire.unauthenticated({
        baseUrl: "https://soulfire.example.com",
        transport,
      });
      const error = yield* Effect.flip(
        soulfire.instance("instance-id").bot("bot-id").sendChat("hello"),
      );
      expect(error).toMatchObject({
        _tag: "SoulFireRpcError",
        operation: "SoulFireBot.sendChat",
        code: Code.Unavailable,
        requestId: "request-42",
        retryable: true,
      });
      expect(error.message).toBe("[unavailable] temporarily unavailable");
      yield* soulfire.close();
    }),
  );

  effectTest("preserves task failure messages in the Effect error channel", () =>
    Effect.gen(function* () {
      const transport = createRouterTransport(({ service }) => {
        service(BotTaskService, {
          startBotTask(request) {
            return create(BotTaskSchema, {
              taskId: "task-id",
              instanceId: request.instanceId,
              botId: request.botId,
              status: BotTaskStatus.RUNNING,
              revision: 1n,
            });
          },
          watchBotTask() {
            return serveStream(
              Stream.make(
                create(BotTaskEventSchema, {
                  task: create(BotTaskSchema, {
                    taskId: "task-id",
                    instanceId: "instance-id",
                    botId: "bot-id",
                    status: BotTaskStatus.FAILED,
                    revision: 2n,
                    failure: create(BotTaskFailureSchema, {
                      code: "INVALID_ARGUMENT",
                      message: "radius must not exceed 128.0",
                      retryable: false,
                    }),
                  }),
                }),
              ),
            );
          },
        });
      });
      const soulfire = yield* SoulFire.unauthenticated({
        baseUrl: "https://soulfire.example.com",
        transport,
      });
      const task = yield* soulfire
        .instance("instance-id")
        .bot("bot-id")
        .tasks.start(GoToTaskSchema, {}, GoToTaskResultSchema);
      const error = yield* Effect.flip(task.result());
      expect(error).toMatchObject({
        _tag: "SoulFireTaskFailed",
        message: "radius must not exceed 128.0",
        task: {
          taskId: "task-id",
          status: BotTaskStatus.FAILED,
          failure: {
            code: "INVALID_ARGUMENT",
            message: "radius must not exceed 128.0",
          },
        },
      });
      yield* soulfire.close();
    }),
  );

  effectTest("exposes scoped Effect connection ergonomics", () =>
    Effect.gen(function* () {
      const transport = createRouterTransport(({ service }) => {
        service(SdkService, {
          handshake() {
            return handshakeResponse();
          },
        });
        registerExamplePlugin(service);
        service(BotLiveService, {
          sendChat() {
            return {
              result: {
                actionId: "00000000-0000-0000-0000-000000000002",
                status: BotActionStatus.COMPLETED,
              },
            };
          },
        });
        service(BotTaskService, {
          startBotTask(request) {
            return create(BotTaskSchema, {
              taskId: "task-id",
              instanceId: request.instanceId,
              botId: request.botId,
              status: BotTaskStatus.RUNNING,
              revision: 1n,
            });
          },
          watchBotTask() {
            return serveStream(
              Stream.make(
                create(BotTaskEventSchema, {
                  task: create(BotTaskSchema, {
                    taskId: "task-id",
                    instanceId: "instance-id",
                    botId: "bot-id",
                    status: BotTaskStatus.COMPLETED,
                    revision: 2n,
                    result: anyPack(GoToTaskResultSchema, create(GoToTaskResultSchema)),
                  }),
                }),
              ),
            );
          },
        });
        service(PathfinderService, {
          planPath() {
            return {
              plan: {
                status: PathPlanStatus.COMPLETE,
                start: {
                  x: 0,
                  y: 64,
                  z: 0,
                  dimension: "minecraft:overworld",
                },
                steps: [],
                blocksToBreak: [],
                blocksToPlace: [],
                maximumTicks: 0n,
                partialReason: undefined,
              },
            };
          },
        });
      });
      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const soulfire = yield* SoulFire.connect({
            baseUrl: "https://soulfire.example.com",
            transport,
          });
          const action = yield* soulfire.instance("instance-id").bot("bot-id").sendChat("hello");
          const example = yield* soulfire.plugins.require(examplePlugin);
          const echoed = yield* example.echo("instance-id", "effect");
          const task = yield* soulfire
            .instance("instance-id")
            .bot("bot-id")
            .tasks.start(GoToTaskSchema, {}, GoToTaskResultSchema);
          const taskResult = yield* task.result();
          const plan = yield* soulfire
            .instance("instance-id")
            .bot("bot-id")
            .pathfinder.plan(goals.block({ x: 4, y: 64, z: -2 }));
          const ticks = yield* Stream.runCollect(example.watchTicks("instance-id", 3));
          return {
            actionId: action.actionId,
            echoed: echoed.message,
            ticks: [...ticks].map((tick) => tick.sequence),
            taskResultType: taskResult.$typeName,
            pathStatus: plan.status,
            serverId: soulfire.server.id,
            hasPluginRpc: soulfire.capabilities.supports("plugin.rpc.v1"),
          };
        }),
      );
      expect(result).toStrictEqual({
        actionId: "00000000-0000-0000-0000-000000000002",
        echoed: "effect",
        serverId: "server-id",
        hasPluginRpc: true,
        ticks: [1, 2, 3],
        taskResultType: "soulfire.v1.GoToTaskResult",
        pathStatus: PathPlanStatus.COMPLETE,
      });
    }),
  );

  effectTest("invokes unknown plugin unary and streaming methods reflectively", () =>
    Effect.gen(function* () {
      const transport = createRouterTransport(({ service }) => {
        registerExamplePlugin(service);
      });
      const plugin = new ReflectivePlugin(
        create(PluginApiDescriptorSchema, {
          pluginId: "example",
          pluginVersion: "1.0.0",
          services: [
            {
              name: "ExamplePluginService",
              fullName: "soulfire.plugin.example.v1.ExamplePluginService",
            },
          ],
        }),
        createRegistry(file_soulfire_plugin_example_v1_example),
        transport,
      );
      const response = yield* plugin.call(
        "soulfire.plugin.example.v1.ExamplePluginService",
        "Echo",
        { instanceId: "instance-id", message: "reflective" },
      );
      const collected = yield* plugin
        .stream("soulfire.plugin.example.v1.ExamplePluginService", "WatchTicks", {
          instanceId: "instance-id",
          count: 3,
        })
        .pipe(
          Stream.map((tick) => tick.json),
          Stream.runCollect,
        );
      const ticks = [...collected];
      expect(response).toMatchObject({
        typeName: "soulfire.plugin.example.v1.EchoResponse",
        json: { message: "reflective" },
      });
      expect(ticks).toStrictEqual([{ sequence: 1 }, { sequence: 2 }, { sequence: 3 }]);
    }),
  );

  effectTest("closes bodyless Fetch responses without waiting for a reader", () =>
    Effect.gen(function* () {
      for (const status of [200, 204, 205, 304]) {
        let releases = 0;
        const fetch = makeEffectHttpClientFetch(
          HttpClient.make((request, _url, signal) => {
            signal.addEventListener("abort", () => {
              releases += 1;
            });
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(null, { status, headers: { etag: "abc" } }),
              ),
            );
          }),
        );
        const response = yield* Effect.promise(() =>
          fetch("https://soulfire.example.com/", {
            method: status === 200 ? "HEAD" : "GET",
          }),
        );
        expect(response.status).toBe(status);
        expect(response.headers.get("etag")).toBe("abc");
        expect(response.body).toBeNull();
        expect(releases).toBe(1);
      }
    }),
  );

  effectTest("cancelling a partially read Fetch body releases the transport once", () =>
    Effect.gen(function* () {
      let releases = 0;
      const fetch = makeEffectHttpClientFetch(
        HttpClient.make((request, _url, signal) => {
          signal.addEventListener("abort", () => {
            releases += 1;
          });
          const body = new ReadableStream<Uint8Array>({
            start(stream) {
              stream.enqueue(new Uint8Array([1]));
            },
          });
          return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(body)));
        }),
      );
      const response = yield* Effect.promise(() => fetch("https://soulfire.example.com/"));
      const reader = yield* Effect.fromNullishOr(response.body?.getReader());
      yield* Effect.promise(() => reader.read());
      expect(releases).toBe(0);
      yield* Effect.promise(() => reader.cancel());
      yield* Effect.promise(() => reader.cancel());
      expect(releases).toBe(1);
    }),
  );

  effectTest("closes the transport when Fetch rejects an invalid response status", () =>
    Effect.gen(function* () {
      let releases = 0;
      const fetch = makeEffectHttpClientFetch(
        HttpClient.make((request, _url, signal) => {
          signal.addEventListener("abort", () => {
            releases += 1;
          });
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.error()));
        }),
      );
      yield* rejectionOf(() => fetch("https://soulfire.example.com/"));
      expect(releases).toBe(1);
    }),
  );

  effectTest("adapts an Effect Platform HTTP client to ConnectRPC fetch", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const httpClient = HttpClient.make((request, url) => {
        requests.push(`${request.method} ${url.pathname}`);
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response("ok", {
              headers: { "X-Test": "effect-platform" },
              status: 201,
            }),
          ),
        );
      });
      const fetch = makeEffectHttpClientFetch(httpClient);
      const response = yield* Effect.promise(() =>
        fetch("https://soulfire.example.com/soulfire.v1.SdkService/Handshake", {
          body: new Uint8Array([1, 2, 3]),
          method: "POST",
        }),
      );
      expect(requests).toStrictEqual(["POST /soulfire.v1.SdkService/Handshake"]);
      expect(response.status).toBe(201);
      expect(response.headers.get("X-Test")).toBe("effect-platform");
      const body1 = yield* Effect.tryPromise({
        try: () => response.text(),
        catch: (cause) => new Cause.UnknownError(cause, "Failed to read text in test"),
      });
      expect(body1).toBe("ok");
    }),
  );

  effectTest(
    "rejects Fetch calls with the request's abort reason before the headers arrive",
    () => {
      const controller = new AbortController();
      return Effect.gen(function* () {
        const fetch = makeEffectHttpClientFetch(HttpClient.make(() => Effect.never));
        const reason = new Error("stopped");
        const pending = fetch("https://soulfire.example.com/", { signal: controller.signal });
        controller.abort(reason);
        const error = yield* rejectionOf(() => pending);
        expect(error).toBe(reason);
      });
    },
  );

  effectTest("keeps a non-Error abort reason on the Fetch rejection", () => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const fetch = makeEffectHttpClientFetch(HttpClient.make(() => Effect.never));
      const reason = { route: "offline" };
      const pending = fetch("https://soulfire.example.com/", { signal: controller.signal });
      controller.abort(reason);
      const error = yield* rejectionOf(() => pending);
      expect(error).toMatchObject({ _tag: "FetchRejection", cause: reason });
    });
  });

  effectTest("rejects Fetch calls with methods that the HTTP client does not support", () =>
    Effect.gen(function* () {
      const fetch = makeEffectHttpClientFetch(HttpClient.make(() => Effect.never));
      const error = yield* rejectionOf(() =>
        fetch("https://soulfire.example.com/", { method: "PROPFIND" }),
      );
      expect(error).toBeInstanceOf(TypeError);
    }),
  );

  effectTest("aborts the HTTP request when the Fetch signal aborts between body reads", () => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const submitAbort = yield* FiberSet.makeRuntime();
      const transportAborted = yield* Deferred.make<boolean>();
      const httpClient = HttpClient.make((request, _url, signal) => {
        signal.addEventListener(
          "abort",
          () => {
            transportAborted.pipe(Deferred.succeed(true), submitAbort);
          },
          { once: true },
        );
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              new ReadableStream<Uint8Array>({
                start(body) {
                  body.enqueue(new Uint8Array([1]));
                  body.enqueue(new Uint8Array([2]));
                },
              }),
            ),
          ),
        );
      });
      const fetch = makeEffectHttpClientFetch(httpClient);
      const response = yield* Effect.promise(() =>
        fetch("https://soulfire.example.com/", { signal: controller.signal }),
      );
      const reader = yield* Effect.fromNullishOr(response.body?.getReader());
      yield* Effect.promise(() => reader.read());
      // Let the body fill its queue, so nothing reads it when the signal aborts, as when a
      // stream consumer stops early.
      yield* Effect.sleep("10 millis");
      controller.abort(new Error("stopped"));
      yield* Deferred.await(transportAborted).pipe(Effect.timeout("1 second"));
    });
  });

  effectTest("errors the Fetch response body when the request aborts while it streams", () => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const httpClient = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(
              new ReadableStream<Uint8Array>({
                start(body) {
                  body.enqueue(new Uint8Array([1]));
                },
              }),
            ),
          ),
        ),
      );
      const fetch = makeEffectHttpClientFetch(httpClient);
      const reason = new Error("stopped");
      const response = yield* Effect.promise(() =>
        fetch("https://soulfire.example.com/", { signal: controller.signal }),
      );
      const reader = yield* Effect.fromNullishOr(response.body?.getReader());
      const first = yield* Effect.promise(() => reader.read());
      expect(first.value).toStrictEqual(new Uint8Array([1]));
      controller.abort(reason);
      const error = yield* rejectionOf(() => reader.read());
      expect(error).toBe(reason);
    });
  });

  effectTest("maintains synchronized session state from snapshots and deltas", () =>
    Effect.gen(function* () {
      const deltaGate = yield* Deferred.make<undefined>();
      const transport = createRouterTransport(({ service }) => {
        service(SdkService, {
          handshake() {
            return handshakeResponse();
          },
        });
        service(BotLiveService, {
          watchBotEvents(_request, context) {
            return serveStream(
              Stream.make(
                create(BotEventSchema, {
                  envelope: {
                    botId: "bot-id",
                    sequence: 1n,
                    snapshotRevision: 1n,
                    streamEpoch: "00000000-0000-0000-0000-000000000001",
                  },
                  event: {
                    case: "snapshot",
                    value: create(BotLiveStateSchema, {
                      health: 20,
                      maxHealth: 20,
                      x: 1,
                      y: 64,
                      z: 2,
                    }),
                  },
                }),
              ).pipe(
                Stream.concat(Stream.fromEffectDrain(deltaGate.pipe(Deferred.await))),
                Stream.concat(
                  Stream.make(
                    create(BotEventSchema, {
                      envelope: {
                        botId: "bot-id",
                        sequence: 2n,
                        snapshotRevision: 1n,
                        streamEpoch: "00000000-0000-0000-0000-000000000001",
                      },
                      event: {
                        case: "stateDelta",
                        value: {
                          health: 14,
                          x: 3,
                        },
                      },
                    }),
                  ),
                ),
                Stream.concat(Stream.never),
              ),
              context,
            );
          },
        });
      });
      const soulfire = yield* SoulFire.connect({
        baseUrl: "https://soulfire.example.com",
        transport,
      });
      const session = yield* soulfire.instance("instance-id").bot("bot-id").observe();
      expect(session.state.player?.health).toBe(20);
      const delta = session.once("stateDelta");
      yield* Deferred.succeed(deltaGate, undefined);
      yield* delta;
      expect(session.state.player).toMatchObject({
        health: 14,
        maxHealth: 20,
        x: 3,
        y: 64,
        z: 2,
      });
      expect(session.state.sequence).toBe(2n);
      yield* session.close();
      yield* soulfire.close();
    }),
  );

  effectTest("keeps bot event watches open past the client's default timeout", () =>
    Effect.gen(function* () {
      const deadlines: (number | undefined)[] = [];
      const transport = createRouterTransport(
        ({ service }) => {
          service(SdkService, {
            handshake() {
              return handshakeResponse();
            },
          });
          service(BotLiveService, {
            watchBotEvents(_request, context) {
              deadlines.push(context.timeoutMs());
              return serveStream(
                Stream.fromEffectDrain(Effect.sleep("100 millis")).pipe(
                  Stream.concat(
                    Stream.make(
                      create(BotEventSchema, {
                        envelope: { botId: "bot-id", sequence: 1n, streamEpoch: "epoch" },
                        event: { case: "heartbeat", value: {} },
                      }),
                    ),
                  ),
                  Stream.concat(Stream.never),
                ),
                context,
              );
            },
          });
        },
        { transport: { defaultTimeoutMs: 20 } },
      );
      const soulfire = yield* SoulFire.connect({
        baseUrl: "https://soulfire.example.com",
        transport,
      });
      const bot = soulfire.instance("instance-id").bot("bot-id");
      const event = yield* bot.events().pipe(Stream.runHead);
      const session = yield* bot.observe({ filter: {} });
      expect(event._tag).toBe("Some");
      expect(session.state.sequence).toBe(1n);
      expect(deadlines).toStrictEqual([undefined, undefined]);
      yield* session.close();
      yield* soulfire.close();
    }),
  );

  effectTest("indexes semantic entity and block snapshots from live events", () =>
    Effect.gen(function* () {
      const worldEventGate = yield* Deferred.make<undefined>();
      const transport = createRouterTransport(({ service }) => {
        service(SdkService, {
          handshake() {
            return handshakeResponse();
          },
        });
        service(BotLiveService, {
          watchBotEvents(_request, context) {
            return serveStream(
              Stream.make(
                create(BotEventSchema, {
                  envelope: {
                    botId: "bot-id",
                    sequence: 1n,
                    snapshotRevision: 1n,
                    streamEpoch: "00000000-0000-0000-0000-000000000001",
                  },
                  event: {
                    case: "snapshot",
                    value: create(BotLiveStateSchema, {}),
                  },
                }),
              ).pipe(
                Stream.concat(Stream.fromEffectDrain(worldEventGate.pipe(Deferred.await))),
                Stream.concat(
                  Stream.make(
                    create(BotEventSchema, {
                      envelope: {
                        botId: "bot-id",
                        sequence: 2n,
                        snapshotRevision: 2n,
                        streamEpoch: "00000000-0000-0000-0000-000000000001",
                      },
                      event: {
                        case: "entityEvent",
                        value: {
                          kind: EntityEventKind.ENTITY_EVENT_SPAWN,
                          entity: {
                            entityId: 42,
                            entityType: "minecraft:zombie",
                            position: { x: 2, y: 64, z: 3 },
                          },
                          snapshot: {
                            reference: {
                              connectionEpoch: "00000000-0000-0000-0000-000000000002",
                              networkId: 42,
                            },
                            entityType: "minecraft:zombie",
                            health: 20,
                          },
                        },
                      },
                    }),
                    create(BotEventSchema, {
                      envelope: {
                        botId: "bot-id",
                        sequence: 3n,
                        snapshotRevision: 3n,
                        streamEpoch: "00000000-0000-0000-0000-000000000001",
                      },
                      event: {
                        case: "blockUpdate",
                        value: {
                          position: {
                            dimension: "minecraft:overworld",
                            x: 1,
                            y: 64,
                            z: 2,
                          },
                          oldBlockId: "minecraft:stone",
                          newBlockId: "minecraft:oak_log",
                          block: {
                            blockId: "minecraft:oak_log",
                            properties: { axis: "y" },
                          },
                        },
                      },
                    }),
                  ),
                ),
                Stream.concat(Stream.never),
              ),
              context,
            );
          },
        });
      });
      const soulfire = yield* SoulFire.connect({
        baseUrl: "https://soulfire.example.com",
        transport,
      });
      const session = yield* soulfire.instance("instance-id").bot("bot-id").observe();
      const blockUpdate = session.once("blockUpdate");
      yield* Deferred.succeed(worldEventGate, undefined);
      yield* blockUpdate;
      expect(session.state.entitySnapshots.get(42)).toMatchObject({
        entityType: "minecraft:zombie",
        health: 20,
      });
      expect(session.state.blockSnapshots.get("minecraft:overworld:1:64:2")).toMatchObject({
        blockId: "minecraft:oak_log",
        properties: { axis: "y" },
      });
      yield* session.close();
      yield* soulfire.close();
    }),
  );

  it("reduces environment, social, boss-bar, and scoreboard state", () => {
    let state = emptyBotSessionState();
    state = reduceBotSessionState(
      state,
      create(BotEventSchema, {
        event: {
          case: "environment",
          value: {
            change: {
              case: "weather",
              value: {
                kind: WeatherEventKind.WEATHER_EVENT_STARTED_RAINING,
              },
            },
          },
        },
      }),
    );
    state = reduceBotSessionState(
      state,
      create(BotEventSchema, {
        event: {
          case: "playerList",
          value: {
            kind: PlayerListEventKind.PLAYER_LIST_EVENT_UPSERT,
            entries: [
              {
                changedFields: ["add_player"],
                latencyMs: 42,
                profileId: "00000000-0000-0000-0000-000000000042",
                profileName: "Alex",
              },
            ],
          },
        },
      }),
    );
    state = reduceBotSessionState(
      state,
      create(BotEventSchema, {
        event: {
          case: "bossBar",
          value: {
            bossBarId: "00000000-0000-0000-0000-000000000043",
            kind: BossBarEventKind.BOSS_BAR_EVENT_ADD,
            name: { plainText: "Raid" },
            progress: 0.75,
          },
        },
      }),
    );
    state = reduceBotSessionState(
      state,
      create(BotEventSchema, {
        event: {
          case: "scoreboard",
          value: {
            displayName: { plainText: "Kills" },
            kind: ScoreboardEventKind.SCOREBOARD_EVENT_OBJECTIVE_ADD,
            objectiveName: "kills",
            renderType: "integer",
          },
        },
      }),
    );
    state = reduceBotSessionState(
      state,
      create(BotEventSchema, {
        event: {
          case: "resourcePack",
          value: {
            kind: ResourcePackEventKind.RESOURCE_PACK_EVENT_OFFERED,
            packId: "00000000-0000-0000-0000-000000000044",
            required: true,
            url: "https://example.com/pack.zip",
          },
        },
      }),
    );
    state = reduceBotSessionState(
      state,
      create(BotEventSchema, {
        event: {
          case: "scoreboard",
          value: {
            kind: ScoreboardEventKind.SCOREBOARD_EVENT_SCORE_SET,
            objectiveName: "kills",
            owner: "Alex",
            score: 7,
          },
        },
      }),
    );

    expect(state.environment.raining).toBe(true);
    expect(state.playerList.get("00000000-0000-0000-0000-000000000042")).toMatchObject({
      latencyMs: 42,
      profileName: "Alex",
    });
    expect(state.bossBars.get("00000000-0000-0000-0000-000000000043")).toMatchObject({
      name: { plainText: "Raid" },
      progress: 0.75,
    });
    expect(state.scoreboard.objectives.get("kills")).toMatchObject({
      displayName: { plainText: "Kills" },
      renderType: "integer",
    });
    expect(state.scoreboard.scores.get("kills\u0000Alex")).toMatchObject({
      owner: "Alex",
      score: 7,
    });
    expect(state.resourcePacks.get("00000000-0000-0000-0000-000000000044")).toMatchObject({
      required: true,
      url: "https://example.com/pack.zip",
    });
  });
});

function handshakeResponse() {
  return {
    serverId: "server-id",
    soulfireVersion: "3.0.0",
    commitHash: "commit",
    branchName: "main",
    apiVersion: { major: 1, minor: 0, patch: 0 },
    nativeMinecraftVersion: "1.21.11",
    supportedMinecraftVersions: ["1.21.11"],
    transports: [SdkTransport.GRPC_WEB],
    capabilities: [{ id: "plugin.rpc.v1", revision: 1 }],
    plugins: [
      {
        pluginId: "example",
        pluginVersion: "1.0.0",
        apiMajorVersion: 1,
        services: [
          {
            fullName: "soulfire.plugin.example.v1.ExamplePluginService",
            methods: [],
            name: "ExamplePluginService",
          },
        ],
        permissions: [],
        eventTypeUrls: [],
        taskTypeUrls: [],
        taskTypes: [],
      },
    ],
    limits: [{ id: "grpc.request_bytes", value: 1024n }],
    identity: {
      id: "00000000-0000-0000-0000-000000000001",
      username: "developer",
      email: "dev@example.com",
      role: UserRole.ADMIN,
      grantedGlobalPermissions: ["READ_CLIENT_DATA"],
    },
  };
}

function registerExamplePlugin(
  service: Parameters<Parameters<typeof createRouterTransport>[0]>[0]["service"],
): void {
  service(ExamplePluginService, {
    echo(request) {
      return { message: request.message };
    },
    watchTicks(request) {
      return serveStream(
        Stream.range(1, request.count).pipe(Stream.map((sequence) => ({ sequence }))),
      );
    },
  });
}

const installReleaseError = (cause: unknown) => operationError("install.release", cause);

describe("release resolution", () => {
  effectTest("uses the latest official SoulFire release by default", () =>
    Effect.gen(function* () {
      const fetch = vi.fn<() => Promise<Response>>(() =>
        Promise.resolve(
          Response.json({
            assets: [],
            tag_name: "2.9.1",
          }),
        ),
      );
      const release = yield* resolveRelease(undefined, fetch, installReleaseError);
      expect(release.tag_name).toBe("2.9.1");
      expect(fetch).toHaveBeenCalledWith(
        "https://api.github.com/repos/soulfiremc-com/SoulFire/releases/latest",
        objectContaining({
          headers: objectContaining({
            "User-Agent": "@soulfiremc/sdk",
          }),
        }),
      );
    }),
  );

  effectTest("escapes an explicitly requested release tag", () =>
    Effect.gen(function* () {
      const fetch = vi.fn<() => Promise<Response>>(() =>
        Promise.resolve(
          Response.json({
            assets: [],
            tag_name: "release/candidate",
          }),
        ),
      );
      yield* resolveRelease("release/candidate", fetch, installReleaseError);
      expect(fetch).toHaveBeenCalledWith(
        "https://api.github.com/repos/soulfiremc-com/SoulFire/releases/tags/release%2Fcandidate",
        expect.anything(),
      );
    }),
  );
});
