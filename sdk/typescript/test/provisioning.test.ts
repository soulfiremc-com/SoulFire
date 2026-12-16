import { create } from "@bufbuild/protobuf";
import { Code, ConnectError, createRouterTransport } from "@connectrpc/connect";
import { Cause, Deferred, Effect, Exit, Fiber, FiberSet, Logger, Scope, Stream } from "effect";
import assert from "node:assert/strict";
import { describe, expect, vi } from "bun:test";
import { effectTest } from "./effect-test.js";
import { serveStream } from "./fake-rpc.js";
import { SoulFire as NodeSoulFire } from "../src/node.js";
import { SoulFire as BunSoulFire } from "../src/bun.js";
import * as LocalServer from "../src/local-server.js";
import { SoulFire } from "../src/client.js";
import { BotEventSchema, BotLiveService } from "../src/generated/soulfire/bot_live_pb.js";
import {
  type BotStatus,
  BotDesiredState,
  BotService,
  BotStatusSchema,
} from "../src/generated/soulfire/bot_pb.js";
import { MinecraftAccountProto_AccountTypeProto } from "../src/generated/soulfire/common_pb.js";
import {
  BotAuthentication,
  InstanceService,
  type InstanceGetOrCreateBotRequest,
  type InstanceGetOrCreateRequest,
} from "../src/generated/soulfire/instance_pb.js";
import { MCAuthService } from "../src/generated/soulfire/mc-auth_pb.js";
import { SdkService } from "../src/generated/soulfire/sdk_pb.js";

const server = (
  options: {
    running?: boolean;
    snapshot?: boolean;
    cleanupError?: Code;
    deleteError?: Code;
    /** Runs inside each delete request before it answers. */
    beforeDelete?: Effect.Effect<unknown>;
    /** Runs inside each stop request before it answers. */
    beforeStop?: Effect.Effect<unknown>;
  } = {},
) =>
  Effect.gen(function* () {
    // Connect handlers return a Promise. The fibers end with the test scope.
    const runPromise = yield* FiberSet.makeRuntimePromise();
    const instanceRequests: InstanceGetOrCreateRequest[] = [];
    const botRequests: InstanceGetOrCreateBotRequest[] = [];
    const states: BotDesiredState[] = [];
    const statuses = new Map<string, BotStatus>();
    const statusFor = (id: string) => {
      let status = statuses.get(id);
      if (!status) {
        status = create(BotStatusSchema, {
          profileId: "bot-id",
          desiredState: options.running ? BotDesiredState.RUNNING : BotDesiredState.STOPPED,
        });
        statuses.set(id, status);
      }
      return status;
    };
    const instanceIds = new Map<string, string>();
    let accounts = 0;
    let logins = 0;
    let subscriptions = 0;
    const deleted = new Set<string>();
    let accessRevoked = false;
    const transport = createRouterTransport(({ service }) => {
      service(SdkService, {
        handshake: () => ({
          identity: { id: "user-id" },
          apiVersion: { major: 1, minor: 0, patch: 0 },
          capabilities: [{ id: "instance.provisioning.v1", revision: 1 }],
        }),
      });
      service(InstanceService, {
        deleteInstance: (request) =>
          runPromise(
            Effect.gen(function* () {
              if (options.beforeDelete !== undefined) yield* options.beforeDelete;
              if (options.deleteError !== undefined)
                return yield* Effect.fail(new ConnectError("Delete rejected", options.deleteError));
              deleted.add(request.id);
              return {};
            }),
          ),
        getOrCreateInstance: (request) => {
          instanceRequests.push(request);
          let id = instanceIds.get(request.name);
          if (!id) {
            id = instanceIds.size === 0 ? "instance-id" : `instance-${instanceIds.size + 1}`;
            instanceIds.set(request.name, id);
          }
          return { id };
        },
        getOrCreateBot: (request) =>
          runPromise(
            Effect.gen(function* () {
              botRequests.push(request);
              if (
                request.auth === BotAuthentication.MICROSOFT &&
                accounts === 0 &&
                request.account === undefined
              ) {
                return yield* Effect.fail(new ConnectError("authenticate", Code.NotFound));
              }
              accounts = 1;
              return { botId: "bot-id" };
            }),
          ),
      });
      service(BotService, {
        getBotInfo: (request) => ({ status: statusFor(request.instanceId) }),
        setBotsDesiredState: (request) => {
          states.push(request.desiredState);
          return runPromise(
            Effect.gen(function* () {
              if (
                request.desiredState === BotDesiredState.STOPPED &&
                options.beforeStop !== undefined
              )
                yield* options.beforeStop;
              if (accessRevoked)
                return yield* Effect.fail(
                  new ConnectError("Access revoked", Code.PermissionDenied),
                );
              if (deleted.has(request.instanceId))
                return yield* Effect.fail(
                  new ConnectError("Cleanup rejected", options.cleanupError ?? Code.NotFound),
                );
              const status = statusFor(request.instanceId);
              status.desiredState = request.desiredState;
              return { bots: [status] };
            }),
          );
        },
      });
      service(BotLiveService, {
        watchBotEvents(request, context) {
          const status = statusFor(request.instanceId);
          subscriptions += 1;
          let active = true;
          const release = () => {
            if (active) {
              active = false;
              subscriptions -= 1;
            }
          };
          context.signal.addEventListener("abort", release, { once: true });
          const events = [create(BotEventSchema, { event: { case: "status", value: status } })];
          if (options.snapshot !== false)
            events.push(
              create(BotEventSchema, { event: { case: "snapshot", value: { health: 20 } } }),
            );
          return serveStream(
            Stream.fromIterable(events).pipe(
              // Ends once the call is cancelled.
              Stream.concat(Stream.never),
              Stream.ensuring(Effect.sync(release)),
            ),
            context,
          );
        },
      });
      service(MCAuthService, {
        loginDeviceCode() {
          logins += 1;
          return serveStream(
            Stream.make(
              {
                data: {
                  case: "deviceCode",
                  value: { verificationUri: "https://example.com/login", userCode: "123" },
                },
              },
              {
                data: {
                  case: "account",
                  value: {
                    type: MinecraftAccountProto_AccountTypeProto.MICROSOFT_JAVA_DEVICE_CODE,
                    profileId: "profile-id",
                    lastKnownName: "Player",
                    accountData: { case: "onlineChainJavaData", value: {} },
                  },
                },
              },
            ),
          );
        },
      });
    });
    return {
      connect: SoulFire.connect({ baseUrl: "http://localhost", transport }),
      instanceRequests,
      botRequests,
      revokeAccess: () => {
        accessRevoked = true;
      },
      states,
      get logins() {
        return logins;
      },
      get subscriptions() {
        return subscriptions;
      },
    };
  });

describe("named bot setup", () => {
  effectTest.each([NodeSoulFire, BunSoulFire])(
    "installs automatically and releases the managed server",
    (entry) =>
      Effect.gen(function* () {
        const fixture = yield* server();
        let closed = false;
        const close = Effect.sync(() => {
          closed = true;
        });
        const controller: LocalServer.LocalServerHandle = {
          info: {
            baseUrl: "http://localhost",
            directory: ".soulfire",
            jarPath: "server.jar",
            javaPath: "java",
            pid: 1,
            runDirectory: ".soulfire/server",
            version: "test",
          },
          token: "token",
          isRunning: () => !closed,
          logs: () => [],
          restart: () => Effect.void,
          stop: () => close,
          close: () => close,
        };
        // Restore the spies when the test scope closes, also after a failure.
        const install = yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi
              .spyOn(LocalServer, "installLocalServer")
              .mockReturnValue(
                Effect.acquireRelease(Effect.succeed(controller), (handle) => handle.close()),
              ),
          ),
          (spy) =>
            Effect.sync(() => {
              spy.mockRestore();
            }),
        );
        yield* Effect.acquireRelease(
          Effect.sync(() => vi.spyOn(SoulFire, "connectManaged").mockReturnValue(fixture.connect)),
          (spy) =>
            Effect.sync(() => {
              spy.mockRestore();
            }),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            const bot = yield* entry.createBot({
              server: "localhost:25565",
              username: "Builder",
            });
            expect(bot.state.player?.health).toBe(20);
            yield* bot.connect();
            expect(fixture.subscriptions).toBe(1);
          }),
        );
        expect(install).toHaveBeenCalledTimes(1);
        expect(fixture.states).toStrictEqual([BotDesiredState.RUNNING, BotDesiredState.STOPPED]);
        expect(closed).toBe(true);
      }),
  );

  effectTest("configures an offline bot and owns its start and observation", () =>
    Effect.gen(function* () {
      const fixture = yield* server();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* fixture.connect;
          const bot = yield* client.createBot({ server: "localhost:25565", username: "Builder" });
          expect(bot.state.player?.health).toBe(20);
          expect(fixture.subscriptions).toBe(1);
          const observation = yield* bot.observe();
          const observation1 = yield* bot.observe();
          expect(observation).toBe(observation1);
          expect(fixture.instanceRequests[0]).toMatchObject({
            name: "localhost:25565",
            server: "localhost:25565",
          });
          expect(fixture.botRequests[0]).toMatchObject({
            name: "Builder",
            username: "Builder",
            auth: BotAuthentication.OFFLINE,
          });
        }),
      );
      expect(fixture.states).toStrictEqual([BotDesiredState.RUNNING, BotDesiredState.STOPPED]);
      expect(fixture.subscriptions).toBe(0);
    }),
  );

  effectTest("keeps an already running bot running after scope exit", () =>
    Effect.gen(function* () {
      const fixture = yield* server({ running: true });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* fixture.connect;
          yield* client.createBot({ server: "localhost:25565", username: "Builder" });
        }),
      );
      expect(fixture.states).toStrictEqual([]);
      expect(fixture.subscriptions).toBe(0);
    }),
  );

  effectTest.each([Code.NotFound, Code.PermissionDenied, Code.Unavailable])(
    "releases owned startup after confirmed deletion without hiding explicit stop errors (%s)",
    (code) =>
      Effect.gen(function* () {
        const fixture = yield* server({ cleanupError: code });
        const exit = yield* Effect.gen(function* () {
          const client = yield* fixture.connect;
          const instance = yield* client.getOrCreateInstance("farm");
          const bot = yield* instance.getOrCreateBot("Builder");
          yield* client.instance(instance.id).delete();
          const error = yield* bot.stop().pipe(Effect.flip);
          expect(error).toMatchObject({ _tag: "SoulFireRpcError", code });
        }).pipe(Effect.scoped, Effect.exit);
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(fixture.states).toStrictEqual([BotDesiredState.RUNNING, BotDesiredState.STOPPED]);
        expect(fixture.subscriptions).toBe(0);
      }),
  );

  effectTest("still reports cleanup permission errors when no deletion succeeded", () =>
    Effect.gen(function* () {
      const fixture = yield* server();
      const exit = yield* Effect.gen(function* () {
        const client = yield* fixture.connect;
        yield* client.createBot({ server: "localhost:25565", username: "Builder" });
        fixture.revokeAccess();
      }).pipe(SoulFire.scoped, Effect.exit);
      assert.ok(Exit.isFailure(exit));
      expect(Cause.hasDies(exit.cause)).toBe(false);
      expect(Cause.squash(exit.cause)).toMatchObject({
        _tag: "SoulFireRpcError",
        code: Code.PermissionDenied,
      });
      expect(fixture.states).toStrictEqual([BotDesiredState.RUNNING, BotDesiredState.STOPPED]);
      expect(fixture.subscriptions).toBe(0);
    }),
  );

  effectTest("plain scopes log a failed stop and still close subscriptions", () =>
    Effect.gen(function* () {
      const fixture = yield* server();
      const errors: unknown[] = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Error") errors.push(message);
      });
      yield* Effect.gen(function* () {
        const client = yield* fixture.connect;
        yield* client.createBot({ server: "localhost:25565", username: "Builder" });
        fixture.revokeAccess();
      }).pipe(Effect.scoped, Effect.withLogger(logger));
      expect(errors).toStrictEqual([["Failed to stop the owned bot", "SoulFireRpcError"]]);
      expect(fixture.subscriptions).toBe(0);
    }),
  );

  effectTest("keeps cleanup ownership after a failed instance deletion", () =>
    Effect.gen(function* () {
      const fixture = yield* server({ deleteError: Code.Unavailable });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* fixture.connect;
          const instance = yield* client.getOrCreateInstance("farm");
          yield* instance.getOrCreateBot("Builder");
          const error = yield* instance.delete().pipe(Effect.flip);
          expect(error).toMatchObject({ code: Code.Unavailable });
        }),
      );
      expect(fixture.states).toStrictEqual([BotDesiredState.RUNNING, BotDesiredState.STOPPED]);
      expect(fixture.subscriptions).toBe(0);
    }),
  );

  effectTest("does not release ownership for a different instance", () =>
    Effect.gen(function* () {
      const fixture = yield* server();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* fixture.connect;
          const instance = yield* client.getOrCreateInstance("farm");
          yield* instance.getOrCreateBot("Builder");
          const other = yield* client.getOrCreateInstance("other");
          yield* other.delete();
        }),
      );
      expect(fixture.states).toStrictEqual([BotDesiredState.RUNNING, BotDesiredState.STOPPED]);
      expect(fixture.subscriptions).toBe(0);
    }),
  );

  effectTest.each([undefined, Code.Unavailable])(
    "settles pending deletion before cleanup (%s)",
    (deleteError) =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<undefined>();
        const proceed = yield* Deferred.make<undefined>();
        const fixture = yield* server({
          ...(deleteError === undefined ? {} : { deleteError }),
          beforeDelete: Effect.gen(function* () {
            yield* Deferred.succeed(entered, undefined);
            yield* Deferred.await(proceed);
          }),
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const client = yield* fixture.connect;
            const instance = yield* client.getOrCreateInstance("farm");
            const scope = yield* Effect.acquireRelease(Scope.make(), (value) =>
              Scope.close(value, Exit.void),
            );
            yield* instance.getOrCreateBot("Builder").pipe(Scope.provide(scope));
            yield* Effect.gen(function* () {
              const deleting = yield* Effect.forkChild(
                client.instance(instance.id).delete().pipe(Effect.exit),
              );
              yield* Deferred.await(entered);
              const closed = yield* Deferred.make<undefined>();
              const closing = yield* Scope.close(scope, Exit.void).pipe(
                Effect.ensuring(Deferred.succeed(closed, undefined)),
                Effect.forkChild,
              );
              yield* Effect.sleep("20 millis");
              const finished = yield* Deferred.isDone(closed);
              expect(finished).toBe(false);
              expect(fixture.states).toStrictEqual([BotDesiredState.RUNNING]);
              yield* Deferred.succeed(proceed, undefined);
              const deleted = yield* Fiber.join(deleting);
              expect(Exit.isSuccess(deleted)).toBe(deleteError === undefined);
              yield* Fiber.join(closing);
            }).pipe(Effect.ensuring(Deferred.succeed(proceed, undefined)));
          }),
        );
        expect(fixture.states).toStrictEqual(
          deleteError === undefined
            ? [BotDesiredState.RUNNING]
            : [BotDesiredState.RUNNING, BotDesiredState.STOPPED],
        );
        expect(fixture.subscriptions).toBe(0);
      }),
  );

  effectTest("keeps cleanup ownership when instance deletion is interrupted", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<undefined>();
      const proceed = yield* Deferred.make<undefined>();
      const fixture = yield* server({
        beforeDelete: Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(proceed);
        }),
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* fixture.connect;
          const instance = yield* client.getOrCreateInstance("farm");
          yield* instance.getOrCreateBot("Builder");
          const deleting = yield* Effect.forkChild(instance.delete());
          yield* Deferred.await(entered);
          yield* Fiber.interrupt(deleting);
        }),
      ).pipe(Effect.ensuring(Deferred.succeed(proceed, undefined)));
      expect(fixture.states).toStrictEqual([BotDesiredState.RUNNING, BotDesiredState.STOPPED]);
      expect(fixture.subscriptions).toBe(0);
    }),
  );

  effectTest("recognizes confirmed deletion while a cleanup stop is in flight", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<undefined>();
      const proceed = yield* Deferred.make<undefined>();
      const fixture = yield* server({
        cleanupError: Code.PermissionDenied,
        beforeStop: Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined);
          yield* Deferred.await(proceed);
        }),
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* fixture.connect;
          const instance = yield* client.getOrCreateInstance("farm");
          const scope = yield* Effect.acquireRelease(Scope.make(), (value) =>
            Scope.close(value, Exit.void),
          );
          yield* instance.getOrCreateBot("Builder").pipe(Scope.provide(scope));
          yield* Effect.gen(function* () {
            const closing = yield* Effect.forkChild(Scope.close(scope, Exit.void));
            yield* Deferred.await(entered);
            yield* client.instance(instance.id).delete();
            yield* Deferred.succeed(proceed, undefined);
            yield* Fiber.join(closing);
          }).pipe(Effect.ensuring(Deferred.succeed(proceed, undefined)));
        }),
      );
      expect(fixture.states).toStrictEqual([BotDesiredState.RUNNING, BotDesiredState.STOPPED]);
      expect(fixture.subscriptions).toBe(0);
    }),
  );

  effectTest("can provision accounts without connecting them", () =>
    Effect.gen(function* () {
      const fixture = yield* server();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* fixture.connect;
          const instance = yield* client.getOrCreateInstance("farm");
          const bots = yield* Effect.all(
            [
              instance.getOrCreateBot("Builder", { start: false }),
              instance.getOrCreateBot("Builder", { start: false }),
            ],
            { concurrency: 2 },
          );
          expect(bots[0].id).toBe(bots[1].id);
        }),
      );
      expect(fixture.states).toStrictEqual([]);
      expect(fixture.subscriptions).toBe(0);
    }),
  );

  effectTest("times out missing initial state and releases the started bot", () =>
    Effect.gen(function* () {
      const fixture = yield* server({ snapshot: false });
      const error = yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* fixture.connect;
          return yield* client.createBot({
            server: "localhost:25565",
            username: "Builder",
            readyTimeoutMs: 20,
          });
        }),
      ).pipe(Effect.flip);
      expect(error._tag).toBe("SoulFireTimeoutError");
      expect(fixture.states).toStrictEqual([BotDesiredState.RUNNING, BotDesiredState.STOPPED]);
      expect(fixture.subscriptions).toBe(0);
    }),
  );

  effectTest("authenticates new Microsoft accounts once and reuses the saved account", () =>
    Effect.gen(function* () {
      const fixture = yield* server();
      let codes = 0;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const client = yield* fixture.connect;
          const instance = yield* client.getOrCreateInstance("farm");
          const options = {
            auth: "microsoft",
            start: false,
            onDeviceCode: () =>
              Effect.sync(() => {
                codes += 1;
              }),
          } as const;
          yield* instance.getOrCreateBot("main-account", options);
          yield* instance.getOrCreateBot("main-account", options);
        }),
      );
      expect(codes).toBe(1);
      expect(fixture.logins).toBe(1);
      expect(fixture.botRequests[1]?.account?.lastKnownName).toBe("Player");
    }),
  );
});
