import { create, type MessageInitShape } from "@bufbuild/protobuf";
import { anyPack } from "@bufbuild/protobuf/wkt";
import { createRouterTransport } from "@connectrpc/connect";
import { Deferred, Effect, Fiber, FiberSet, Stream } from "effect";
import { describe, expect } from "bun:test";
import { effectTest } from "./effect-test.js";
import { serveStream } from "./fake-rpc.js";

import {
  BotConnectionPhase,
  BotDesiredState,
  BotRuntimeState,
  BotService,
  type SetBotsDesiredStateRequest,
} from "../src/generated/soulfire/bot_pb.js";
import { MinecraftAccountProto_AccountTypeProto } from "../src/generated/soulfire/common_pb.js";
import { InstanceService } from "../src/generated/soulfire/instance_pb.js";
import {
  AutoRespawnTaskResultSchema,
  AutoRespawnTaskSchema,
  BotTaskService,
  BotTaskStatus,
} from "../src/generated/soulfire/task_pb.js";
import { SoulFire } from "../src/index.js";

describe("SoulFireFleet", () => {
  effectTest("selects by live state and metadata, distributes work, and controls the result", () =>
    Effect.gen(function* () {
      let lifecycleRequest: SetBotsDesiredStateRequest | undefined;
      const transport = yield* fleetTransport({
        onLifecycle(request) {
          lifecycleRequest = request;
        },
      });
      const soulfire = yield* SoulFire.unauthenticated({
        baseUrl: "https://soulfire.example.com",
        transport,
      });
      const fleet = soulfire.instance("instance-id").fleet;
      const selector = {
        online: true,
        dimensions: ["minecraft:overworld"],
        minimumHealth: 10,
        near: {
          x: 0,
          y: 64,
          z: 0,
          radius: 32,
          dimension: "minecraft:overworld",
        },
        metadata: [
          {
            namespace: "fleet",
            key: "role",
            equals: "builder",
          },
        ],
        orderBy: "health" as const,
      };
      const selected = yield* fleet.select(selector);
      const assignments = yield* fleet.distribute(["one", "two", "three"], selector);
      yield* fleet.start(selector);
      yield* soulfire.close();
      expect(selected.map(({ id }) => id)).toStrictEqual(["healthy", "nearby"]);
      expect(
        assignments.map(({ bot: assignedBot, items }) => [assignedBot.id, items]),
      ).toStrictEqual([
        ["healthy", ["one", "three"]],
        ["nearby", ["two"]],
      ]);
      expect(lifecycleRequest?.botIds).toStrictEqual(["healthy", "nearby"]);
    }),
  );

  effectTest("starts typed tasks with bounded concurrency and aggregates results", () =>
    Effect.gen(function* () {
      let active = 0;
      let maximumActive = 0;
      const transport = yield* fleetTransport({
        onStartTask: Effect.sync(() => {
          active++;
          maximumActive = Math.max(maximumActive, active);
        }).pipe(
          Effect.andThen(Effect.sleep("5 millis")),
          Effect.andThen(
            Effect.sync(() => {
              active--;
            }),
          ),
        ),
      });
      const soulfire = yield* SoulFire.unauthenticated({
        baseUrl: "https://soulfire.example.com",
        transport,
      });
      const fleet = soulfire.instance("instance-id").fleet;
      const group = yield* fleet.startTasks(
        { botIds: ["healthy", "nearby"] },
        AutoRespawnTaskSchema,
        (_bot, index) =>
          ({
            maximumRespawns: index + 1,
          }) satisfies MessageInitShape<typeof AutoRespawnTaskSchema>,
        AutoRespawnTaskResultSchema,
        { concurrency: 1 },
      );
      const collected = yield* Stream.runCollect(group.events());
      const events = [...collected];
      const report = yield* group.results();
      yield* soulfire.close();
      expect(maximumActive).toBe(1);
      expect(group.size).toBe(2);
      expect(events.map(({ bot: assignedBot }) => assignedBot.id)).toStrictEqual([
        "healthy",
        "nearby",
      ]);
      expect(report.rejected).toHaveLength(0);
      expect(report.fulfilled.map(({ value }) => value.respawns)).toStrictEqual([1, 1]);
    }),
  );
  effectTest("cancels accepted tasks when fleet acquisition is interrupted", () =>
    Effect.gen(function* () {
      const cancelled: string[] = [];
      const waiting = yield* Deferred.make<undefined>();
      const transport = yield* fleetTransport({
        onCancelTask: (id) => {
          cancelled.push(id);
        },
      });
      const soulfire = yield* SoulFire.unauthenticated({
        baseUrl: "https://soulfire.example.com",
        transport,
      });
      const fiber = yield* soulfire
        .instance("instance-id")
        .fleet.startTasks(
          { botIds: ["healthy", "nearby"] },
          AutoRespawnTaskSchema,
          (_bot, index) =>
            index === 0
              ? { maximumRespawns: 1 }
              : Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never)),
          AutoRespawnTaskResultSchema,
          { concurrency: 1 },
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(waiting);
      yield* Fiber.interrupt(fiber);
      expect(cancelled).toStrictEqual(["task-healthy"]);
    }),
  );
});

const fleetTransport = (options: {
  onLifecycle?: (request: SetBotsDesiredStateRequest) => void;
  /** Runs inside each start request before it answers. */
  onStartTask?: Effect.Effect<void>;
  onCancelTask?: (taskId: string) => void;
}) =>
  Effect.gen(function* () {
    // Connect handlers return a Promise. The fibers end with the test scope.
    const runPromise = yield* FiberSet.makeRuntimePromise();
    return createRouterTransport(({ service }) => {
      service(BotService, {
        getBotList() {
          return {
            bots: [
              bot("healthy", 20, 4, 4),
              bot("nearby", 14, 8, 8),
              bot("far", 18, 96, 96),
              {
                profileId: "offline",
                isOnline: false,
                connectionPhase: BotConnectionPhase.DISCONNECTED,
                accountName: "Offline",
                status: {
                  profileId: "offline",
                  desiredState: BotDesiredState.STOPPED,
                  runtimeState: BotRuntimeState.STOPPED,
                },
              },
            ],
          };
        },
        setBotsDesiredState(request) {
          options.onLifecycle?.(request);
          return {
            bots: request.botIds.map((profileId) => ({
              profileId,
              desiredState: request.desiredState,
              runtimeState: BotRuntimeState.STARTING,
            })),
          };
        },
      });
      service(InstanceService, {
        getInstanceInfo() {
          return {
            result: {
              case: "info",
              value: {
                config: {
                  accounts: ["healthy", "nearby", "far", "offline"].map((profileId) => ({
                    profileId,
                    lastKnownName: profileId,
                    type: MinecraftAccountProto_AccountTypeProto.OFFLINE,
                    persistentMetadata: [
                      {
                        namespace: "fleet",
                        entries: [
                          {
                            key: "role",
                            value: {
                              kind: {
                                case: "stringValue",
                                value: profileId === "far" ? "scout" : "builder",
                              },
                            },
                          },
                        ],
                      },
                    ],
                  })),
                },
              },
            },
          };
        },
      });
      service(BotTaskService, {
        cancelBotTask(request) {
          options.onCancelTask?.(request.taskId);
          return { taskId: request.taskId, status: BotTaskStatus.CANCELLED };
        },
        startBotTask(request) {
          return runPromise(
            (options.onStartTask ?? Effect.void).pipe(
              Effect.as({
                taskId: `task-${request.botId}`,
                instanceId: request.instanceId,
                botId: request.botId,
                taskType: "soulfire.v1.AutoRespawnTask",
                status: BotTaskStatus.COMPLETED,
                revision: 1n,
                result: anyPack(
                  AutoRespawnTaskResultSchema,
                  create(AutoRespawnTaskResultSchema, { respawns: 1 }),
                ),
              }),
            ),
          );
        },
        watchBotTask(request) {
          return serveStream(
            Stream.make({
              sequence: 1n,
              task: {
                taskId: request.taskId,
                status: BotTaskStatus.COMPLETED,
              },
            }),
          );
        },
      });
    });
  });

function bot(profileId: string, health: number, x: number, z: number) {
  return {
    profileId,
    isOnline: true,
    connectionPhase: BotConnectionPhase.SPAWNED,
    accountName: profileId,
    status: {
      profileId,
      desiredState: BotDesiredState.STOPPED,
      runtimeState: BotRuntimeState.RUNNING,
    },
    liveState: {
      x,
      y: 64,
      z,
      health,
      maxHealth: 20,
      foodLevel: 20,
      dimension: "minecraft:overworld",
    },
  };
}
