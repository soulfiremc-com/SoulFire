import { create, isUnknownEnum } from "@bufbuild/protobuf";
import { StructSchema, ValueSchema } from "@bufbuild/protobuf/wkt";
import {
  beatGameWithDriver,
  BeatGamePhase,
  BeatGameRunStatus,
  decideBeatGameAction,
  defaultBeatGameStrategy,
  fastBeatGameStrategy,
  makeSoulFireBeatGameDriver,
  overworldDayTime,
  type BeatGameBlockSelector,
  type BeatGameDriver,
  BeatGameDriverError,
  type BeatGameEntitySelector,
  type BeatGameError,
  type BeatGameEvent,
  type BeatGamePathPolicy,
  type BeatGamePosition,
  type BeatGameQueryBlocks,
  type BeatGameQueryEntities,
  type BeatGameRaycastQuery,
  type BeatGameRun,
  type BeatGameStrategy,
} from "@soulfiremc/beat-game";
import { JsonFileBeatGameCheckpointStore } from "@soulfiremc/beat-game/node";
import {
  MinecraftAccountProto_AccountTypeProto,
  MinecraftAccountProto_OfflineJavaDataSchema,
  MinecraftAccountProtoSchema,
  SettingsNamespace_SettingsEntrySchema,
  SettingsNamespaceSchema,
} from "@soulfiremc/sdk/generated/soulfire/common_pb";
import { EntityCategory, EntityCategorySchema } from "@soulfiremc/sdk/generated/soulfire/domain_pb";
import { goals, type SoulFireBot, type SoulFireOperationError } from "@soulfiremc/sdk";
import { SoulFire } from "@soulfiremc/sdk/node";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  Cause,
  Clock,
  Context,
  DateTime,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  FileSystem,
  Layer,
  Number as EffectNumber,
  Path,
  type PlatformError,
  Queue,
  Record as EffectRecord,
  Ref,
  Result,
  Schedule,
  Schema,
  Scope,
  Stream,
  Struct,
} from "effect";
import { Digest, SecureRandom } from "effect/crypto";
import { Hex } from "effect/encoding";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import {
  booleanSetting,
  minecraftContainerLifecycleArguments,
  optionalSetting,
  positiveIntegerSetting,
  SmokeSettingError,
  textSetting,
} from "./environment.ts";
import { pruneArtifactRuns } from "./artifact-retention.ts";
import { BoundedLog } from "./bounded-log.ts";
import {
  type SmokeDebugRequestError,
  smokeDebugRequestError,
  type SmokeDebugOperation,
  SmokeDebugTimeline,
  startSmokeDebugServer,
} from "./debug-server.ts";
import { decodeSmokeTaskProgress } from "./debug-task-progress.ts";
import {
  buildSmokeActivePathDiagnostics,
  buildSmokeDecisionDiagnostics,
  buildSmokeSpatialDiagnostics,
  buildSmokeStuckDiagnostics,
  summarizeSmokeEnvironment,
  summarizeSmokeSpatialDiagnostics,
  type SmokeActivePathTrace,
} from "./debug-diagnostics.ts";

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class SmokeFailure extends Schema.TaggedError<SmokeFailure, { readonly brand: unique symbol }>()(
  "SmokeFailure",
  {
    message: Schema.String,
    cause: Schema.optionalKey(Schema.Unknown),
  },
) {}

const loadSmokeSettings = Effect.gen(function* () {
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const repositoryRoot = path.resolve(import.meta.dirname, "../../..");
  const runId = yield* textSetting(
    "SOULFIRE_E2E_RUN_ID",
    `beat-game-e2e-${yield* random.uuidV4()}`,
  );
  const artifactRootDirectory = path.join(repositoryRoot, "temp", "beat-game-e2e");
  const configuredArtifactDirectory = yield* optionalSetting("SOULFIRE_E2E_ARTIFACT_DIR");
  const artifactDirectory = path.resolve(
    configuredArtifactDirectory ?? path.join(artifactRootDirectory, runId),
  );
  const minecraftDataRoot = yield* textSetting(
    "SOULFIRE_E2E_MINECRAFT_DATA_ROOT",
    path.join(repositoryRoot, "temp", "beat-game-minecraft"),
  );
  const soulfireDownloadCache = yield* textSetting(
    "SOULFIRE_E2E_SOULFIRE_DOWNLOAD_CACHE",
    path.join(repositoryRoot, "temp", "beat-game-e2e-cache", "mc-downloads"),
  );
  const soulfireRuntime = yield* textSetting(
    "SOULFIRE_E2E_SOULFIRE_RUNTIME",
    path.join(repositoryRoot, "temp", "beat-game-e2e-cache", "soulfire-runtime"),
  );
  const minecraftDataRootDirectory = path.resolve(minecraftDataRoot);
  const soulfireDownloadCacheDirectory = path.resolve(soulfireDownloadCache);
  const soulfireRuntimeDirectory = path.resolve(soulfireRuntime);
  const smokeMode: "controlled" | "survival" = (yield* booleanSetting(
    "SOULFIRE_E2E_CONTROLLED",
    false,
  ))
    ? "controlled"
    : "survival";
  const debugApiEvalEnabled = yield* booleanSetting("SOULFIRE_E2E_DEBUG_EVAL", false);
  const debugApiTimelineEntries = yield* positiveIntegerSetting(
    "SOULFIRE_E2E_DEBUG_TIMELINE_ENTRIES",
    4000,
  );
  const riskProfile = yield* textSetting("SOULFIRE_E2E_RISK_PROFILE", "SAFE");
  if (riskProfile !== "SAFE" && riskProfile !== "FAST") {
    return yield* SmokeSettingError.make({
      message: `SOULFIRE_E2E_RISK_PROFILE must be SAFE or FAST, got ${riskProfile}`,
    });
  }
  const artifactLogMaximumBytes = yield* positiveIntegerSetting(
    "SOULFIRE_E2E_ARTIFACT_LOG_MAX_BYTES",
    32 * 1024 * 1024,
  );
  const artifactLogFiles = yield* positiveIntegerSetting("SOULFIRE_E2E_ARTIFACT_LOG_FILES", 3);
  const boundedLog = (filename: string) =>
    BoundedLog.make(path.join(artifactDirectory, filename), {
      maximumBytes: artifactLogMaximumBytes,
      files: artifactLogFiles,
    });
  const attachedMinecraftContainer = yield* optionalSetting("SOULFIRE_E2E_MINECRAFT_CONTAINER");
  return {
    repositoryRoot,
    runId,
    artifactRootDirectory,
    configuredArtifactDirectory,
    artifactDirectory,
    minecraftDataRootDirectory,
    soulfireDownloadCacheDirectory,
    soulfireRuntimeDirectory,
    soulfireProcessFile: path.join(soulfireRuntimeDirectory, "process.json"),
    botName: yield* textSetting("SOULFIRE_E2E_BOT_NAME", "SFSmokeBot"),
    debugBlockBreak: yield* booleanSetting("SOULFIRE_E2E_DEBUG_BLOCK_BREAK", false),
    debugWorldNeighborhood: yield* booleanSetting("SOULFIRE_E2E_DEBUG_WORLD_NEIGHBORHOOD", false),
    debugApiEvalEnabled,
    debugApiEnabled:
      debugApiEvalEnabled || (yield* booleanSetting("SOULFIRE_E2E_DEBUG_API", false)),
    debugApiPort: yield* positiveIntegerSetting("SOULFIRE_E2E_DEBUG_PORT", 25_566),
    debugApiTimelineEntries,
    verboseOutput: yield* booleanSetting("SOULFIRE_E2E_VERBOSE", false),
    longTravelGate: yield* booleanSetting("SOULFIRE_E2E_LONG_TRAVEL", smokeMode === "controlled"),
    riskProfile,
    baseBeatGameStrategy: riskProfile === "FAST" ? fastBeatGameStrategy : defaultBeatGameStrategy,
    // A second probe can run beside the first on its own port.
    minecraftPort: yield* positiveIntegerSetting("SOULFIRE_E2E_MINECRAFT_PORT", 25_565),
    javaPath: yield* textSetting("SOULFIRE_E2E_JAVA_PATH", "/usr/bin/java"),
    timeoutMs: yield* positiveIntegerSetting(
      "SOULFIRE_E2E_TIMEOUT_MS",
      smokeMode === "controlled" ? 45 * 60 * 1000 : 8 * 60 * 60 * 1000,
    ),
    artifactLogMaximumBytes,
    artifactLogFiles,
    artifactRuns: yield* positiveIntegerSetting("SOULFIRE_E2E_ARTIFACT_RUNS", 4),
    debugTimeline: yield* SmokeDebugTimeline.make(debugApiTimelineEntries),
    eventLog: yield* boundedLog("events.ndjson"),
    soulfireLog: yield* boundedLog("soulfire.log"),
    minecraftLog: yield* boundedLog("minecraft.log"),
    fixtureConfiguration: {
      mode: smokeMode,
      image: yield* textSetting("SOULFIRE_E2E_IMAGE", "itzg/minecraft-server:2026.3.2-java25"),
      minecraftVersion: yield* textSetting("SOULFIRE_E2E_MINECRAFT_VERSION", "1.21.11"),
      seed:
        smokeMode === "controlled"
          ? yield* textSetting("SOULFIRE_E2E_SEED", "SoulFire SDK controlled e2e")
          : yield* optionalSetting("SOULFIRE_E2E_SEED"),
      attachedMinecraftContainer,
      keepContainer: yield* booleanSetting("SOULFIRE_E2E_KEEP_CONTAINER", false),
      // Survival runs keep the inventory through deaths, so a run can prove the
      // bot finishes the game before gear loss is part of the test.
      keepInventory: yield* booleanSetting("SOULFIRE_E2E_KEEP_INVENTORY", false),
    },
  } as const;
});

/// Settings and artifact files of one smoke run, read from the environment once at startup.
class SmokeSettings extends Context.Service<
  SmokeSettings,
  Effect.Success<typeof loadSmokeSettings>
>()("@soulfiremc/beat-game/smoke/e2e/SmokeSettings") {
  public static readonly layer = Layer.effect(SmokeSettings, loadSmokeSettings);
}

type SmokeServices =
  | ChildProcessSpawner.ChildProcessSpawner
  | Digest.Digest
  | FileSystem.FileSystem
  | Path.Path
  | SecureRandom.SecureRandom
  | SmokeSettings;

const debugBlockQueryResultLimit = 32;
const debugTimelineOmittedKinds = new Set(["inventory-observed"]);
let activeDebugActionContext: SmokeDebugActionContext | undefined;

interface CommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

interface SoulFireProcessRecord {
  readonly jarPath: string;
  readonly pid: number;
  readonly runDirectory: string;
}

interface BaseMinecraftFixture {
  readonly containerName: string;
  readonly dataDirectory?: string;
  readonly freshWorld: boolean;
  readonly managed: boolean;
  readonly port: number;
}

interface SurvivalMinecraftFixture extends BaseMinecraftFixture {
  readonly mode: "survival";
  readonly seed: string | undefined;
}

interface ControlledMinecraftFixture extends BaseMinecraftFixture {
  readonly mode: "controlled";
  readonly seed: string;
  readonly stronghold: Readonly<{ x: number; z: number }>;
  readonly spawn: Readonly<{ x: number; y: number; z: number }>;
  readonly longTravelTarget: Readonly<{ x: number; y: number; z: number }>;
}

type MinecraftFixture = SurvivalMinecraftFixture | ControlledMinecraftFixture;

interface SmokePathOutcome {
  readonly pathId: string;
  readonly status: "completed" | "failed" | "interrupted";
  readonly startedAt: string;
  readonly completedAt: string;
  readonly goal: SmokeActivePathTrace["goal"];
  readonly origin: BeatGamePosition;
  readonly playerPosition?: BeatGamePosition;
  readonly cause?: string;
}

const diagnosticError = (operation: string) => (cause: unknown) =>
  new BeatGameDriverError({
    operation,
    retryable: false,
    message: "Smoke driver diagnostics failed",
    cause,
  });

function reportCleanup<E, R>(operation: Effect.Effect<unknown, E, R>) {
  return operation.pipe(
    Effect.asVoid,
    Effect.catch((cause) => Effect.logDebug("Smoke cleanup failed", cause)),
  );
}

const program = Effect.scoped(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const {
      runId,
      artifactRootDirectory,
      configuredArtifactDirectory,
      artifactDirectory,
      soulfireRuntimeDirectory,
      soulfireProcessFile,
      botName,
      debugBlockBreak,
      debugWorldNeighborhood,
      debugApiEvalEnabled,
      debugApiEnabled,
      debugApiPort,
      debugApiTimelineEntries,
      verboseOutput,
      longTravelGate,
      riskProfile,
      baseBeatGameStrategy,
      timeoutMs,
      artifactLogMaximumBytes,
      artifactLogFiles,
      artifactRuns,
      debugTimeline,
      eventLog,
      soulfireLog,
      minecraftLog,
      fixtureConfiguration,
    } = yield* SmokeSettings;
    if (configuredArtifactDirectory === undefined) {
      const removedArtifactDirectories = yield* pruneArtifactRuns({
        rootDirectory: artifactRootDirectory,
        currentDirectory: artifactDirectory,
        maximumRuns: artifactRuns,
      }).pipe(labelFailure("prune old smoke artifacts"));
      if (removedArtifactDirectories.length > 0) {
        process.stdout.write(
          `Pruned ${removedArtifactDirectories.length} old smoke artifact directories\n`,
        );
      }
    }
    yield* fs
      .makeDirectory(artifactDirectory, { recursive: true })
      .pipe(labelFailure("create artifact directory"));
    // SoulFire reports log lines through a synchronous callback. The queue keeps
    // their order, and the writer appends them to the bounded log.
    const submitLine = yield* FiberSet.makeRuntime();
    const soulfireLogLines = yield* Queue.unbounded<string, Cause.Done>();
    const soulfireLogWriter = yield* Stream.fromQueue(soulfireLogLines).pipe(
      Stream.runForEach((line) =>
        soulfireLog.append(line).pipe(
          Effect.catch((cause) =>
            Effect.sync(() => {
              process.stderr.write(`Could not write SoulFire log: ${String(cause)}\n`);
            }),
          ),
        ),
      ),
      Effect.forkChild,
    );
    yield* Effect.addFinalizer(() =>
      Queue.end(soulfireLogLines).pipe(
        Effect.andThen(Fiber.await(soulfireLogWriter)),
        Effect.andThen(
          Effect.all([eventLog.flush, soulfireLog.flush, minecraftLog.flush], {
            concurrency: "unbounded",
            discard: true,
          }),
        ),
      ),
    );
    yield* writeJson("configuration.json", {
      runId,
      soulfireRuntimeDirectory,
      botName,
      timeoutMs,
      artifactLogMaximumBytes,
      artifactLogFiles,
      artifactRuns,
      debugApiEnabled,
      debugApiEvalEnabled,
      debugApiPort,
      debugApiTimelineEntries,
      verboseOutput,
      longTravelGate,
      riskProfile,
      fixtureConfiguration,
    });

    const smokeScope = yield* Effect.scope;
    const fixtureFiber = yield* Effect.acquireRelease(
      startMinecraftFixture,
      stopMinecraftFixture,
    ).pipe(Scope.provide(smokeScope), Effect.forkChild);
    const soulfireFiber = yield* Effect.gen(function* () {
      const [dedicatedJar, javaPath] = yield* Effect.all([findDedicatedJar, findJava], {
        concurrency: "unbounded",
      });
      yield* resetReusableSoulFireRuntime(soulfireRuntimeDirectory, dedicatedJar).pipe(
        labelFailure("reset reusable SoulFire runtime"),
      );
      const soulfire = yield* SoulFire.install({
        directory: soulfireRuntimeDirectory,
        jarPath: dedicatedJar,
        javaPath,
        javaArgs: [
          "-Xms1G",
          "-Xmx4G",
          ...(debugBlockBreak ? ["-DMC_DEBUG_ENABLED=true", "-DMC_DEBUG_BLOCK_BREAK=true"] : []),
        ],
        startupTimeoutMs: 180_000,
        defaultTimeoutMs: 10 * 60_000,
        onLog: (line) => {
          if (verboseOutput) {
            process.stdout.write(`[soulfire] ${line}\n`);
          }
          submitLine(Queue.offer(soulfireLogLines, `${line}\n`));
        },
      });
      const localServer = soulfire.localServer;
      if (localServer === undefined) {
        return yield* SmokeFailure.make({
          message: "Auto-provisioned SoulFire did not expose its local process",
        });
      }
      yield* fs
        .writeFileString(
          soulfireProcessFile,
          `${yield* json(
            {
              pid: localServer.pid,
              jarPath: localServer.jarPath,
              runDirectory: localServer.runDirectory,
            },
            2,
          )}\n`,
        )
        .pipe(labelFailure("record SoulFire process"));
      yield* Effect.addFinalizer(() =>
        soulfire
          .stopLocalServer()
          .pipe(
            reportCleanup,
            Effect.andThen(fs.remove(soulfireProcessFile, { force: true }).pipe(reportCleanup)),
          ),
      );
      return { dedicatedJar, javaPath, soulfire };
    }).pipe(Scope.provide(smokeScope), Effect.forkChild);
    const [fixture, soulfireRuntime] = yield* Effect.all(
      [Fiber.join(fixtureFiber), Fiber.join(soulfireFiber)],
      { concurrency: "unbounded" },
    );
    const { dedicatedJar, javaPath, soulfire } = soulfireRuntime;
    yield* record("fixture-ready", {
      ...fixture,
      dedicatedJar,
      javaPath,
    });
    yield* record("soulfire-ready", {
      server: soulfire.server,
      localServer: soulfire.localServer,
    });

    const instance = yield* soulfire.createInstance("Beat game SDK smoke");
    yield* instance.setConfigEntry({
      namespace: "bot",
      key: "address",
      value: create(ValueSchema, {
        kind: {
          case: "stringValue",
          value: `127.0.0.1:${fixture.port}`,
        },
      }),
    });
    const profileId = yield* offlineUuid(botName);
    yield* instance.addAccounts([
      create(MinecraftAccountProtoSchema, {
        type: MinecraftAccountProto_AccountTypeProto.OFFLINE,
        profileId,
        lastKnownName: botName,
        accountData: {
          case: "offlineJavaData",
          value: create(MinecraftAccountProto_OfflineJavaDataSchema),
        },
        config: [
          create(SettingsNamespaceSchema, {
            namespace: "bot",
            entries: [
              create(SettingsNamespace_SettingsEntrySchema, {
                key: "use-io-uring",
                value: create(ValueSchema, {
                  kind: { case: "boolValue", value: false },
                }),
              }),
              create(SettingsNamespace_SettingsEntrySchema, {
                key: "protocol-version",
                value: create(ValueSchema, {
                  kind: {
                    case: "stringValue",
                    value: fixtureConfiguration.minecraftVersion,
                  },
                }),
              }),
            ],
          }),
          create(SettingsNamespaceSchema, {
            namespace: "client-settings",
            entries: [
              create(SettingsNamespace_SettingsEntrySchema, {
                key: "render-distance",
                // The maximum, so the bot sees as much of the world as the
                // server sends.
                value: create(ValueSchema, {
                  kind: { case: "numberValue", value: 32 },
                }),
              }),
            ],
          }),
          create(SettingsNamespaceSchema, {
            namespace: "pathfinding",
            entries: [
              create(SettingsNamespace_SettingsEntrySchema, {
                key: "y-rot-jitter",
                value: minMaxValue(0, 0),
              }),
              create(SettingsNamespace_SettingsEntrySchema, {
                key: "x-rot-jitter",
                value: minMaxValue(0, 0),
              }),
            ],
          }),
          create(SettingsNamespaceSchema, {
            namespace: "auto-eat",
            entries: [
              create(SettingsNamespace_SettingsEntrySchema, {
                key: "enabled",
                value: create(ValueSchema, {
                  kind: { case: "boolValue", value: false },
                }),
              }),
            ],
          }),
          create(SettingsNamespaceSchema, {
            namespace: "auto-respawn",
            entries: [
              create(SettingsNamespace_SettingsEntrySchema, {
                key: "enabled",
                value: create(ValueSchema, {
                  kind: { case: "boolValue", value: false },
                }),
              }),
            ],
          }),
        ],
      }),
    ]);
    const bot = instance.bot(profileId);
    yield* bot.start();
    yield* bot.waitForOnline().pipe(Effect.timeout(Duration.minutes(2)));
    if (fixture.mode === "controlled") {
      yield* poll(
        rcon(fixture, "list").pipe(
          Effect.filterOrFail(
            (result) => result.stdout.includes(botName),
            () => SmokeFailure.make({ message: `${botName} is not listed by Minecraft` }),
          ),
        ),
        "Minecraft player join",
        120,
        500,
      );
    }
    yield* poll(
      bot.world.player().pipe(
        Effect.mapError((cause) => SmokeFailure.make({ message: "read bot readiness", cause })),
        Effect.filterOrFail(
          (player) => player.dead || player.position !== undefined,
          () => SmokeFailure.make({ message: "Bot has not loaded its position" }),
        ),
      ),
      "SoulFire world readiness",
      180,
      500,
    );
    const startupAirGuard = yield* guardStartupAir(bot).pipe(Effect.forkScoped);
    yield* record("bot-online", { instanceId: instance.id, profileId });
    let lastTaskProgressFingerprint: string | undefined;
    yield* bot.tasks.watch({ includeSnapshot: false }).pipe(
      Stream.tapError((cause) =>
        record("task-progress-watch-failed", {
          cause: String(cause),
        }).pipe(reportCleanup),
      ),
      Stream.retry(Schedule.spaced(Duration.seconds(1))),
      Stream.runForEach((event) => {
        const task = event.task;
        const progress = decodeSmokeTaskProgress(task?.progress);
        return json(
          task === undefined
            ? {}
            : {
                taskId: task.taskId,
                taskType: task.taskType,
                status: task.status,
                summary: task.summary,
                progress,
                failure: task.failure,
              },
        ).pipe(
          Effect.flatMap((fingerprint) => {
            if (fingerprint === lastTaskProgressFingerprint) {
              return Effect.void;
            }
            lastTaskProgressFingerprint = fingerprint;
            return record("task-progress-observed", {
              sequence: event.sequence,
              ...(task === undefined
                ? {}
                : {
                    task: {
                      taskId: task.taskId,
                      taskType: task.taskType,
                      status: task.status,
                      summary: task.summary,
                      progress,
                      failure: task.failure,
                      revision: task.revision,
                      updatedAt: task.updatedAt,
                    },
                  }),
            });
          }),
        );
      }),
      Effect.forkScoped,
    );

    const joinedPlayer = yield* bot.world.player();
    const initialInventory = yield* bot.inventory.snapshot();
    const initialItems = initialInventory.slots.flatMap((slot) =>
      slot.item === undefined || slot.item.count < 1
        ? []
        : [
            {
              slot: slot.slot,
              itemId: slot.item.itemId,
              count: slot.item.count,
            },
          ],
    );
    yield* record("bot-initial-state", {
      mode: fixture.mode,
      player: joinedPlayer,
      inventory: initialInventory,
    });
    if (debugWorldNeighborhood && joinedPlayer.position !== undefined) {
      const center = {
        x: Math.floor(joinedPlayer.position.x),
        y: Math.floor(joinedPlayer.position.y),
        z: Math.floor(joinedPlayer.position.z),
      };
      const blocks = yield* Effect.forEach(
        Array.from({ length: 7 }, (_, xOffset) =>
          Array.from({ length: 7 }, (_y, yOffset) =>
            Array.from({ length: 7 }, (_z, zOffset) => ({
              x: center.x + xOffset - 3,
              y: center.y + yOffset - 3,
              z: center.z + zOffset - 3,
            })),
          ),
        ).flat(/* merge the y and z layers of the 7x7x7 cube */ 2),
        (position) =>
          bot.world
            .block({
              position: {
                ...position,
                dimension: joinedPlayer.position?.dimension ?? "",
              },
              includeShapes: true,
            })
            .pipe(
              Effect.map(({ block }) => ({
                position,
                blockId: block?.blockId,
                properties: block?.properties,
                fluid: block?.fluid,
                collisionShape: block?.collisionShape,
              })),
            ),
        { concurrency: 32 },
      );
      yield* record("world-neighborhood", { center, blocks });
    }
    if (fixture.mode === "survival" && fixture.freshWorld && initialItems.length > 0) {
      return yield* SmokeFailure.make({
        message: `Authoritative smoke bot joined with a non-empty inventory: ${yield* json(initialItems)}`,
      });
    }

    if (fixture.mode === "controlled") {
      yield* provisionBot(fixture, botName);
      yield* poll(
        bot.world.player().pipe(
          Effect.mapError((cause) =>
            SmokeFailure.make({ message: "read prepared bot position", cause }),
          ),
          Effect.filterOrFail(
            (preparedPlayer) =>
              preparedPlayer.onGround &&
              Math.abs((preparedPlayer.position?.y ?? 0) - fixture.spawn.y) < 1,
            () => SmokeFailure.make({ message: "Bot has not reached the prepared arena" }),
          ),
        ),
        "prepared arena arrival",
        120,
        250,
      );
      const player = yield* bot.world.player();
      yield* record("bot-provisioned", { player });
      yield* controlEndEncounter(fixture, botName, bot).pipe(Effect.forkScoped);
    }
    const checkpointStore = yield* JsonFileBeatGameCheckpointStore.make(
      path.join(artifactDirectory, "checkpoints"),
    );
    const environmentSession = yield* bot.observe({
      filter: { includeEnvironment: true },
    });
    if (joinedPlayer.dead) {
      yield* record("startup-readiness-deferred", {
        reason: "The planner must respawn a bot that attached while dead",
        position: joinedPlayer.position,
      });
    } else {
      yield* environmentSession.waitFor(
        (_event, state) => state.environment.gameTime !== undefined,
        { timeoutMs: 5000 },
      );
      yield* record("environment-observed", {
        gameTime: environmentSession.state.environment.gameTime,
        raining: environmentSession.state.environment.raining,
      });
    }
    const debugSession = debugApiEnabled ? environmentSession : undefined;
    const observeEnvironment = Effect.sync(() => {
      const state = environmentSession.state.environment;
      const dayTime = overworldDayTime(state.clocks);
      return {
        ...(state.gameTime === undefined ? {} : { gameTime: state.gameTime }),
        ...(dayTime === undefined ? {} : { dayTime }),
        ...(state.raining === undefined ? {} : { raining: state.raining }),
      };
    });
    const baseDriver = makeSoulFireBeatGameDriver(bot, { environment: observeEnvironment });
    // The beat-game driver interface needs no services, so its wrappers write
    // their records with the services of this run.
    const smokeServices = yield* Effect.context<SmokeServices>();
    const recordDriverEvent = (kind: string, value: Readonly<Record<string, unknown>>) =>
      record(kind, value).pipe(
        Effect.provide(smokeServices),
        Effect.mapError(diagnosticError(kind)),
      );
    if (joinedPlayer.dead) {
      yield* record("bot-chunks-deferred", {
        radiusChunks: 4,
        reason: "Chunk readiness will be confirmed after respawn",
      });
    } else {
      yield* baseDriver.waitForChunks(4, 60_000);
      yield* record("bot-chunks-ready", { radiusChunks: 4 });
    }
    yield* Fiber.interrupt(startupAirGuard);
    yield* bot.resetMovement().pipe(reportCleanup);
    if (fixture.mode === "controlled") {
      const corridorSample = yield* Effect.forEach(
        [-1, 0, 1, 8, 15, 16, 31, 32, 47, 48, 63, 64].map((offset) => ({
          x: fixture.spawn.x + offset,
          y: fixture.spawn.y - 1,
          z: fixture.spawn.z,
        })),
        (position) =>
          bot.world
            .block({
              position: {
                ...position,
                dimension: "minecraft:overworld",
              },
              includeShapes: true,
            })
            .pipe(
              Effect.map(({ block }) => ({
                position,
                blockId: block?.blockId,
                collisionShape: block?.collisionShape,
              })),
            ),
        { concurrency: "unbounded" },
      );
      yield* record("controlled-corridor-sampled", { blocks: corridorSample });
      const missingFloor = corridorSample.find(({ blockId }) => blockId !== "minecraft:stone");
      if (missingFloor !== undefined) {
        return yield* SmokeFailure.make({
          message: `Controlled corridor floor is not observable at ${yield* json(missingFloor)}`,
        });
      }
      const corridorAirSample = yield* Effect.forEach(
        [-1, 0, 1, 8, 15, 16, 31, 32, 41, 47, 48, 63, 64].flatMap((offset) =>
          [-1, 0, 1].map((zOffset) => ({
            x: fixture.spawn.x + offset,
            y: fixture.spawn.y,
            z: fixture.spawn.z + zOffset,
          })),
        ),
        (position) =>
          bot.world
            .block({
              position: {
                ...position,
                dimension: "minecraft:overworld",
              },
            })
            .pipe(
              Effect.map(({ block }) => ({
                position,
                blockId: block?.blockId,
              })),
            ),
        { concurrency: "unbounded" },
      );
      yield* record("controlled-corridor-air-sampled", {
        blocks: corridorAirSample,
      });
      const obstructedAir = corridorAirSample.find(({ blockId }) => blockId !== "minecraft:air");
      if (obstructedAir !== undefined) {
        return yield* SmokeFailure.make({
          message: `Controlled corridor is not dry at ${yield* json(obstructedAir)}`,
        });
      }
    }
    let lastObservedInventoryRevision: bigint | undefined;
    const observedEntityFingerprints = new Map<string, string>();
    let lastObservedVitals:
      | Readonly<{
          health: number;
          food: number;
          air: number;
          dead: boolean;
        }>
      | undefined;
    let activePathTrace: SmokeActivePathTrace | undefined;
    let lastPathOutcome: SmokePathOutcome | undefined;
    let pathAttempts = 0;
    let pathCompletions = 0;
    let pathFailures = 0;
    let pathInterruptions = 0;
    const tracePath = (
      kind: "pathfind" | "pathfind-xz",
      goal: SmokeActivePathTrace["goal"],
      policy: BeatGamePathPolicy,
      details: Readonly<Record<string, unknown>>,
      execute: () => ReturnType<typeof baseDriver.pathfind>,
    ) =>
      DateTime.now.pipe(
        Effect.flatMap((start) => {
          pathAttempts += 1;
          const startedAt = DateTime.formatIso(start);
          const owner = currentDebugActionContext(debugTimeline);
          let trace: SmokeActivePathTrace | undefined;
          return random.uuidV4().pipe(
            Effect.flatMap((pathId) =>
              Effect.gen(function* () {
                const currentFiberId = yield* Effect.fiberId;
                const fiberId = String(currentFiberId);
                const observation = yield* baseDriver.observe;
                trace = {
                  pathId,
                  startedAt,
                  fiberId,
                  owner,
                  origin: observation.player.position,
                  goal,
                  policy,
                };
                activePathTrace = trace;
                yield* recordDriverEvent(`${kind}-started`, {
                  pathId,
                  startedAt,
                  fiberId,
                  owner,
                  origin: trace.origin,
                  ...details,
                  policy,
                });
                yield* execute();
                const player = yield* bot.world
                  .player()
                  .pipe(Effect.mapError(diagnosticError("player")));
                const completedAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
                lastPathOutcome = {
                  pathId,
                  status: "completed",
                  startedAt,
                  completedAt,
                  goal: trace.goal,
                  origin: trace.origin,
                  ...(player.position === undefined ? {} : { playerPosition: player.position }),
                };
                pathCompletions += 1;
                yield* recordDriverEvent(`${kind}-completed`, {
                  pathId,
                  startedAt,
                  completedAt,
                  durationMs: elapsedMilliseconds(startedAt, completedAt),
                  fiberId,
                  owner,
                  ...details,
                  playerPosition: player.position,
                  playerVelocity: player.velocity,
                });
              }).pipe(
                Effect.onExit((exit) =>
                  DateTime.now.pipe(
                    Effect.flatMap((end) => {
                      if (Exit.isSuccess(exit)) {
                        return Effect.void;
                      }
                      const completedAt = DateTime.formatIso(end);
                      const status = Exit.hasInterrupts(exit) ? "interrupted" : "failed";
                      if (status === "interrupted") {
                        pathInterruptions += 1;
                      } else {
                        pathFailures += 1;
                      }
                      const failure = debugExitFailure(exit);
                      if (trace !== undefined) {
                        lastPathOutcome = {
                          pathId,
                          status,
                          startedAt,
                          completedAt,
                          goal: trace.goal,
                          origin: trace.origin,
                          cause: failure.cause,
                        };
                      }
                      return recordDriverEvent(`${kind}-${status}`, {
                        pathId,
                        startedAt,
                        completedAt,
                        durationMs: elapsedMilliseconds(startedAt, completedAt),
                        owner,
                        ...details,
                        ...failure,
                      });
                    }),
                  ),
                ),
                Effect.ensuring(
                  Effect.sync(() => {
                    if (activePathTrace?.pathId === pathId) {
                      activePathTrace = undefined;
                    }
                  }),
                ),
              ),
            ),
          );
        }),
      );
    const driver = {
      ...baseDriver,
      environment: observeEnvironment,
      observe: baseDriver.observe.pipe(
        Effect.tap((observation) => {
          const effects = [];
          if (observation.inventory.revision !== lastObservedInventoryRevision) {
            lastObservedInventoryRevision = observation.inventory.revision;
            effects.push(
              recordDriverEvent("inventory-observed", {
                revision: observation.inventory.revision,
                counts: observation.inventory.counts,
              }),
            );
          }
          const vitals = {
            health: observation.player.health,
            food: observation.player.food,
            air: observation.player.air,
            dead: observation.player.dead,
          };
          if (
            lastObservedVitals === undefined ||
            vitals.health !== lastObservedVitals.health ||
            vitals.food !== lastObservedVitals.food ||
            vitals.air !== lastObservedVitals.air ||
            vitals.dead !== lastObservedVitals.dead
          ) {
            lastObservedVitals = vitals;
            effects.push(
              recordDriverEvent("player-vitals-observed", {
                ...vitals,
                position: observation.player.position,
              }),
            );
          }
          return Effect.all(effects, {
            concurrency: "unbounded",
            discard: true,
          });
        }),
      ),
      recipesFor: (resultItemId: string) =>
        baseDriver.recipesFor(resultItemId).pipe(
          Effect.tap((recipes) =>
            recordDriverEvent("recipes-observed", {
              resultItemId,
              recipes,
            }),
          ),
        ),
      canCraft: (recipeId: string, count: number) =>
        baseDriver.canCraft(recipeId, count).pipe(
          Effect.tap((craftability) =>
            recordDriverEvent("craftability-observed", {
              recipeId,
              count,
              craftability,
            }),
          ),
        ),
      queryBlocks: (query: Parameters<typeof baseDriver.queryBlocks>[0]) =>
        baseDriver.queryBlocks(query).pipe(
          Effect.tap((blocks) =>
            shouldTraceBlockQuery(query)
              ? recordDriverEvent("block-query", {
                  owner: currentDebugActionContext(debugTimeline),
                  query,
                  resultCount: blocks.length,
                  resultsTruncated: blocks.length > debugBlockQueryResultLimit,
                  blocks: blocks.slice(0, debugBlockQueryResultLimit),
                })
              : Effect.void,
          ),
        ),
      queryEntities: (query: Parameters<typeof baseDriver.queryEntities>[0]) =>
        baseDriver.queryEntities(query).pipe(
          Effect.tap((entities) =>
            json(query.selector).pipe(
              Effect.mapError(diagnosticError("selector")),
              Effect.flatMap((selectorKey) => {
                const fingerprint = [...entities]
                  .toSorted((left, right) => left.networkId - right.networkId)
                  .map((entity) =>
                    [
                      entity.connectionEpoch,
                      entity.networkId,
                      entity.entityType,
                      Math.floor(entity.position.x / 4),
                      Math.floor(entity.position.y / 4),
                      Math.floor(entity.position.z / 4),
                      entity.alive,
                    ].join(":"),
                  )
                  .join("|");
                if (observedEntityFingerprints.get(selectorKey) === fingerprint) {
                  return Effect.void;
                }
                observedEntityFingerprints.set(selectorKey, fingerprint);
                return recordDriverEvent("entity-query", { query, entities });
              }),
            ),
          ),
        ),
      raycast: (query: Parameters<typeof baseDriver.raycast>[0]) =>
        Effect.gen(function* () {
          const observation = yield* baseDriver.observe;
          const result = yield* baseDriver.raycast(query);
          yield* recordDriverEvent("raycast-query", {
            owner: currentDebugActionContext(debugTimeline),
            origin: {
              ...observation.player.position,
              y: observation.player.position.y + 1.62,
            },
            query,
            result,
          });
          return result;
        }),
      pathfind: (
        position: Parameters<typeof baseDriver.pathfind>[0],
        radius: number,
        policy: Parameters<typeof baseDriver.pathfind>[2],
      ) =>
        tracePath(
          "pathfind",
          { type: "position", position, radius },
          policy,
          { position, radius },
          () => baseDriver.pathfind(position, radius, policy),
        ),
      pathfindXZ: (
        x: number,
        z: number,
        dimension: string,
        radius: number,
        policy: Parameters<typeof baseDriver.pathfindXZ>[4],
      ) =>
        tracePath(
          "pathfind-xz",
          { type: "xz", x, z, dimension, radius },
          policy,
          { x, z, dimension, radius },
          () => baseDriver.pathfindXZ(x, z, dimension, radius, policy),
        ),
      runTask: (
        task: Parameters<typeof baseDriver.runTask>[0],
        policy: Parameters<typeof baseDriver.runTask>[1],
        execution: Parameters<typeof baseDriver.runTask>[2],
      ) =>
        Effect.suspend(() => {
          const owner = currentDebugActionContext(debugTimeline);
          return Effect.gen(function* () {
            const operationId = yield* random.uuidV4();
            const startedAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
            const currentFiberId1 = yield* Effect.fiberId;
            const fiberId = String(currentFiberId1);
            yield* recordDriverEvent("task-started", {
              operationId,
              startedAt,
              fiberId,
              owner,
              task,
              policy,
              execution,
            });
            return yield* baseDriver.runTask(task, policy, execution).pipe(
              Effect.onExit((exit) =>
                DateTime.now.pipe(
                  Effect.flatMap((end) => {
                    const completedAt = DateTime.formatIso(end);
                    if (Exit.isSuccess(exit)) {
                      return recordDriverEvent("task-completed", {
                        operationId,
                        startedAt,
                        completedAt,
                        durationMs: elapsedMilliseconds(startedAt, completedAt),
                        owner,
                        task,
                        result: exit.value,
                      });
                    }
                    const status = Exit.hasInterrupts(exit) ? "interrupted" : "failed";
                    return recordDriverEvent(`task-${status}`, {
                      operationId,
                      startedAt,
                      completedAt,
                      durationMs: elapsedMilliseconds(startedAt, completedAt),
                      owner,
                      task,
                      ...debugExitFailure(exit),
                    });
                  }),
                ),
              ),
            );
          });
        }),
      act: (action: Parameters<typeof baseDriver.act>[0]) =>
        Effect.suspend(() => {
          const owner = currentDebugActionContext(debugTimeline);
          return Effect.gen(function* () {
            const operationId = yield* random.uuidV4();
            const startedAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
            const currentFiberId2 = yield* Effect.fiberId;
            const fiberId = String(currentFiberId2);
            yield* recordDriverEvent("primitive-started", {
              operationId,
              startedAt,
              fiberId,
              owner,
              action,
            });
            return yield* baseDriver.act(action).pipe(
              Effect.onExit((exit) =>
                DateTime.now.pipe(
                  Effect.flatMap((end) => {
                    const completedAt = DateTime.formatIso(end);
                    if (Exit.isSuccess(exit)) {
                      return recordDriverEvent("primitive-completed", {
                        operationId,
                        startedAt,
                        completedAt,
                        durationMs: elapsedMilliseconds(startedAt, completedAt),
                        owner,
                        action,
                      });
                    }
                    const status = Exit.hasInterrupts(exit) ? "interrupted" : "failed";
                    return recordDriverEvent(`primitive-${status}`, {
                      operationId,
                      startedAt,
                      completedAt,
                      durationMs: elapsedMilliseconds(startedAt, completedAt),
                      owner,
                      action,
                      ...debugExitFailure(exit),
                    });
                  }),
                ),
              ),
            );
          });
        }),
    };
    if (fixture.mode === "controlled" && longTravelGate) {
      const travelPolicy: BeatGamePathPolicy = {
        ...defaultBeatGameStrategy.path,
        allowMining: false,
        allowPlacing: false,
        avoidFluids: true,
        sprint: true,
        searchMode: "NORMAL",
        maxSearchTimeMs: 120_000,
      };
      const travelTarget = {
        ...fixture.longTravelTarget,
        dimension: "minecraft:overworld",
      };
      const returnTarget = {
        ...fixture.spawn,
        x: fixture.spawn.x + 0.5,
        z: fixture.spawn.z + 0.5,
        dimension: "minecraft:overworld",
      };
      yield* record("long-travel-gate-started", {
        travelTarget,
        returnTarget,
        policy: travelPolicy,
      });
      yield* driver
        .pathfind(travelTarget, 1.25, travelPolicy)
        .pipe(Effect.timeout(Duration.minutes(6)));
      const reached = yield* driver.observe;
      const targetDistance = Math.hypot(
        reached.player.position.x - travelTarget.x,
        reached.player.position.z - travelTarget.z,
      );
      if (targetDistance > 1.5) {
        return yield* SmokeFailure.make({
          message: `Long-travel path ended ${targetDistance.toFixed(2)} blocks from its target`,
        });
      }
      yield* driver
        .pathfind(returnTarget, 1.25, travelPolicy)
        .pipe(Effect.timeout(Duration.minutes(6)));
      const returned = yield* driver.observe;
      yield* record("long-travel-gate-completed", {
        targetDistance,
        reached: reached.player.position,
        returned: returned.player.position,
        horizontalDistance:
          Math.hypot(travelTarget.x - returnTarget.x, travelTarget.z - returnTarget.z) * 2,
      });
    }
    const beatGameStrategy = {
      ...baseBeatGameStrategy,
      actionTimeoutMs: 600_000,
      observationPollMs: 250,
      entitySearchRadius: 320,
      path: {
        ...defaultBeatGameStrategy.path,
        maxSearchTimeMs: 120_000,
      },
    } satisfies BeatGameStrategy;
    const run = yield* beatGameWithDriver(driver, {
      runId,
      checkpointStore,
      team: { teamId: `${runId}-team` },
      strategy: beatGameStrategy,
    });
    const initialRunSnapshot = yield* run.snapshot;
    const initialPlanner = initialRunSnapshot.checkpoint.planner;
    const observedPhases = new Set<BeatGamePhase>([initialPlanner.phase]);
    let actionRetries = 0;
    let safetyInterruptions = 0;
    if (initialPlanner.currentAction !== undefined) {
      activeDebugActionContext = {
        action: initialPlanner.currentAction,
        ...(initialPlanner.currentActionId === undefined
          ? {}
          : { actionId: initialPlanner.currentActionId }),
        phase: initialPlanner.phase,
        startedAt: initialPlanner.updatedAt,
      };
    }
    yield* Stream.runForEach(run.events, (event) =>
      Effect.sync(() => {
        updateDebugActionContext(event);
        observedPhases.add(event.phase);
        if (event.type === "phase-changed") {
          observedPhases.add(event.current);
        } else if (event.type === "action-retried") {
          actionRetries += 1;
        } else if (
          event.type === "action-failed" &&
          /interrupt|preempt|evad|defend|safety/iu.test(event.detail ?? "")
        ) {
          safetyInterruptions += 1;
        }
      }).pipe(Effect.andThen(record("beat-game-event", { event }))),
    ).pipe(Effect.forkScoped);
    if (debugApiEnabled) {
      const debugOperations: SmokeDebugOperation[] = [
        {
          method: "GET",
          path: "/diagnostics/snapshot",
          description:
            "Capture spatial state, entity motion, decisions, tasks, and pathfinding activity around one pinned origin",
          execute: (input) =>
            captureSmokeDiagnostics({
              debugTimeline,
              activePath: activePathTrace,
              bot,
              driver,
              environment: () => summarizeSmokeEnvironment(debugSession?.state.environment),
              input,
              lastPathOutcome,
              run,
              strategy: beatGameStrategy,
            }),
        },
        {
          method: "GET",
          path: "/diagnostics/stuck",
          description:
            "Detect stalled paths, frozen task progress, repeated replans, and path failure loops with supporting live context",
          execute: () =>
            Effect.gen(function* () {
              const capturedAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
              const [snapshot, observation, finalPlayer] = yield* Effect.all(
                [run.snapshot, driver.observe, bot.world.player()],
                { concurrency: "unbounded" },
              );
              const planner = snapshot.checkpoint.planner;
              const currentPosition = finalPlayer.position ?? observation.player.position;
              const activePath =
                activePathTrace === undefined
                  ? undefined
                  : buildSmokeActivePathDiagnostics(activePathTrace, currentPosition, capturedAt);
              const [blocks, entities, surface] = yield* Effect.all(
                [
                  driver.queryBlocks({
                    center: observation.player.position,
                    radius: 8,
                    selector: {},
                    maximumResults: 768,
                  }),
                  driver.queryEntities({
                    origin: observation.player.position,
                    radius: 48,
                    selector: {},
                    maximumResults: 128,
                  }),
                  driver.sampleSurface(observation.player.position, 12, 2),
                ],
                { concurrency: "unbounded" },
              );
              const nearby = summarizeSmokeSpatialDiagnostics(
                buildSmokeSpatialDiagnostics({
                  origin: observation.player.position,
                  originVelocity: observation.player.velocity,
                  finalPosition: currentPosition,
                  localBlockRadius: 8,
                  entityRadius: 48,
                  surfaceRadius: 12,
                  startedAt: capturedAt,
                  completedAt: yield* DateTime.now.pipe(Effect.map(DateTime.formatIso)),
                  blocks,
                  entities,
                  surface,
                }),
              );
              const activity = debugTimeline.query({
                kinds: [
                  "beat-game-event",
                  "pathfind-completed",
                  "pathfind-failed",
                  "pathfind-interrupted",
                  "pathfind-xz-completed",
                  "pathfind-xz-failed",
                  "pathfind-xz-interrupted",
                  "primitive-completed",
                  "task-progress-observed",
                ],
                limit: debugApiTimelineEntries,
              });
              const nextIfReplanned = yield* Effect.fromResult(
                decideBeatGameAction({
                  checkpoint: snapshot.checkpoint,
                  observation,
                  strategy: beatGameStrategy,
                }),
              );
              return {
                analysis: buildSmokeStuckDiagnostics({
                  capturedAt,
                  currentAction: planner.currentAction,
                  currentActionStartedAt: currentDebugActionContext(debugTimeline)?.startedAt,
                  activePath,
                  activity,
                }),
                decision: buildSmokeDecisionDiagnostics({
                  checkpoint: snapshot.checkpoint,
                  observation,
                  strategy: beatGameStrategy,
                  nextIfReplanned,
                }),
                player: observation.player,
                inventory: observation.inventory,
                environment: summarizeSmokeEnvironment(debugSession?.state.environment),
                nearby,
                pathfinding: {
                  active: activePath,
                  lastOutcome: lastPathOutcome,
                },
                recentActivity: querySignificantDebugActivity(debugTimeline, 40),
              };
            }),
        },
        {
          method: "GET",
          path: "/overview",
          description:
            "Return a compact live overview of decisions, paths, nearby blocks, and nearby entities",
          execute: () =>
            Effect.gen(function* () {
              const [snapshot, observation] = yield* Effect.all([run.snapshot, driver.observe], {
                concurrency: "unbounded",
              });
              const capturedAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
              const origin = observation.player.position;
              const [blocks, entities, surface] = yield* Effect.all(
                [
                  driver.queryBlocks({
                    center: origin,
                    radius: 8,
                    selector: {},
                    maximumResults: 768,
                  }),
                  driver.queryEntities({
                    origin,
                    radius: 48,
                    selector: {},
                    maximumResults: 128,
                  }),
                  driver.sampleSurface(origin, 12, 2),
                ],
                { concurrency: "unbounded" },
              );
              const finalPlayer = yield* bot.world.player();
              const planner = snapshot.checkpoint.planner;
              const nextIfReplanned = yield* Effect.fromResult(
                decideBeatGameAction({
                  checkpoint: snapshot.checkpoint,
                  observation,
                  strategy: beatGameStrategy,
                }),
              );
              const spatial = summarizeSmokeSpatialDiagnostics(
                buildSmokeSpatialDiagnostics({
                  origin,
                  originVelocity: observation.player.velocity,
                  finalPosition: finalPlayer.position ?? origin,
                  localBlockRadius: 8,
                  entityRadius: 48,
                  surfaceRadius: 12,
                  startedAt: capturedAt,
                  completedAt: yield* DateTime.now.pipe(Effect.map(DateTime.formatIso)),
                  blocks,
                  entities,
                  surface,
                }),
              );
              const result = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
              return {
                run: {
                  runId: snapshot.checkpoint.runId,
                  phase: planner.phase,
                  status: planner.status,
                  objective: planner.objective,
                  currentAction: planner.currentAction,
                  currentActionId: planner.currentActionId,
                  retryCount: planner.retryCount,
                  pendingRequirements: planner.requirements
                    .filter((requirement) => !requirement.satisfied)
                    .map((requirement) => ({
                      key: requirement.key,
                      currentCount: requirement.currentCount,
                      targetCount: requirement.targetCount,
                      missingCount: Math.max(0, requirement.targetCount - requirement.currentCount),
                    })),
                  lastStableAction: snapshot.checkpoint.lastStableAction,
                },
                decision: {
                  ...buildSmokeDecisionDiagnostics({
                    checkpoint: snapshot.checkpoint,
                    observation,
                    strategy: beatGameStrategy,
                    nextIfReplanned,
                  }),
                  activity: queryCurrentDecisionActivity(debugTimeline, planner.currentAction, 30),
                },
                player: observation.player,
                inventory: observation.inventory,
                environment: summarizeSmokeEnvironment(debugSession?.state.environment),
                nearby: spatial,
                pathfinding: {
                  active:
                    activePathTrace === undefined
                      ? undefined
                      : buildSmokeActivePathDiagnostics(
                          activePathTrace,
                          observation.player.position,
                          result,
                        ),
                  taskRoute: latestSmokeTaskRoute(debugTimeline, result),
                  lastOutcome: lastPathOutcome,
                },
                pathActivity: debugTimeline.query({
                  kinds: [
                    "pathfind-started",
                    "pathfind-completed",
                    "pathfind-failed",
                    "pathfind-interrupted",
                    "pathfind-xz-started",
                    "pathfind-xz-completed",
                    "pathfind-xz-failed",
                    "pathfind-xz-interrupted",
                  ],
                  limit: 12,
                }),
                worldActivity: debugTimeline
                  .query({
                    kinds: ["block-query", "entity-query", "raycast-query"],
                    limit: 12,
                  })
                  .map((entry) => compactDecisionActivityEntry(entry)),
                taskActivity: debugTimeline.query({
                  kinds: [
                    "task-started",
                    "task-progress-observed",
                    "task-completed",
                    "task-failed",
                    "task-interrupted",
                  ],
                  limit: 20,
                }),
              };
            }),
        },
        {
          method: "GET",
          path: "/decision/trace",
          description:
            "Explain the active planner decision, its blockers, live signals, and correlated execution activity",
          execute: () =>
            Effect.gen(function* () {
              const [snapshot, observation] = yield* Effect.all([run.snapshot, driver.observe], {
                concurrency: "unbounded",
              });
              const planner = snapshot.checkpoint.planner;
              const nextIfReplanned = yield* Effect.fromResult(
                decideBeatGameAction({
                  checkpoint: snapshot.checkpoint,
                  observation,
                  strategy: beatGameStrategy,
                }),
              );
              return {
                ...buildSmokeDecisionDiagnostics({
                  checkpoint: snapshot.checkpoint,
                  observation,
                  strategy: beatGameStrategy,
                  nextIfReplanned,
                }),
                activity: queryCurrentDecisionActivity(debugTimeline, planner.currentAction, 250),
                environment: summarizeSmokeEnvironment(debugSession?.state.environment),
              };
            }),
        },
        {
          method: "GET",
          path: "/state",
          description: "Return the live beat-game snapshot, raw player state, and inventory",
          execute: () =>
            Effect.all(
              {
                beatGame: run.snapshot,
                player: bot.world.player(),
                inventory: bot.inventory.snapshot(),
                environment: Effect.sync(() =>
                  summarizeSmokeEnvironment(debugSession?.state.environment),
                ),
              },
              { concurrency: "unbounded" },
            ),
        },
        {
          method: "GET",
          path: "/events",
          description: "Return recent decisions, tasks, primitives, queries, and path activity",
          execute: (input) => Effect.fromResult(queryDebugTimeline(debugTimeline, input)),
        },
        {
          method: "POST",
          path: "/world/block",
          description: "Read one exact block with optional block entity and collision shapes",
          execute: (input) =>
            Effect.fromResult(parseDebugBlockRequest(input)).pipe(
              Effect.flatMap((request) => bot.world.block(request)),
            ),
        },
        {
          method: "POST",
          path: "/world/nearby",
          description: "Read a bounded block volume around the player or an explicit center",
          execute: (input) => inspectDebugWorldVolume(bot, input),
        },
        {
          method: "POST",
          path: "/world/blocks",
          description: "Query nearby blocks with the beat-game block selector",
          execute: (input) =>
            Effect.fromResult(parseDebugBlockQuery(input)).pipe(Effect.flatMap(driver.queryBlocks)),
        },
        {
          method: "POST",
          path: "/world/entities",
          description: "Query nearby entities with the beat-game entity selector",
          execute: (input) =>
            Effect.fromResult(parseDebugEntityQuery(input)).pipe(
              Effect.flatMap(driver.queryEntities),
            ),
        },
        {
          method: "POST",
          path: "/world/raycast",
          description: "Raycast from the bot player's current eye position",
          execute: (input) =>
            Effect.fromResult(parseDebugRaycast(input)).pipe(Effect.flatMap(driver.raycast)),
        },
        {
          method: "POST",
          path: "/world/surface",
          description: "Sample loaded terrain columns around a position",
          execute: (input) =>
            Effect.fromResult(parseDebugSurfaceRequest(input)).pipe(
              Effect.flatMap(({ center, radius, sampleStep }) =>
                driver.sampleSurface(center, radius, sampleStep),
              ),
            ),
        },
        {
          method: "POST",
          path: "/path/plan",
          description: "Plan a read-only route with step descriptions and break/place traces",
          execute: (input) =>
            Effect.fromResult(parseDebugPathPlan(input)).pipe(
              Effect.flatMap(({ position, radius, policy }) =>
                bot.pathfinder.plan(goals.near(position, radius), {
                  path: pathfinderOptions(policy),
                  includeDescriptions: true,
                }),
              ),
            ),
        },
        {
          method: "GET",
          path: "/path/active",
          description:
            "Inspect the correlated active route, current progress, and latest outcome without replanning",
          execute: () =>
            DateTime.now.pipe(
              Effect.flatMap((instant) =>
                captureSmokeActivePath({
                  activePath: activePathTrace,
                  bot,
                  includePlan: false,
                  lastPathOutcome,
                  taskRoute: latestSmokeTaskRoute(debugTimeline, DateTime.formatIso(instant)),
                }),
              ),
            ),
        },
        {
          method: "POST",
          path: "/path/active",
          description:
            "Inspect the active route and optionally calculate a fresh read-only path trace",
          execute: (input) =>
            Effect.fromResult(
              Result.gen(function* () {
                const request = yield* debugRecord(input, "active path request");
                return (yield* optionalDebugBoolean(request, "includePlan")) ?? true;
              }),
            ).pipe(
              Effect.flatMap((includePlan) =>
                DateTime.now.pipe(
                  Effect.flatMap((instant) =>
                    captureSmokeActivePath({
                      activePath: activePathTrace,
                      bot,
                      includePlan,
                      lastPathOutcome,
                      taskRoute: latestSmokeTaskRoute(debugTimeline, DateTime.formatIso(instant)),
                    }),
                  ),
                ),
              ),
            ),
        },
      ];
      if (debugApiEvalEnabled) {
        // Effects that debug code starts run with the smoke services and stop with the run.
        const runEffect = yield* FiberSet.makeRuntimePromise<SmokeServices>();
        debugOperations.push({
          method: "POST",
          path: "/eval",
          description:
            "Execute explicitly enabled unsafe JavaScript against the live smoke context",
          unsafe: true,
          execute: (input) =>
            evaluateDebugSource(input, {
              artifactDirectory,
              baseDriver,
              bot,
              checkpointStore,
              driver,
              Effect,
              run,
              runEffect,
              runId,
            }).pipe(Effect.provide(smokeServices)),
        });
      }
      const debugServer = yield* startSmokeDebugServer({
        operations: debugOperations,
        port: debugApiPort,
      });
      yield* writePrivateJson("debug-api.json", {
        url: debugServer.url,
        token: debugServer.token,
        unsafeEvalEnabled: debugApiEvalEnabled,
        operations: debugServer.operations,
      });
      yield* record("debug-api-ready", {
        url: debugServer.url,
        unsafeEvalEnabled: debugApiEvalEnabled,
        descriptor: path.join(artifactDirectory, "debug-api.json"),
      });
    }

    const result = yield* run.awaitCompletion.pipe(Effect.timeout(Duration.millis(timeoutMs)));
    const finalPlayer = yield* bot.world.player();
    if (
      result.finalCheckpoint.planner.phase !== BeatGamePhase.COMPLETE ||
      result.finalCheckpoint.planner.status !== BeatGameRunStatus.COMPLETED
    ) {
      return yield* SmokeFailure.make({
        message: `Beat-game run ended in ${result.finalCheckpoint.planner.phase}/${
          result.finalCheckpoint.planner.status
        }`,
      });
    }
    if (isEnd(finalPlayer.position?.dimension ?? "")) {
      return yield* SmokeFailure.make({
        message: "Beat-game run completed while the bot was still in the End",
      });
    }
    const requiredPhases = EffectRecord.values(BeatGamePhase);
    const missingPhases = requiredPhases.filter((phase) => !observedPhases.has(phase));
    if (fixture.mode === "controlled" && missingPhases.length > 0) {
      return yield* SmokeFailure.make({
        message: `Controlled completion skipped phase gates: ${missingPhases.join(", ")}`,
      });
    }
    const skillRetries = result.finalCheckpoint.memory.skillHistory.reduce(
      (total, skill) => total + EffectNumber.sumAll(EffectRecord.values(skill.retries)),
      0,
    );
    const qualificationMetrics = {
      runId,
      mode: fixture.mode,
      seed: fixture.seed ?? "server-generated",
      completed: true,
      durationMs: result.durationMs,
      deaths: result.finalCheckpoint.memory.deathPositions.length,
      pathAttempts,
      pathCompletions,
      pathFailures,
      pathInterruptions,
      actionRetries,
      safetyInterruptions,
      skillRetries,
      portalWorkspaces: result.finalCheckpoint.memory.portalWorkspaces.length,
      observedPhases: requiredPhases.filter((phase) => observedPhases.has(phase)),
    };
    yield* writeJson("qualification.json", qualificationMetrics);
    yield* record("qualification-metrics", qualificationMetrics);
    if (fixture.mode === "survival" && fixture.freshWorld) {
      yield* assertAdminCommandPolicy(fixture);
    }
    yield* record("beat-game-completed", {
      result,
      finalPlayer,
      exitedEnd: !isEnd(finalPlayer.position?.dimension ?? ""),
    });
    return undefined;
  }).pipe(
    (run) =>
      SmokeSettings.use(({ timeoutMs }) =>
        Effect.timeout(run, Duration.millis(timeoutMs + 5 * 60_000)),
      ),
    Effect.tapCause((cause) =>
      record("smoke-failed", { cause: String(cause) }).pipe(reportCleanup),
    ),
  ),
);

const startMinecraftFixture = Effect.gen(function* () {
  const { minecraftDataRootDirectory, minecraftPort, fixtureConfiguration } = yield* SmokeSettings;
  const path = yield* Path.Path;
  const containerId = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4());
  const managedContainerName = `soulfire-beat-game-${containerId.slice(0, 12)}`;
  const managedDataDirectory = path.join(minecraftDataRootDirectory, managedContainerName);
  const start = Effect.gen(function* () {
    if (fixtureConfiguration.attachedMinecraftContainer !== undefined) {
      if (fixtureConfiguration.mode !== "survival") {
        return yield* SmokeFailure.make({
          message: "Controlled smoke mode cannot attach to an existing Minecraft world",
        });
      }
      const containerName = fixtureConfiguration.attachedMinecraftContainer;
      const inspection = yield* docker([
        "inspect",
        "--format",
        "{{.State.Running}}",
        containerName,
      ]);
      if (inspection.stdout.trim() !== "true") {
        return yield* SmokeFailure.make({
          message: `Minecraft container ${containerName} is not running`,
        });
      }
      const port = yield* publishedMinecraftPort(containerName);
      const fixture = {
        mode: "survival",
        containerName,
        freshWorld: false,
        managed: false,
        port,
        seed: fixtureConfiguration.seed,
      } satisfies SurvivalMinecraftFixture;
      yield* record("minecraft-attached", {
        ...fixture,
        serverType: "PAPER",
      });
      return fixture;
    }

    const containerName = managedContainerName;
    const fs = yield* FileSystem.FileSystem;
    yield* fs
      .makeDirectory(managedDataDirectory, { recursive: true })
      .pipe(labelFailure("create persistent Minecraft data directory"));
    const commonArguments = [
      "run",
      "--detach",
      ...minecraftContainerLifecycleArguments(fixtureConfiguration.keepContainer),
      "--name",
      containerName,
      "--log-driver",
      "local",
      "--log-opt",
      "max-size=16m",
      "--log-opt",
      "max-file=2",
      "--publish",
      `127.0.0.1:${minecraftPort}:25565`,
      "--volume",
      `${managedDataDirectory}:/data`,
      "--env",
      "EULA=TRUE",
      "--env",
      "TYPE=PAPER",
      "--env",
      `VERSION=${fixtureConfiguration.minecraftVersion}`,
      "--env",
      "MEMORY=4G",
      "--env",
      "ONLINE_MODE=FALSE",
      "--env",
      "MODE=survival",
      "--env",
      "SPAWN_PROTECTION=0",
      "--env",
      "VIEW_DISTANCE=32",
      "--env",
      "SIMULATION_DISTANCE=32",
    ];

    if (fixtureConfiguration.mode === "survival") {
      const serverArguments = [
        ...commonArguments,
        ...(fixtureConfiguration.keepInventory
          ? ["--env", "ENABLE_RCON=true", "--env", "RCON_PASSWORD=soulfire-smoke"]
          : ["--env", "ENABLE_RCON=false"]),
      ];
      if (fixtureConfiguration.seed !== undefined) {
        serverArguments.push("--env", `SEED=${fixtureConfiguration.seed}`);
      }
      serverArguments.push(fixtureConfiguration.image);
      yield* docker(serverArguments);
      yield* waitForMinecraftServer(containerName);
      if (fixtureConfiguration.keepInventory) {
        yield* poll(rcon(containerName, "list"), "Minecraft RCON readiness", 120, 1000);
        // Paper keeps game rules per world, and the console sets them only in
        // the Overworld. A run that died in the Nether lost its inventory.
        for (const dimension of ["overworld", "the_nether", "the_end"]) {
          yield* rcon(
            containerName,
            `execute in minecraft:${dimension} run gamerule keep_inventory true`,
          );
        }
      }
      const port = yield* publishedMinecraftPort(containerName);
      const fixture = {
        mode: "survival",
        containerName,
        dataDirectory: managedDataDirectory,
        freshWorld: true,
        managed: true,
        port,
        seed: fixtureConfiguration.seed,
      } satisfies SurvivalMinecraftFixture;
      yield* record("minecraft-ready", {
        ...fixture,
        serverType: "PAPER",
        rconEnabled: fixtureConfiguration.keepInventory,
        keepInventory: fixtureConfiguration.keepInventory,
        seed: fixture.seed ?? "server-generated",
      });
      return fixture;
    }

    const seed = fixtureConfiguration.seed;
    if (seed === undefined) {
      return yield* SmokeFailure.make({ message: "The controlled smoke fixture requires a seed" });
    }
    yield* docker([
      ...commonArguments,
      "--env",
      "ENABLE_RCON=true",
      "--env",
      "RCON_PASSWORD=soulfire-smoke",
      "--env",
      "DIFFICULTY=peaceful",
      "--env",
      `SEED=${seed}`,
      fixtureConfiguration.image,
    ]);
    yield* waitForMinecraftServer(containerName);
    yield* poll(rcon(containerName, "list"), "Minecraft RCON readiness", 120, 1000);
    const port = yield* publishedMinecraftPort(containerName);
    yield* rcon(containerName, "gamerule keep_inventory true");
    yield* rcon(containerName, "gamerule mob_griefing false");
    yield* rcon(containerName, "gamerule respawn_radius 0");
    yield* rcon(containerName, "time set day");
    yield* rcon(containerName, "weather clear");
    const locate = yield* rcon(containerName, "locate structure minecraft:stronghold");
    const stronghold = yield* parseStronghold(locate.stdout);
    const spawnCoordinates = { x: stronghold.x + 32, z: stronghold.z };
    yield* rcon(
      containerName,
      `forceload add ${spawnCoordinates.x - 16} ${
        spawnCoordinates.z - 16
      } ${spawnCoordinates.x + 16} ${spawnCoordinates.z + 16}`,
    );
    const worldSpawn = yield* rcon(
      containerName,
      `execute positioned ${spawnCoordinates.x} 0 ${
        spawnCoordinates.z
      } positioned over motion_blocking_no_leaves run setworldspawn ~ ~ ~`,
    );
    const naturalSpawn = yield* parseWorldSpawn(worldSpawn.stdout);
    const spawn = { ...naturalSpawn, y: 49 };
    const testCorridor = {
      minimumX: stronghold.x - 255,
      maximumX: spawn.x + 255,
      minimumZ: spawn.z - 32,
      maximumZ: spawn.z + 32,
    };
    yield* rcon(
      containerName,
      `forceload add ${testCorridor.minimumX} ${testCorridor.minimumZ} ${
        testCorridor.maximumX
      } ${testCorridor.maximumZ}`,
    );
    for (let minimumX = testCorridor.minimumX; minimumX <= testCorridor.maximumX; minimumX += 16) {
      const maximumX = Math.min(minimumX + 15, testCorridor.maximumX);
      for (
        let minimumZ = testCorridor.minimumZ;
        minimumZ <= testCorridor.maximumZ;
        minimumZ += 16
      ) {
        const maximumZ = Math.min(minimumZ + 15, testCorridor.maximumZ);
        yield* rcon(
          containerName,
          `fill ${minimumX} ${spawn.y - 16} ${minimumZ} ${
            maximumX
          } ${spawn.y + 9} ${maximumZ} stone`,
        );
      }
    }
    for (let minimumX = testCorridor.minimumX; minimumX <= testCorridor.maximumX; minimumX += 16) {
      const maximumX = Math.min(minimumX + 15, testCorridor.maximumX);
      for (
        let minimumZ = testCorridor.minimumZ;
        minimumZ <= testCorridor.maximumZ;
        minimumZ += 16
      ) {
        const maximumZ = Math.min(minimumZ + 15, testCorridor.maximumZ);
        yield* rcon(
          containerName,
          `fill ${minimumX} ${spawn.y} ${minimumZ} ${maximumX} ${spawn.y + 8} ${maximumZ} air`,
        );
      }
    }
    yield* rcon(containerName, `setworldspawn ${spawn.x} ${spawn.y} ${spawn.z}`);
    const netherPortal = {
      x: Math.floor(spawn.x / 8),
      y: 49,
      z: Math.floor(spawn.z / 8),
    };
    yield* rcon(
      containerName,
      `execute in minecraft:the_nether run forceload add ${
        netherPortal.x - 16
      } ${netherPortal.z - 16} ${netherPortal.x + 16} ${netherPortal.z + 16}`,
    );
    yield* rcon(
      containerName,
      `execute in minecraft:the_nether run fill ${netherPortal.x - 16} ${
        netherPortal.y + 1
      } ${netherPortal.z - 16} ${netherPortal.x + 16} ${
        netherPortal.y + 12
      } ${netherPortal.z + 16} air`,
    );
    yield* rcon(
      containerName,
      `execute in minecraft:the_nether run fill ${netherPortal.x - 16} ${
        netherPortal.y
      } ${netherPortal.z - 16} ${netherPortal.x + 16} ${
        netherPortal.y
      } ${netherPortal.z + 16} stone`,
    );
    for (const command of [
      `fill ${netherPortal.x} ${netherPortal.y} ${netherPortal.z - 1} ${
        netherPortal.x
      } ${netherPortal.y} ${netherPortal.z + 2} obsidian`,
      `fill ${netherPortal.x} ${netherPortal.y + 4} ${
        netherPortal.z - 1
      } ${netherPortal.x} ${netherPortal.y + 4} ${netherPortal.z + 2} obsidian`,
      `fill ${netherPortal.x} ${netherPortal.y + 1} ${
        netherPortal.z - 1
      } ${netherPortal.x} ${netherPortal.y + 3} ${netherPortal.z - 1} obsidian`,
      `fill ${netherPortal.x} ${netherPortal.y + 1} ${
        netherPortal.z + 2
      } ${netherPortal.x} ${netherPortal.y + 3} ${netherPortal.z + 2} obsidian`,
      `fill ${netherPortal.x} ${netherPortal.y + 1} ${netherPortal.z} ${
        netherPortal.x
      } ${netherPortal.y + 3} ${netherPortal.z + 1} nether_portal[axis=z]`,
    ]) {
      yield* rcon(containerName, `execute in minecraft:the_nether run ${command}`);
    }
    const fixture = {
      mode: "controlled",
      containerName,
      dataDirectory: managedDataDirectory,
      freshWorld: true,
      managed: true,
      port,
      seed,
      stronghold,
      spawn,
      longTravelTarget: {
        x: spawn.x + 224.5,
        y: spawn.y,
        z: spawn.z + 0.5,
      },
    } satisfies ControlledMinecraftFixture;
    yield* record("minecraft-ready", {
      ...fixture,
      serverType: "PAPER",
      rconEnabled: true,
      netherPortal,
    });
    return fixture;
  });

  return yield* start.pipe(
    Effect.onError(() =>
      fixtureConfiguration.attachedMinecraftContainer !== undefined ||
      fixtureConfiguration.keepContainer
        ? Effect.void
        : Effect.all(
            [
              docker(["rm", "--force", managedContainerName]).pipe(reportCleanup),
              FileSystem.FileSystem.pipe(
                Effect.flatMap((fs) =>
                  fs.remove(managedDataDirectory, { recursive: true, force: true }),
                ),
                reportCleanup,
              ),
            ],
            { discard: true, concurrency: 1 },
          ),
    ),
  );
});

function stopMinecraftFixture(
  fixture: MinecraftFixture,
): Effect.Effect<void, never, SmokeServices> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const { minecraftLog, fixtureConfiguration } = yield* SmokeSettings;
    const logs = yield* docker(["logs", "--tail", "20000", fixture.containerName]).pipe(
      Effect.result,
    );
    if (logs._tag === "Success") {
      yield* minecraftLog
        .append(`${logs.success.stdout}${logs.success.stderr}`)
        .pipe(reportCleanup);
    }
    if (fixture.managed && !fixtureConfiguration.keepContainer) {
      yield* docker(["rm", "--force", fixture.containerName]).pipe(reportCleanup);
      if (fixture.dataDirectory !== undefined) {
        const dataDirectory = fixture.dataDirectory;
        yield* fs.remove(dataDirectory, { recursive: true, force: true }).pipe(reportCleanup);
      }
    }
  });
}

const resetReusableSoulFireRuntime = Effect.fn("resetReusableSoulFireRuntime")(function* (
  soulfireDirectory: string,
  dedicatedJar: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { soulfireProcessFile } = yield* SmokeSettings;
  const serverDirectory = path.join(soulfireDirectory, "server");
  yield* fs.makeDirectory(serverDirectory, { recursive: true });
  yield* stopReusableSoulFireProcesses(serverDirectory, dedicatedJar);
  yield* Effect.all(
    [
      fs.remove(path.join(serverDirectory, "soulfire.sqlite"), { force: true }),
      fs.remove(path.join(serverDirectory, "soulfire.sqlite-shm"), { force: true }),
      fs.remove(path.join(serverDirectory, "soulfire.sqlite-wal"), { force: true }),
      fs.remove(path.join(serverDirectory, "object-storage"), {
        recursive: true,
        force: true,
      }),
      fs.remove(path.join(serverDirectory, "logs"), { recursive: true, force: true }),
      fs.remove(path.join(serverDirectory, "minecraft", "logs"), {
        recursive: true,
        force: true,
      }),
    ],
    { concurrency: "unbounded", discard: true },
  );
  yield* fs.remove(soulfireProcessFile, { force: true });
  yield* prepareSoulFireDownloadCache(soulfireDirectory);
});

const stopReusableSoulFireProcesses = Effect.fn("stopReusableSoulFireProcesses")(function* (
  serverDirectory: string,
  dedicatedJar: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const [expectedRunDirectory, expectedJar] = yield* Effect.all(
    [fs.realPath(serverDirectory), fs.realPath(dedicatedJar)],
    { concurrency: "unbounded" },
  );
  const recorded = yield* readSoulFireProcessRecord;
  const processIds = new Set<number>();
  if (recorded !== undefined && (yield* isProcessRunning(recorded.pid))) {
    const [recordedRunDirectory, recordedJar] = yield* Effect.all(
      [fs.realPath(recorded.runDirectory), fs.realPath(recorded.jarPath)],
      { concurrency: "unbounded" },
    );
    if (recordedRunDirectory !== expectedRunDirectory || recordedJar !== expectedJar) {
      return yield* SmokeFailure.make({
        message: `Refusing to stop recorded process ${recorded.pid}: its SoulFire runtime does not match ${expectedRunDirectory}`,
      });
    }
    processIds.add(recorded.pid);
  }

  const procEntries = yield* fs.readDirectoryEntries("/proc");
  const matchingProcessIds = yield* Effect.forEach(
    procEntries.flatMap((entry) => {
      const pid = Number(entry.name);
      return entry.type === "Directory" && Number.isSafeInteger(pid) && pid >= 1 ? [pid] : [];
    }),
    (pid) =>
      matchesSoulFireProcess(pid, expectedRunDirectory, expectedJar).pipe(
        Effect.map((matches) => (matches ? pid : undefined)),
      ),
    { concurrency: "unbounded" },
  );
  for (const pid of matchingProcessIds) {
    if (pid !== undefined) {
      processIds.add(pid);
    }
  }

  return yield* Effect.forEach(processIds, stopProcess, { concurrency: 1, discard: true });
});

const SoulFireProcessRecord = Schema.fromJsonString(
  Schema.Struct({
    jarPath: Schema.String,
    pid: Schema.Int.check(Schema.isGreaterThan(0)),
    runDirectory: Schema.String,
  }),
);

const readSoulFireProcessRecord = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { soulfireProcessFile } = yield* SmokeSettings;
  const source = yield* fs.readFileString(soulfireProcessFile).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.undefined,
    ),
  );
  if (source === undefined) {
    return undefined;
  }
  const { jarPath, pid, runDirectory } = yield* Schema.decodeEffect(SoulFireProcessRecord)(
    source,
  ).pipe(
    Effect.mapError((cause) =>
      SmokeFailure.make({
        message: `Invalid SoulFire process record at ${soulfireProcessFile}`,
        cause,
      }),
    ),
  );
  return { jarPath, pid, runDirectory } satisfies SoulFireProcessRecord;
});

function matchesSoulFireProcess(
  pid: number,
  expectedRunDirectory: string,
  expectedJar: string,
): Effect.Effect<boolean, PlatformError.PlatformError, FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const [workingDirectory, commandLine] = yield* Effect.all(
      [fs.realPath(`/proc/${pid}/cwd`), fs.readFileString(`/proc/${pid}/cmdline`)],
      { concurrency: "unbounded" },
    );
    if (workingDirectory !== expectedRunDirectory) {
      return false;
    }
    const processArguments = commandLine.split("\0").filter(Boolean);
    const jarFlag = processArguments.lastIndexOf("-jar");
    const jarArgument = processArguments[jarFlag + 1];
    return (
      jarFlag !== -1 &&
      jarArgument !== undefined &&
      (yield* fs.realPath(jarArgument)) === expectedJar
    );
  }).pipe(
    Effect.catchIf(
      (error) =>
        isNodeError(error.cause, "ENOENT") ||
        isNodeError(error.cause, "EACCES") ||
        isNodeError(error.cause, "ESRCH"),
      () => Effect.succeed(false),
    ),
  );
}

const stopProcess = Effect.fn("stopProcess")(function* (pid: number) {
  // Each step runs only when the previous one did not settle the outcome.
  const stopped =
    !(yield* isProcessRunning(pid)) ||
    !(yield* signalProcess(pid, "SIGTERM")) ||
    (yield* waitForProcessExit(pid, 5000)) ||
    !(yield* signalProcess(pid, "SIGKILL")) ||
    (yield* waitForProcessExit(pid, 2000));
  return yield* stopped
    ? Effect.void
    : Effect.fail(SmokeFailure.make({ message: `SoulFire process ${pid} did not stop` }));
});

function signalProcess(pid: number, signal: NodeJS.Signals): Effect.Effect<boolean, Error> {
  return processSignal(pid, signal, (cause) => (isNodeError(cause, "ESRCH") ? false : undefined));
}

const waitForProcessExit = Effect.fn("waitForProcessExit")(function* (
  pid: number,
  exitTimeoutMs: number,
) {
  const deadline = (yield* Clock.currentTimeMillis) + exitTimeoutMs;
  while ((yield* Clock.currentTimeMillis) < deadline) {
    if (!(yield* isProcessRunning(pid))) {
      return true;
    }
    yield* Effect.sleep(100);
  }
  return !(yield* isProcessRunning(pid));
});

function isProcessRunning(pid: number): Effect.Effect<boolean, Error> {
  return processSignal(pid, 0, (cause) => {
    if (isNodeError(cause, "ESRCH")) {
      return false;
    }
    return isNodeError(cause, "EPERM") ? true : undefined;
  });
}

/// Sends a signal and reports whether the process received it. `recover` maps
/// expected errors to a result and returns undefined for unexpected errors.
function processSignal(
  pid: number,
  signal: NodeJS.Signals | 0,
  recover: (cause: unknown) => boolean | undefined,
): Effect.Effect<boolean, Error> {
  return Effect.try({
    try: () => process.kill(pid, signal),
    catch: (cause) =>
      SmokeFailure.make({ message: cause instanceof Error ? cause.message : String(cause), cause }),
  }).pipe(
    Effect.matchEffect({
      onFailure: (failure) => {
        const recovered = recover(failure.cause);
        return recovered === undefined ? Effect.fail(failure) : Effect.succeed(recovered);
      },
      onSuccess: () => Effect.succeed(true),
    }),
  );
}

function isNodeError(cause: unknown, code: string): cause is NodeJS.ErrnoException {
  return cause instanceof Error && "code" in cause && cause.code === code;
}

const prepareSoulFireDownloadCache = Effect.fn("prepareSoulFireDownloadCache")(function* (
  soulfireDirectory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { soulfireDownloadCacheDirectory } = yield* SmokeSettings;
  const serverDirectory = path.join(soulfireDirectory, "server");
  const sessionDownloadDirectory = path.join(serverDirectory, "mc-downloads");
  yield* Effect.all(
    [
      fs.makeDirectory(serverDirectory, { recursive: true }),
      fs.makeDirectory(soulfireDownloadCacheDirectory, { recursive: true }),
    ],
    { concurrency: "unbounded", discard: true },
  );
  const linked = yield* Effect.gen(function* () {
    const metadata = yield* fs.lstat(sessionDownloadDirectory);
    if (metadata.type === "SymbolicLink") {
      const target = yield* fs.readLink(sessionDownloadDirectory);
      if (path.resolve(serverDirectory, target) === soulfireDownloadCacheDirectory) {
        return true;
      }
    }
    yield* fs.remove(sessionDownloadDirectory, { recursive: true, force: true });
    return false;
  }).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(false),
    ),
  );
  if (!linked) {
    yield* fs.symlink(soulfireDownloadCacheDirectory, sessionDownloadDirectory);
  }
});

function provisionBot(
  fixture: ControlledMinecraftFixture,
  username: string,
): Effect.Effect<void, Error, SmokeServices> {
  const commands = [
    "minecraft:cooked_beef 64",
    "minecraft:oak_log 64",
    "minecraft:cobblestone 64",
    "minecraft:iron_ingot 64",
    "minecraft:iron_pickaxe 1",
    "minecraft:water_bucket 1",
    "minecraft:flint_and_steel 1",
    "minecraft:shield 1",
    "minecraft:obsidian 64",
    "minecraft:blaze_rod 16",
    "minecraft:ender_pearl 32",
    "minecraft:ender_eye 32",
    "minecraft:bow 1",
    "minecraft:arrow 64",
    "minecraft:torch 64",
    "minecraft:diamond_sword 1",
    "minecraft:diamond_pickaxe 1",
    "minecraft:diamond_helmet 1",
    "minecraft:diamond_chestplate 1",
    "minecraft:diamond_leggings 1",
    "minecraft:diamond_boots 1",
  ].map((item) => `give ${username} ${item}`);
  return Effect.forEach(
    [
      ...commands,
      `effect give ${username} minecraft:resistance infinite 4 true`,
      `effect give ${username} minecraft:regeneration infinite 4 true`,
      `effect give ${username} minecraft:saturation infinite 0 true`,
      `spawnpoint ${username} ${fixture.spawn.x} ${fixture.spawn.y} ${fixture.spawn.z}`,
      `tp ${username} ${fixture.spawn.x + 0.5} ${fixture.spawn.y} ${fixture.spawn.z + 0.5}`,
    ],
    (command) =>
      rcon(fixture.containerName, command).pipe(
        Effect.flatMap((result) =>
          /No (?:player|entity) was found|Incorrect argument/iu.test(result.stdout)
            ? Effect.fail(
                SmokeFailure.make({
                  message: `Minecraft rejected fixture command ${command}: ${result.stdout.trim()}`,
                }),
              )
            : Effect.void,
        ),
      ),
    {
      concurrency: 1,
      discard: true,
    },
  );
}

function controlEndEncounter(
  fixture: ControlledMinecraftFixture,
  username: string,
  bot: SoulFireBot,
): Effect.Effect<never, never, SmokeServices> {
  return Effect.gen(function* () {
    const prepared = yield* Ref.make(false);
    const dying = yield* Ref.make(false);
    const tick = bot.world.player().pipe(
      Effect.flatMap((player) => {
        if (!isEnd(player.position?.dimension ?? "")) {
          return Effect.void;
        }
        return Effect.gen(function* () {
          const isPrepared = yield* Ref.get(prepared);
          if (!isPrepared) {
            yield* rcon(
              fixture.containerName,
              "execute in minecraft:the_end run kill @e[type=minecraft:end_crystal]",
            );
            yield* rcon(
              fixture.containerName,
              "execute in minecraft:the_end run fill 0 48 -8 105 48 8 minecraft:end_stone",
            );
            const dragon = yield* rcon(
              fixture.containerName,
              "execute in minecraft:the_end run attribute @e[type=minecraft:ender_dragon,limit=1] minecraft:max_health base set 1",
            );
            if (/No entity was found|Incorrect argument/iu.test(dragon.stdout)) {
              return;
            }
            const staged = yield* rcon(
              fixture.containerName,
              "execute in minecraft:the_end run data merge entity @e[type=minecraft:ender_dragon,limit=1] {DragonPhase:6}",
            );
            if (!staged.stdout.includes("Modified entity data")) {
              return;
            }
            const teleported = yield* rcon(
              fixture.containerName,
              `execute in minecraft:the_end at @a[name=${username},limit=1] run tp @e[type=minecraft:ender_dragon,limit=1] ~-20 ~3 ~`,
            );
            if (!teleported.stdout.includes("Teleported")) {
              return;
            }
            yield* Ref.set(prepared, true);
            yield* record("end-encounter-prepared", {
              dragon: dragon.stdout.trim(),
              staged: staged.stdout.trim(),
              teleported: teleported.stdout.trim(),
            });
          }
          if (yield* Ref.get(dying)) {
            return;
          }
          const phase = yield* rcon(
            fixture.containerName,
            "execute in minecraft:the_end run data get entity @e[type=minecraft:ender_dragon,limit=1] DragonPhase",
          );
          if (/following entity data:\s*9\s*$/iu.test(phase.stdout.trim())) {
            yield* Ref.set(dying, true);
            yield* record("end-encounter-dying", {
              phase: phase.stdout.trim(),
            });
          }
        });
      }),
      Effect.catch((error) => Effect.logDebug("End encounter monitor failed", error)),
      Effect.andThen(Effect.sleep(1000)),
    );
    return yield* Effect.forever(tick);
  });
}

const findDedicatedJar = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { repositoryRoot } = yield* SmokeSettings;
  const directory = path.join(repositoryRoot, "dedicated-launcher", "build", "libs");
  const candidates = (yield* fs.readDirectory(directory)).filter(
    (name) =>
      /^SoulFireDedicated-.+\.jar$/u.test(name) &&
      !name.endsWith("-javadoc.jar") &&
      !name.endsWith("-sources.jar") &&
      !name.endsWith("-unshaded.jar"),
  );
  const [candidate] = candidates;
  if (candidates.length !== 1 || candidate === undefined) {
    return yield* SmokeFailure.make({
      message: `Expected one dedicated SoulFire JAR in ${directory}, found ${
        candidates.join(", ") || "none"
      }`,
    });
  }
  return path.join(directory, candidate);
}).pipe(labelFailure("find dedicated SoulFire JAR"));

const findJava = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { javaPath } = yield* SmokeSettings;
  return yield* fs.realPath(javaPath);
}).pipe(labelFailure("find Java"));

function docker(args: readonly string[]): Effect.Effect<CommandResult, Error, SmokeServices> {
  return runCommand("docker", args);
}

function rcon(
  target: string | ControlledMinecraftFixture,
  command: string,
): Effect.Effect<CommandResult, Error, SmokeServices> {
  const containerName = typeof target === "string" ? target : target.containerName;
  return docker(["exec", containerName, "rcon-cli", command]).pipe(
    Effect.tap((result) => record("rcon", { command, output: result.stdout.trim() })),
  );
}

function waitForMinecraftServer(
  containerName: string,
): Effect.Effect<CommandResult, Error, SmokeServices> {
  return poll(
    docker(["logs", containerName]).pipe(
      Effect.filterOrFail(
        (result) => /Done \([^)]+\)! For help/iu.test(`${result.stdout}\n${result.stderr}`),
        () => SmokeFailure.make({ message: "Minecraft has not finished starting" }),
      ),
    ),
    "Minecraft server readiness",
    300,
    1000,
  );
}

function publishedMinecraftPort(
  containerName: string,
): Effect.Effect<number, Error, SmokeServices> {
  return docker(["port", containerName, "25565/tcp"]).pipe(
    Effect.flatMap((result) => parsePublishedPort(result.stdout)),
  );
}

function assertAdminCommandPolicy(
  fixture: SurvivalMinecraftFixture,
): Effect.Effect<void, Error, SmokeServices> {
  return docker(["logs", fixture.containerName]).pipe(
    Effect.flatMap((result) => {
      const logs = `${result.stdout}\n${result.stderr}`;
      const adminLines = logs
        .split(/\r?\n/u)
        .filter((line) => /\[Rcon:|issued server command:|made .* a server operator/iu.test(line));
      if (adminLines.length > 0) {
        return Effect.fail(
          SmokeFailure.make({
            message: `Authoritative smoke violated its administrative command policy:\n${adminLines.join(
              "\n",
            )}`,
          }),
        );
      }
      return record("admin-command-audit", {
        passed: true,
        rconEnabled: false,
        commandsObserved: 0,
      });
    }),
  );
}

function runCommand(
  command: string,
  args: readonly string[],
): Effect.Effect<CommandResult, Error, ChildProcessSpawner.ChildProcessSpawner> {
  const commandLine = [command, ...args].join(" ");
  return Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const handle = yield* spawner.spawn(ChildProcess.make(command, args));
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          handle.stdout.pipe(Stream.decodeText, Stream.mkString),
          handle.stderr.pipe(Stream.decodeText, Stream.mkString),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0) {
        return yield* SmokeFailure.make({ message: `Command failed: ${commandLine}\n${stderr}` });
      }
      return { stdout, stderr };
    }),
  ).pipe(labelFailure(commandLine));
}

function guardStartupAir(bot: SoulFireBot): Effect.Effect<never> {
  const tick = bot.world.player().pipe(
    Effect.flatMap((player) =>
      !player.dead && player.maxAir > 0 && player.air < player.maxAir
        ? bot.setMovement({ jump: true })
        : bot.resetMovement(),
    ),
    reportCleanup,
    Effect.andThen(Effect.sleep(100)),
  );
  return tick.pipe(Effect.forever);
}

function poll<A, R>(
  effect: Effect.Effect<A, Error, R>,
  description: string,
  attempts: number,
  delayMs: number,
): Effect.Effect<A, Error, R> {
  return effect.pipe(
    Effect.matchEffect({
      onFailure: (cause) =>
        attempts <= 1
          ? Effect.fail(
              SmokeFailure.make({ message: `${description} did not become ready`, cause }),
            )
          : Effect.sleep(delayMs).pipe(
              Effect.andThen(poll(effect, description, attempts - 1, delayMs)),
            ),
      onSuccess: Effect.succeed,
    }),
  );
}

function queryDebugTimeline(
  debugTimeline: SmokeDebugTimeline,
  input: unknown,
): Result.Result<readonly unknown[], SmokeDebugRequestError> {
  return Result.gen(function* () {
    const request = yield* debugRecord(input, "event query");
    const kinds = (yield* optionalDebugString(request, "kind"))
      ?.split(",")
      .map((kind) => kind.trim())
      .filter((kind) => kind.length > 0);
    return debugTimeline.query({
      ...(kinds === undefined || kinds.length === 0 ? {} : { kinds }),
      limit:
        (yield* optionalDebugInteger(request, "limit", 1, debugTimeline.maximumEntries)) ?? 250,
    });
  });
}

function captureSmokeDiagnostics(
  options: Readonly<{
    activePath: SmokeActivePathTrace | undefined;
    bot: SoulFireBot;
    debugTimeline: SmokeDebugTimeline;
    driver: BeatGameDriver;
    environment: () => unknown;
    input: unknown;
    lastPathOutcome: SmokePathOutcome | undefined;
    run: BeatGameRun;
    strategy: BeatGameStrategy;
  }>,
): Effect.Effect<
  unknown,
  BeatGameDriverError | BeatGameError | SmokeDebugRequestError | SoulFireOperationError | TypeError
> {
  const { debugTimeline } = options;
  return Effect.gen(function* () {
    const { localBlockRadius, entityRadius, surfaceRadius, historyLimit } =
      yield* Effect.fromResult(
        Result.gen(function* () {
          const request = yield* debugRecord(options.input, "diagnostic snapshot request");
          return {
            localBlockRadius: (yield* optionalDebugInteger(request, "blockRadius", 1, 12)) ?? 5,
            entityRadius: (yield* optionalDebugInteger(request, "entityRadius", 1, 128)) ?? 48,
            surfaceRadius: (yield* optionalDebugInteger(request, "surfaceRadius", 1, 64)) ?? 12,
            historyLimit: (yield* optionalDebugInteger(request, "historyLimit", 1, 200)) ?? 40,
          };
        }),
      );
    const startedAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
    const [snapshot, observation] = yield* Effect.all(
      [options.run.snapshot, options.driver.observe],
      { concurrency: "unbounded" },
    );
    const origin = observation.player.position;
    const [blocks, entities, surface] = yield* Effect.all(
      [
        options.driver.queryBlocks({
          center: origin,
          radius: localBlockRadius,
          selector: {},
          maximumResults: Math.ceil((4 / 3) * Math.PI * localBlockRadius ** 3) + 32,
        }),
        options.driver.queryEntities({
          origin,
          radius: entityRadius,
          selector: {},
          maximumResults: 256,
        }),
        options.driver.sampleSurface(origin, surfaceRadius, 2),
      ],
      { concurrency: "unbounded" },
    );
    const finalPlayer = yield* options.bot.world.player();
    const completedAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
    const planner = snapshot.checkpoint.planner;
    const finalPosition = finalPlayer.position ?? origin;
    const nextIfReplanned = yield* Effect.fromResult(
      decideBeatGameAction({
        checkpoint: snapshot.checkpoint,
        observation,
        strategy: options.strategy,
      }),
    );
    return {
      run: {
        runId: snapshot.checkpoint.runId,
        phase: planner.phase,
        status: planner.status,
        objective: planner.objective,
        currentAction: planner.currentAction,
        currentActionId: planner.currentActionId,
        retryCount: planner.retryCount,
        pendingRequirements: planner.requirements.filter((requirement) => !requirement.satisfied),
        lastStableAction: snapshot.checkpoint.lastStableAction,
      },
      player: observation.player,
      inventory: observation.inventory,
      environment: options.environment(),
      decision: {
        ...buildSmokeDecisionDiagnostics({
          checkpoint: snapshot.checkpoint,
          observation,
          strategy: options.strategy,
          nextIfReplanned,
        }),
        latestActionEvent: latestDebugTimelineEntry(debugTimeline, ["beat-game-event"], (entry) =>
          isBeatGameActionEvent(entry),
        ),
        activity: queryCurrentDecisionActivity(debugTimeline, planner.currentAction, 100),
      },
      spatial: buildSmokeSpatialDiagnostics({
        origin,
        originVelocity: observation.player.velocity,
        finalPosition,
        localBlockRadius,
        entityRadius,
        surfaceRadius,
        startedAt,
        completedAt,
        blocks,
        entities,
        surface,
      }),
      pathfinding: {
        active:
          options.activePath === undefined
            ? undefined
            : buildSmokeActivePathDiagnostics(options.activePath, finalPosition, completedAt),
        lastOutcome: options.lastPathOutcome,
      },
      decisions: querySignificantDebugActivity(debugTimeline, historyLimit),
      currentIntent: {
        taskStarted: latestDebugTimelineEntry(debugTimeline, "task-started"),
        taskProgress: latestDebugTimelineEntry(debugTimeline, "task-progress-observed"),
        taskFailure: latestDebugTimelineEntry(debugTimeline, ["task-failed", "task-interrupted"]),
        pathStarted: latestDebugTimelineEntry(debugTimeline, [
          "pathfind-started",
          "pathfind-xz-started",
        ]),
        pathFailure: latestDebugTimelineEntry(debugTimeline, [
          "pathfind-failed",
          "pathfind-interrupted",
          "pathfind-xz-failed",
          "pathfind-xz-interrupted",
        ]),
        primitiveStarted: latestDebugTimelineEntry(debugTimeline, "primitive-started"),
        primitiveFailure: latestDebugTimelineEntry(debugTimeline, [
          "primitive-failed",
          "primitive-interrupted",
        ]),
      },
      paths: debugTimeline.query({
        kinds: [
          "pathfind-started",
          "pathfind-completed",
          "pathfind-failed",
          "pathfind-interrupted",
          "pathfind-xz-started",
          "pathfind-xz-completed",
          "pathfind-xz-failed",
          "pathfind-xz-interrupted",
        ],
        limit: historyLimit,
      }),
      tasks: debugTimeline.query({
        kinds: [
          "task-started",
          "task-progress-observed",
          "task-completed",
          "task-failed",
          "task-interrupted",
        ],
        limit: historyLimit,
      }),
    };
  });
}

function latestDebugTimelineEntry(
  debugTimeline: SmokeDebugTimeline,
  kinds: string | readonly string[],
  predicate: (entry: unknown) => boolean = () => true,
): unknown {
  return debugTimeline
    .query({
      kinds: typeof kinds === "string" ? [kinds] : kinds,
      limit: debugTimeline.maximumEntries,
    })
    .findLast((entry) => predicate(entry));
}

function isBeatGameActionEvent(entry: unknown): boolean {
  if (!isDebugRecord(entry) || entry["kind"] !== "beat-game-event") {
    return false;
  }
  const event = entry["event"];
  return (
    isDebugRecord(event) &&
    typeof event["type"] === "string" &&
    ["action-started", "action-retried", "action-succeeded", "action-failed"].includes(
      event["type"],
    )
  );
}

function querySignificantDebugActivity(
  debugTimeline: SmokeDebugTimeline,
  limit: number,
): readonly unknown[] {
  return debugTimeline
    .query({
      kinds: [
        "beat-game-event",
        "primitive-started",
        "primitive-failed",
        "primitive-interrupted",
        "task-started",
        "task-failed",
        "task-interrupted",
      ],
      limit: debugTimeline.maximumEntries,
    })
    .filter((entry) => {
      if (!isDebugRecord(entry) || entry["kind"] !== "beat-game-event") {
        return true;
      }
      const event = entry["event"];
      return (
        isDebugRecord(event) &&
        typeof event["type"] === "string" &&
        !["checkpoint-saved", "observation-recorded", "team-claim-changed"].includes(event["type"])
      );
    })
    .slice(-limit);
}

function queryCurrentDecisionActivity(
  debugTimeline: SmokeDebugTimeline,
  currentAction: string | undefined,
  limit: number,
) {
  const activity = debugTimeline.query({
    kinds: [
      "beat-game-event",
      "block-query",
      "entity-query",
      "pathfind-started",
      "pathfind-completed",
      "pathfind-failed",
      "pathfind-interrupted",
      "pathfind-xz-started",
      "pathfind-xz-completed",
      "pathfind-xz-failed",
      "pathfind-xz-interrupted",
      "player-vitals-observed",
      "primitive-started",
      "primitive-completed",
      "primitive-failed",
      "primitive-interrupted",
      "task-started",
      "task-progress-observed",
      "task-completed",
      "task-failed",
      "task-interrupted",
    ],
    limit: debugTimeline.maximumEntries,
  });
  if (currentAction === undefined) {
    return {
      action: undefined,
      correlatedSince: undefined,
      entries: [],
      recentActionOutcomes: recentActionOutcomes(activity),
    };
  }
  const started = activity.findLast((entry) => {
    if (!isDebugRecord(entry) || entry["kind"] !== "beat-game-event") {
      return false;
    }
    const event = entry["event"];
    return (
      isDebugRecord(event) &&
      event["type"] === "action-started" &&
      event["action"] === currentAction
    );
  });
  const correlatedSince = debugObservedAt(started);
  const activeContext = currentDebugActionContext(debugTimeline);
  const effectiveCorrelatedSince =
    correlatedSince ??
    (activeContext?.action === currentAction ? activeContext.startedAt : undefined);
  return {
    action: currentAction,
    correlatedSince: effectiveCorrelatedSince,
    correlation:
      effectiveCorrelatedSince === undefined
        ? "No active action start is available"
        : correlatedSince === undefined
          ? "Entries are correlated from the retained active action context"
          : "Entries are correlated from the latest matching action-start event",
    entries: activity
      .filter((entry) => {
        const observedAt = debugObservedAt(entry);
        return (
          effectiveCorrelatedSince === undefined ||
          observedAt === undefined ||
          observedAt >= effectiveCorrelatedSince
        );
      })
      .slice(-limit)
      .map((entry) => compactDecisionActivityEntry(entry)),
    recentActionOutcomes: recentActionOutcomes(activity),
  };
}

function compactDecisionActivityEntry(entry: unknown): unknown {
  if (!isDebugRecord(entry)) {
    return entry;
  }
  if (entry["kind"] === "block-query") {
    return compactBlockQueryActivity(entry);
  }
  if (entry["kind"] !== "entity-query") {
    return entry;
  }
  const entities = Array.isArray(entry["entities"]) ? entry["entities"].filter(isDebugRecord) : [];
  const byEntityType = new Map<string, number>();
  for (const entity of entities) {
    const entityType = typeof entity["entityType"] === "string" ? entity["entityType"] : "unknown";
    byEntityType.set(entityType, (byEntityType.get(entityType) ?? 0) + 1);
  }
  const { entities: _entities, ...metadata } = entry;
  return {
    ...metadata,
    result: {
      count: entities.length,
      byEntityType: [...byEntityType]
        .map(([entityType, count]) => ({ entityType, count }))
        .toSorted(
          (left, right) =>
            right.count - left.count || left.entityType.localeCompare(right.entityType),
        ),
      // oxlint-disable-next-line oxc/no-map-spread -- the spreads only add optional properties when they are defined
      sample: entities.slice(0, 12).map((entity) => ({
        networkId: entity["networkId"],
        entityType: entity["entityType"],
        position: entity["position"],
        alive: entity["alive"],
        ...(entity["health"] === undefined ? {} : { health: entity["health"] }),
        ...(entity["itemId"] === undefined ? {} : { itemId: entity["itemId"] }),
        ...(entity["target"] === undefined ? {} : { target: entity["target"] }),
      })),
    },
  };
}

function compactBlockQueryActivity(entry: Readonly<Record<string, unknown>>): unknown {
  const blocks = Array.isArray(entry["blocks"]) ? entry["blocks"].filter(isDebugRecord) : [];
  const byBlockId = new Map<string, number>();
  for (const block of blocks) {
    const blockId = typeof block["blockId"] === "string" ? block["blockId"] : "unknown";
    byBlockId.set(blockId, (byBlockId.get(blockId) ?? 0) + 1);
  }
  const { blocks: _blocks, ...metadata } = entry;
  return {
    ...metadata,
    result: {
      count: typeof entry["resultCount"] === "number" ? entry["resultCount"] : blocks.length,
      sampleTruncated: entry["resultsTruncated"] === true,
      byBlockId: [...byBlockId]
        .map(([blockId, count]) => ({ blockId, count }))
        .toSorted(
          (left, right) => right.count - left.count || left.blockId.localeCompare(right.blockId),
        ),
      sample: blocks.slice(0, 16).map((block) => ({
        blockId: block["blockId"],
        position: block["position"],
        properties: block["properties"],
        diggable: block["diggable"],
        replaceable: block["replaceable"],
        solid: block["solid"],
      })),
    },
  };
}

function shouldTraceBlockQuery(query: BeatGameQueryBlocks): boolean {
  return (
    query.radius <= 0.5 ||
    Struct.keys(query.selector).some((key) => {
      const value: unknown = query.selector[key];
      if (value === undefined) {
        return false;
      }
      if (Array.isArray(value)) {
        return value.length > 0;
      }
      return typeof value !== "object" || value === null || EffectRecord.keys(value).length > 0;
    })
  );
}

function recentActionOutcomes(activity: readonly unknown[]): readonly unknown[] {
  return activity
    .filter((entry) => {
      if (!isDebugRecord(entry) || entry["kind"] !== "beat-game-event") {
        return false;
      }
      const event = entry["event"];
      return (
        isDebugRecord(event) &&
        typeof event["type"] === "string" &&
        ["action-succeeded", "action-failed"].includes(event["type"])
      );
    })
    .slice(-12);
}

function debugObservedAt(entry: unknown): string | undefined {
  if (!isDebugRecord(entry)) {
    return undefined;
  }
  return typeof entry["observedAt"] === "string" ? entry["observedAt"] : undefined;
}

function isDebugRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseDebugBlockRequest(input: unknown): Result.Result<
  Readonly<{
    position: Readonly<{ x: number; y: number; z: number; dimension: string }>;
    includeBlockEntity: boolean;
    includeShapes: boolean;
  }>,
  SmokeDebugRequestError
> {
  return Result.gen(function* () {
    const request = yield* debugRecord(input, "block request");
    return {
      position: yield* debugPosition(request["position"], "position", true),
      includeBlockEntity: (yield* optionalDebugBoolean(request, "includeBlockEntity")) ?? true,
      includeShapes: (yield* optionalDebugBoolean(request, "includeShapes")) ?? true,
    };
  });
}

function inspectDebugWorldVolume(
  bot: SoulFireBot,
  input: unknown,
): Effect.Effect<unknown, SmokeDebugRequestError | SoulFireOperationError> {
  return Effect.gen(function* () {
    const parsed = yield* Effect.fromResult(
      Result.gen(function* () {
        const request = yield* debugRecord(input, "nearby world request");
        return {
          center:
            request["center"] === undefined
              ? undefined
              : yield* debugPosition(request["center"], "center", true),
          horizontalRadius: (yield* optionalDebugInteger(request, "horizontalRadius", 0, 32)) ?? 8,
          verticalRadius: (yield* optionalDebugInteger(request, "verticalRadius", 0, 16)) ?? 4,
          includeAir: (yield* optionalDebugBoolean(request, "includeAir")) ?? false,
          includeBlockEntity: (yield* optionalDebugBoolean(request, "includeBlockEntity")) ?? true,
          includeShapes: (yield* optionalDebugBoolean(request, "includeShapes")) ?? false,
        };
      }),
    );
    const center =
      parsed.center ??
      (yield* bot.world.player().pipe(
        Effect.flatMap((player) =>
          player.position === undefined
            ? Effect.fail(smokeDebugRequestError("The bot player has no current position", 409))
            : Effect.succeed({
                x: Math.floor(player.position.x),
                y: Math.floor(player.position.y),
                z: Math.floor(player.position.z),
                dimension: player.position.dimension,
              }),
        ),
      ));
    const width = parsed.horizontalRadius * 2 + 1;
    const height = parsed.verticalRadius * 2 + 1;
    const volume = width * width * height;
    if (volume > 32_768) {
      return yield* smokeDebugRequestError(
        `Requested block volume ${volume} exceeds the 32768 block limit`,
      );
    }
    const positions: Readonly<{
      x: number;
      y: number;
      z: number;
      dimension: string;
    }>[] = [];
    for (
      let x = center.x - parsed.horizontalRadius;
      x <= center.x + parsed.horizontalRadius;
      x += 1
    ) {
      for (
        let y = center.y - parsed.verticalRadius;
        y <= center.y + parsed.verticalRadius;
        y += 1
      ) {
        for (
          let z = center.z - parsed.horizontalRadius;
          z <= center.z + parsed.horizontalRadius;
          z += 1
        ) {
          positions.push({ x, y, z, dimension: center.dimension });
        }
      }
    }
    const blocks = yield* Effect.forEach(
      positions,
      (position) =>
        bot.world
          .block({
            position,
            includeBlockEntity: parsed.includeBlockEntity,
            includeShapes: parsed.includeShapes,
          })
          .pipe(Effect.map((response) => ({ position, ...response }))),
      { concurrency: 32 },
    );
    return {
      center,
      horizontalRadius: parsed.horizontalRadius,
      verticalRadius: parsed.verticalRadius,
      scanned: blocks.length,
      blocks: parsed.includeAir
        ? blocks
        : blocks.filter(({ block }) => block !== undefined && block.blockId !== "minecraft:air"),
    };
  });
}

function parseDebugBlockQuery(
  input: unknown,
): Result.Result<BeatGameQueryBlocks, SmokeDebugRequestError> {
  return Result.gen(function* () {
    const request = yield* debugRecord(input, "block query");
    return {
      center: yield* debugPosition(request["center"], "center"),
      radius: yield* debugNumber(request, "radius", 0, 512),
      selector: yield* debugBlockSelector(request["selector"]),
      ...(request["maximumResults"] === undefined
        ? {}
        : {
            maximumResults: yield* debugInteger(request, "maximumResults", 1, 10_000),
          }),
    };
  });
}

function parseDebugEntityQuery(
  input: unknown,
): Result.Result<BeatGameQueryEntities, SmokeDebugRequestError> {
  return Result.gen(function* () {
    const request = yield* debugRecord(input, "entity query");
    return {
      ...(request["origin"] === undefined
        ? {}
        : { origin: yield* debugPosition(request["origin"], "origin") }),
      radius: yield* debugNumber(request, "radius", 0, 1024),
      selector: yield* debugEntitySelector(request["selector"]),
      ...(request["maximumResults"] === undefined
        ? {}
        : {
            maximumResults: yield* debugInteger(request, "maximumResults", 1, 10_000),
          }),
    };
  });
}

function parseDebugRaycast(
  input: unknown,
): Result.Result<BeatGameRaycastQuery, SmokeDebugRequestError> {
  return Result.gen(function* () {
    const request = yield* debugRecord(input, "raycast request");
    const direction = yield* debugRecord(request["direction"], "direction");
    return {
      direction: {
        x: yield* debugNumber(direction, "x", -1, 1),
        y: yield* debugNumber(direction, "y", -1, 1),
        z: yield* debugNumber(direction, "z", -1, 1),
      },
      maximumDistance: yield* debugNumber(request, "maximumDistance", 0.01, 512),
      ...(request["includeFluids"] === undefined
        ? {}
        : { includeFluids: yield* debugBoolean(request, "includeFluids") }),
    };
  });
}

function parseDebugSurfaceRequest(input: unknown): Result.Result<
  Readonly<{
    center: BeatGamePosition;
    radius: number;
    sampleStep: number;
  }>,
  SmokeDebugRequestError
> {
  return Result.gen(function* () {
    const request = yield* debugRecord(input, "surface request");
    return {
      center: yield* debugPosition(request["center"], "center"),
      radius: (yield* optionalDebugInteger(request, "radius", 0, 512)) ?? 16,
      sampleStep: (yield* optionalDebugInteger(request, "sampleStep", 1, 64)) ?? 1,
    };
  });
}

function parseDebugPathPlan(input: unknown): Result.Result<
  Readonly<{
    position: BeatGamePosition;
    radius: number;
    policy: BeatGamePathPolicy;
  }>,
  SmokeDebugRequestError
> {
  return Result.gen(function* () {
    const request = yield* debugRecord(input, "path plan request");
    const suppliedPolicy =
      request["policy"] === undefined ? {} : yield* debugRecord(request["policy"], "policy");
    const defaults = defaultBeatGameStrategy.path;
    return {
      position: yield* debugPosition(request["position"], "position"),
      radius: (yield* optionalDebugNumber(request, "radius", 0, 128)) ?? 1,
      policy: {
        allowMining:
          (yield* optionalDebugBoolean(suppliedPolicy, "allowMining")) ?? defaults.allowMining,
        allowPlacing:
          (yield* optionalDebugBoolean(suppliedPolicy, "allowPlacing")) ?? defaults.allowPlacing,
        maxFallDistance:
          (yield* optionalDebugInteger(suppliedPolicy, "maxFallDistance", 0, 64)) ??
          defaults.maxFallDistance,
        maxSearchTimeMs:
          (yield* optionalDebugInteger(suppliedPolicy, "maxSearchTimeMs", 1, 10 * 60_000)) ??
          defaults.maxSearchTimeMs,
        ...(suppliedPolicy["avoidFluids"] === undefined
          ? {}
          : {
              avoidFluids: yield* debugBoolean(suppliedPolicy, "avoidFluids"),
            }),
        ...(suppliedPolicy["sprint"] === undefined
          ? {}
          : { sprint: yield* debugBoolean(suppliedPolicy, "sprint") }),
        ...(suppliedPolicy["minimumY"] === undefined
          ? {}
          : {
              minimumY: yield* debugInteger(suppliedPolicy, "minimumY", -2048, 2048),
            }),
        ...(suppliedPolicy["maximumY"] === undefined
          ? {}
          : {
              maximumY: yield* debugInteger(suppliedPolicy, "maximumY", -2048, 2048),
            }),
        ...(suppliedPolicy["additionalPlaceItemIds"] === undefined
          ? {}
          : {
              additionalPlaceItemIds: yield* debugStringArray(
                suppliedPolicy["additionalPlaceItemIds"],
                "policy.additionalPlaceItemIds",
              ),
            }),
      },
    };
  });
}

function captureSmokeActivePath(
  options: Readonly<{
    activePath: SmokeActivePathTrace | undefined;
    bot: SoulFireBot;
    includePlan: boolean;
    lastPathOutcome: SmokePathOutcome | undefined;
    taskRoute: ReturnType<typeof latestSmokeTaskRoute>;
  }>,
): Effect.Effect<unknown, SmokeDebugRequestError | SoulFireOperationError> {
  if (options.activePath === undefined) {
    return Effect.succeed({
      status: options.taskRoute === undefined ? "idle" : "task-active",
      taskRoute: options.taskRoute,
      lastOutcome: options.lastPathOutcome,
    });
  }
  const trace = options.activePath;
  return Effect.gen(function* () {
    const player = yield* options.bot.world.player();
    if (player.position === undefined) {
      return yield* smokeDebugRequestError("The bot player has no current position", 409);
    }
    const observedAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
    const diagnostics = buildSmokeActivePathDiagnostics(trace, player.position, observedAt);
    if (!options.includePlan) {
      return {
        ...diagnostics,
        taskRoute: options.taskRoute,
        lastOutcome: options.lastPathOutcome,
      };
    }
    const goal =
      trace.goal.type === "position"
        ? goals.near(trace.goal.position, trace.goal.radius)
        : goals.xz(trace.goal.x, trace.goal.z, {
            dimension: trace.goal.dimension,
            radius: trace.goal.radius,
          });
    const plan = yield* options.bot.pathfinder
      .plan(goal, {
        path: pathfinderOptions(trace.policy),
        includeDescriptions: true,
      })
      .pipe(
        Effect.map((result) => ({ ok: true as const, result })),
        Effect.catch((cause) =>
          Effect.succeed({
            ok: false as const,
            error: cause instanceof Error ? cause.message : String(cause),
          }),
        ),
      );
    return {
      ...diagnostics,
      taskRoute: options.taskRoute,
      plan,
      lastOutcome: options.lastPathOutcome,
    };
  });
}

function latestSmokeTaskRoute(debugTimeline: SmokeDebugTimeline, capturedAt: string) {
  const activity = debugTimeline.query({
    kinds: [
      "task-started",
      "task-progress-observed",
      "task-completed",
      "task-failed",
      "task-interrupted",
    ],
    limit: debugTimeline.maximumEntries,
  });
  const latest = activity.at(-1);
  if (!isDebugRecord(latest) || latest["kind"] !== "task-progress-observed") {
    return undefined;
  }
  return buildSmokeStuckDiagnostics({
    capturedAt,
    activity,
  }).latestTask;
}

function pathfinderOptions(policy: BeatGamePathPolicy) {
  const timeoutSeconds = Math.max(1, Math.ceil(policy.maxSearchTimeMs / 1000));
  return {
    allowMining: policy.allowMining,
    allowPlacing: policy.allowPlacing,
    avoidFluids: policy.avoidFluids ?? false,
    timeoutSeconds,
    searchTimeoutSeconds: timeoutSeconds,
    ...(policy.additionalPlaceItemIds === undefined || policy.additionalPlaceItemIds.length === 0
      ? {}
      : { additionalPlaceItemIds: [...policy.additionalPlaceItemIds] }),
    ...(policy.sprint === undefined ? {} : { sprint: policy.sprint }),
    ...(policy.minimumY === undefined ? {} : { minimumY: policy.minimumY }),
    ...(policy.maximumY === undefined ? {} : { maximumY: policy.maximumY }),
  };
}

/// Runs explicitly enabled debug JavaScript. The source is the body of an async
/// function that receives `context`. When it returns an Effect, the Effect runs
/// with the smoke services before the result is sent.
function evaluateDebugSource(
  input: unknown,
  context: Readonly<Record<string, unknown>>,
): Effect.Effect<unknown, SmokeDebugRequestError | SmokeFailure, SmokeServices> {
  const failure = (cause: unknown) =>
    SmokeFailure.make({
      message: cause instanceof Error ? cause.message : String(cause),
      cause,
    });
  return Effect.fromResult(
    Result.gen(function* () {
      const request = yield* debugRecord(input, "eval request");
      return yield* debugString(request, "source");
    }),
  ).pipe(
    Effect.flatMap((source) =>
      Effect.try({
        try: () =>
          new AsyncFunction(
            "context",
            `"use strict";\n${source}\n//# sourceURL=soulfire-smoke-debug-eval.js`,
          ),
        catch: failure,
      }),
    ),
    Effect.flatMap((evaluate) =>
      Effect.tryPromise({ try: () => evaluate(Object.freeze({ ...context })), catch: failure }),
    ),
    Effect.flatMap((result) => runDebugResult(result, failure)),
  );
}

// oxlint-disable-next-line typescript/no-unsafe-type-assertion, effecttsgo/async-function -- AsyncFunction has no global binding or type; an async function's constructor builds the debug evaluators, whose source may use await
const AsyncFunction = async function () {}.constructor as new (
  ...parameters: string[]
) => (context: Readonly<Record<string, unknown>>) => Promise<unknown>;

function runDebugResult(
  result: unknown,
  failure: (cause: unknown) => SmokeFailure,
): Effect.Effect<unknown, SmokeFailure, SmokeServices> {
  if (!Effect.isEffect(result)) {
    return Effect.succeed(result);
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion, effecttsgo/unsafe-effect-type-assertion, effecttsgo/any-unknown-in-error-context -- debug eval returns arbitrary user code, so its error type is unknown; it may only use the smoke services
  return (result as Effect.Effect<unknown, unknown, SmokeServices>).pipe(Effect.mapError(failure));
}

function debugBlockSelector(
  input: unknown,
): Result.Result<BeatGameBlockSelector, SmokeDebugRequestError> {
  return Result.gen(function* () {
    const selector = input === undefined ? {} : yield* debugRecord(input, "block selector");
    return {
      ...(selector["blockIds"] === undefined
        ? {}
        : { blockIds: yield* debugStringArray(selector["blockIds"], "selector.blockIds") }),
      ...(selector["tags"] === undefined
        ? {}
        : { tags: yield* debugStringArray(selector["tags"], "selector.tags") }),
      ...(selector["properties"] === undefined
        ? {}
        : {
            properties: yield* debugStringRecord(selector["properties"], "selector.properties"),
          }),
      ...(yield* debugOptionalBooleans(selector, [
        "solid",
        "replaceable",
        "interactive",
        "diggable",
        "requireLineOfSight",
      ])),
    };
  });
}

function debugEntitySelector(
  input: unknown,
): Result.Result<BeatGameEntitySelector, SmokeDebugRequestError> {
  return Result.gen(function* () {
    const selector = input === undefined ? {} : yield* debugRecord(input, "entity selector");
    return {
      ...(selector["entityTypes"] === undefined
        ? {}
        : {
            entityTypes: yield* debugStringArray(selector["entityTypes"], "selector.entityTypes"),
          }),
      ...(selector["tags"] === undefined
        ? {}
        : { tags: yield* debugStringArray(selector["tags"], "selector.tags") }),
      ...(selector["categories"] === undefined
        ? {}
        : {
            categories: yield* debugEntityCategories(selector["categories"], "selector.categories"),
          }),
      ...(selector["uuid"] === undefined ? {} : { uuid: yield* debugString(selector, "uuid") }),
      ...(selector["networkId"] === undefined
        ? {}
        : { networkId: yield* debugInteger(selector, "networkId") }),
      ...(yield* debugOptionalBooleans(selector, ["alive", "requireLineOfSight"])),
    };
  });
}

function debugOptionalBooleans(
  input: Readonly<Record<string, unknown>>,
  keys: readonly string[],
): Result.Result<Readonly<Record<string, boolean>>, SmokeDebugRequestError> {
  return Result.gen(function* () {
    const entries: [string, boolean][] = [];
    for (const key of keys) {
      if (input[key] !== undefined) {
        entries.push([key, yield* debugBoolean(input, key)]);
      }
    }
    return EffectRecord.fromEntries(entries);
  });
}

function debugPosition(
  input: unknown,
  name: string,
  integer = false,
): Result.Result<BeatGamePosition, SmokeDebugRequestError> {
  return Result.gen(function* () {
    const position = yield* debugRecord(input, name);
    const coordinate = (key: "x" | "y" | "z") =>
      debugNumber(position, key).pipe(
        Result.flatMap((value) =>
          integer && !Number.isSafeInteger(value)
            ? Result.fail(smokeDebugRequestError(`${name}.${key} must be an integer`))
            : Result.succeed(value),
        ),
      );
    return {
      x: yield* coordinate("x"),
      y: yield* coordinate("y"),
      z: yield* coordinate("z"),
      dimension: yield* debugString(position, "dimension"),
    };
  });
}

function debugRecord(
  input: unknown,
  name: string,
): Result.Result<Readonly<Record<string, unknown>>, SmokeDebugRequestError> {
  return Result.gen(function* () {
    if (!isDebugRecord(input)) {
      return yield* Result.fail(smokeDebugRequestError(`${name} must be an object`));
    }
    return input;
  });
}

function debugString(
  input: Readonly<Record<string, unknown>>,
  key: string,
): Result.Result<string, SmokeDebugRequestError> {
  return Result.gen(function* () {
    const value = input[key];
    if (typeof value !== "string" || value.length === 0) {
      return yield* Result.fail(smokeDebugRequestError(`${key} must be a non-empty string`));
    }
    return value;
  });
}

function optionalDebugString(
  input: Readonly<Record<string, unknown>>,
  key: string,
): Result.Result<string | undefined, SmokeDebugRequestError> {
  return Result.gen(function* () {
    return input[key] === undefined ? undefined : yield* debugString(input, key);
  });
}

function debugNumber(
  input: Readonly<Record<string, unknown>>,
  key: string,
  minimum = -Number.MAX_VALUE,
  maximum = Number.MAX_VALUE,
): Result.Result<number, SmokeDebugRequestError> {
  return Result.gen(function* () {
    const value = input[key];
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < minimum ||
      value > maximum
    ) {
      return yield* Result.fail(
        smokeDebugRequestError(`${key} must be a finite number between ${minimum} and ${maximum}`),
      );
    }
    return value;
  });
}

function optionalDebugNumber(
  input: Readonly<Record<string, unknown>>,
  key: string,
  minimum = -Number.MAX_VALUE,
  maximum = Number.MAX_VALUE,
): Result.Result<number | undefined, SmokeDebugRequestError> {
  return Result.gen(function* () {
    return input[key] === undefined ? undefined : yield* debugNumber(input, key, minimum, maximum);
  });
}

function debugInteger(
  input: Readonly<Record<string, unknown>>,
  key: string,
  minimum = Number.MIN_SAFE_INTEGER,
  maximum = Number.MAX_SAFE_INTEGER,
): Result.Result<number, SmokeDebugRequestError> {
  return Result.gen(function* () {
    const value = input[key];
    const parsed = typeof value === "string" && value.trim().length > 0 ? Number(value) : value;
    if (
      typeof parsed !== "number" ||
      !Number.isSafeInteger(parsed) ||
      parsed < minimum ||
      parsed > maximum
    ) {
      return yield* Result.fail(
        smokeDebugRequestError(`${key} must be an integer between ${minimum} and ${maximum}`),
      );
    }
    return parsed;
  });
}

function optionalDebugInteger(
  input: Readonly<Record<string, unknown>>,
  key: string,
  minimum = Number.MIN_SAFE_INTEGER,
  maximum = Number.MAX_SAFE_INTEGER,
): Result.Result<number | undefined, SmokeDebugRequestError> {
  return Result.gen(function* () {
    return input[key] === undefined ? undefined : yield* debugInteger(input, key, minimum, maximum);
  });
}

function debugBoolean(
  input: Readonly<Record<string, unknown>>,
  key: string,
): Result.Result<boolean, SmokeDebugRequestError> {
  return Result.gen(function* () {
    const value = input[key];
    if (typeof value !== "boolean") {
      return yield* Result.fail(smokeDebugRequestError(`${key} must be a boolean`));
    }
    return value;
  });
}

function optionalDebugBoolean(
  input: Readonly<Record<string, unknown>>,
  key: string,
): Result.Result<boolean | undefined, SmokeDebugRequestError> {
  return Result.gen(function* () {
    return input[key] === undefined ? undefined : yield* debugBoolean(input, key);
  });
}

function debugStringArray(
  input: unknown,
  name: string,
): Result.Result<readonly string[], SmokeDebugRequestError> {
  return Result.gen(function* () {
    if (Array.isArray(input)) {
      const values: readonly unknown[] = input;
      if (values.every((value): value is string => typeof value === "string" && value.length > 0)) {
        return values;
      }
    }
    return yield* Result.fail(
      smokeDebugRequestError(`${name} must be an array of non-empty strings`),
    );
  });
}

function debugNumberArray(
  input: unknown,
  name: string,
): Result.Result<readonly number[], SmokeDebugRequestError> {
  return Result.gen(function* () {
    if (Array.isArray(input)) {
      const values: readonly unknown[] = input;
      if (
        values.every(
          (value): value is number => typeof value === "number" && Number.isFinite(value),
        )
      ) {
        return values;
      }
    }
    return yield* Result.fail(smokeDebugRequestError(`${name} must be an array of finite numbers`));
  });
}

// Generated enums are `as const` objects, so a number needs a check before it
// is an EntityCategory. Numbers that are not members stay valid unknown values.
function debugEntityCategories(
  input: unknown,
  name: string,
): Result.Result<EntityCategory[], SmokeDebugRequestError> {
  return Result.gen(function* () {
    const categories: EntityCategory[] = [];
    for (const value of yield* debugNumberArray(input, name)) {
      const known = EffectRecord.values(EntityCategory).find((category) => category === value);
      if (known !== undefined) {
        categories.push(known);
      } else if (isUnknownEnum(EntityCategorySchema, value)) {
        categories.push(value);
      } else {
        return yield* Result.fail(
          smokeDebugRequestError(`${name} contains an invalid entity category`),
        );
      }
    }
    return categories;
  });
}

function debugStringRecord(
  input: unknown,
  name: string,
): Result.Result<Readonly<Record<string, string>>, SmokeDebugRequestError> {
  return Result.gen(function* () {
    const entries = yield* debugRecord(input, name);
    if (!hasStringValues(entries)) {
      return yield* Result.fail(smokeDebugRequestError(`${name} values must all be strings`));
    }
    return entries;
  });
}

function hasStringValues(
  entries: Readonly<Record<string, unknown>>,
): entries is Readonly<Record<string, string>> {
  return EffectRecord.values(entries).every((value) => typeof value === "string");
}

function record(
  kind: string,
  value: Readonly<Record<string, unknown>>,
): Effect.Effect<void, Error, SmokeServices> {
  return Effect.gen(function* () {
    const { debugTimeline, eventLog, verboseOutput } = yield* SmokeSettings;
    const observedAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
    const entry = { observedAt, kind, ...value };
    if (!debugTimelineOmittedKinds.has(kind)) {
      debugTimeline.append(entry);
    }
    const line = yield* json(entry);
    if (verboseOutput) {
      process.stdout.write(`${line}\n`);
    }
    return yield* eventLog.append(`${line}\n`).pipe(labelFailure(`record ${kind}`));
  });
}

interface SmokeDebugActionContext {
  readonly action: string;
  readonly actionId?: string;
  readonly phase?: string;
  readonly sequence?: string;
  readonly attempt?: number;
  readonly startedAt?: string;
}

function currentDebugActionContext(
  debugTimeline: SmokeDebugTimeline,
): SmokeDebugActionContext | undefined {
  if (activeDebugActionContext !== undefined) {
    return activeDebugActionContext;
  }
  const latest = debugTimeline
    .query({
      kinds: ["beat-game-event"],
      limit: debugTimeline.maximumEntries,
    })
    .findLast((entry) => {
      if (!isDebugRecord(entry) || entry["kind"] !== "beat-game-event") {
        return false;
      }
      const event = entry["event"];
      return (
        isDebugRecord(event) &&
        typeof event["type"] === "string" &&
        ["action-started", "action-retried", "action-succeeded", "action-failed"].includes(
          event["type"],
        )
      );
    });
  if (!isDebugRecord(latest) || !isDebugRecord(latest["event"])) {
    return undefined;
  }
  const event = latest["event"];
  if (event["type"] !== "action-started" && event["type"] !== "action-retried") {
    return undefined;
  }
  if (typeof event["action"] !== "string") {
    return undefined;
  }
  return {
    action: event["action"],
    ...(typeof event["actionId"] === "string" ? { actionId: event["actionId"] } : {}),
    ...(typeof event["phase"] === "string" ? { phase: event["phase"] } : {}),
    ...(typeof event["sequence"] === "string" ? { sequence: event["sequence"] } : {}),
    ...(typeof event["attempt"] === "number" ? { attempt: event["attempt"] } : {}),
    ...(typeof latest["observedAt"] === "string" ? { startedAt: latest["observedAt"] } : {}),
  };
}

function updateDebugActionContext(event: BeatGameEvent): void {
  if (event.type === "action-started" || event.type === "action-retried") {
    const existing =
      activeDebugActionContext?.action === event.action ? activeDebugActionContext : undefined;
    activeDebugActionContext = {
      action: event.action,
      ...(existing?.actionId === undefined ? {} : { actionId: existing.actionId }),
      phase: event.phase,
      sequence: event.sequence.toString(),
      attempt: event.attempt,
      startedAt: existing?.startedAt ?? event.timestamp,
    };
    return;
  }
  if (
    (event.type === "action-succeeded" || event.type === "action-failed") &&
    activeDebugActionContext?.action === event.action
  ) {
    activeDebugActionContext = undefined;
  }
}

function debugExitFailure(exit: Exit.Exit<unknown, unknown>): Readonly<{
  cause: string;
  interruptors: readonly string[];
}> {
  if (Exit.isSuccess(exit)) {
    return { cause: "", interruptors: [] };
  }
  return {
    cause: Cause.pretty(exit.cause),
    interruptors: Array.from(Cause.interruptors(exit.cause), String),
  };
}

function elapsedMilliseconds(startedAt: string, completedAt: string): number {
  return Math.max(0, Date.parse(completedAt) - Date.parse(startedAt));
}

function writeJson(filename: string, value: unknown): Effect.Effect<void, Error, SmokeServices> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { artifactDirectory } = yield* SmokeSettings;
    yield* fs.writeFileString(path.join(artifactDirectory, filename), `${yield* json(value, 2)}\n`);
  }).pipe(labelFailure(`write ${filename}`));
}

function writePrivateJson(
  filename: string,
  value: unknown,
): Effect.Effect<void, Error, SmokeServices> {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { artifactDirectory } = yield* SmokeSettings;
    const target = path.join(artifactDirectory, filename);
    yield* fs.writeFileString(target, `${yield* json(value, 2)}\n`, { mode: 0o600 });
    yield* fs.chmod(target, 0o600);
  }).pipe(labelFailure(`write private ${filename}`));
}

/// Prefixes a failure message with the operation that failed.
function labelFailure(
  operation: string,
): <A, R>(effect: Effect.Effect<A, Error, R>) => Effect.Effect<A, SmokeFailure, R> {
  return Effect.mapError((cause) =>
    SmokeFailure.make({ message: `${operation}: ${cause.message}`, cause }),
  );
}

const parsePublishedPort = Effect.fn("parsePublishedPort")(function* (output: string) {
  const match = /:(\d+)$/u.exec(output.trim());
  const value = Number(match?.[1]);
  if (!Number.isSafeInteger(value) || value < 1 || value > 65_535) {
    return yield* SmokeFailure.make({
      message: `Could not parse Minecraft port from ${yield* quote(output)}`,
    });
  }
  return value;
});

const parseStronghold = Effect.fn("parseStronghold")(function* (output: string) {
  const match = /\[\s*(-?\d+)\s*,\s*(?:~|-?\d+)\s*,\s*(-?\d+)\s*\]/u.exec(output);
  if (match === null) {
    return yield* SmokeFailure.make({
      message: `Could not parse stronghold coordinates from ${yield* quote(output)}`,
    });
  }
  return { x: Number(match[1]), z: Number(match[2]) };
});

const parseWorldSpawn = Effect.fn("parseWorldSpawn")(function* (output: string) {
  const match = /Set the world spawn point to\s+(-?\d+),\s*(-?\d+),\s*(-?\d+)/iu.exec(output);
  if (match === null) {
    return yield* SmokeFailure.make({
      message: `Could not parse world spawn coordinates from ${yield* quote(output)}`,
    });
  }
  return {
    x: Number(match[1]),
    y: Number(match[2]),
    z: Number(match[3]),
  };
});

const offlinePlayerPrefix = new TextEncoder().encode("OfflinePlayer:");

/// The UUID a vanilla server in offline mode gives a player name: an MD5
/// name-based (version 3) UUID of `OfflinePlayer:<name>`.
const offlineUuid = Effect.fn("offlineUuid")(function* (username: string) {
  const name = new TextEncoder().encode(username);
  const input = new Uint8Array(offlinePlayerPrefix.byteLength + name.byteLength);
  input.set(offlinePlayerPrefix);
  input.set(name, offlinePlayerPrefix.byteLength);
  const bytes = yield* Digest.Digest.use((digest) => digest.digest(Digest.md5, input));
  // An MD5 digest always has 16 bytes, so indexes 6 and 8 exist.
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x30;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Hex.encode(bytes);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
});

function isEnd(dimension: string): boolean {
  return dimension === "minecraft:the_end" || dimension.endsWith(":the_end");
}

function minMaxValue(min: number, max: number) {
  return create(ValueSchema, {
    kind: {
      case: "structValue",
      value: create(StructSchema, {
        fields: {
          min: create(ValueSchema, {
            kind: { case: "numberValue", value: min },
          }),
          max: create(ValueSchema, {
            kind: { case: "numberValue", value: max },
          }),
        },
      }),
    },
  });
}

const quote = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

function json(value: unknown, indentation?: number): Effect.Effect<string, Schema.SchemaError> {
  const schema = Schema.fromJsonString(Schema.Unknown, {
    replacer: (_: string, nested: unknown) =>
      typeof nested === "bigint" ? nested.toString() : nested,
    space: indentation,
  });
  return Schema.encodeEffect(schema)(value);
}

const main = Effect.gen(function* () {
  const { artifactDirectory } = yield* SmokeSettings;
  return yield* program.pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        process.stdout.write(`Beat-game E2E smoke passed. Artifacts: ${artifactDirectory}\n`);
      }),
    ),
    Effect.tapCause((cause) =>
      Effect.sync(() => {
        process.stderr.write(
          `Beat-game E2E smoke failed. Artifacts: ${artifactDirectory}\n${String(cause)}\n`,
        );
      }),
    ),
  );
});

NodeRuntime.runMain(
  main.pipe(
    Effect.provide(
      SmokeSettings.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(NodeServices.layer, SecureRandom.layerWebCrypto, Digest.layerWebCrypto),
        ),
      ),
    ),
  ),
);
