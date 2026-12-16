import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { beatGame, beatGameTeam } from "@soulfiremc/beat-game";
import { JsonFileBeatGameCheckpointStore } from "@soulfiremc/beat-game/node";
import { SoulFire } from "@soulfiremc/sdk/node";
import { Deferred, Effect, Exit, Fiber, FileSystem, Runtime, Schema, Scope, Stream } from "effect";
import {
  booleanSetting,
  optionalPositiveIntegerSetting,
  requiredSetting,
  SmokeSettingError,
  textSetting,
} from "./environment.ts";

const jsonLine = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Unknown, {
    replacer: (_: string, value: unknown) => (typeof value === "bigint" ? value.toString() : value),
  }),
);

const commaSeparatedSetting = Effect.fn("commaSeparatedSetting")(function* (name: string) {
  const values = (yield* requiredSetting(name))
    .split(",")
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (values.length === 0 || new Set(values).size !== values.length) {
    return yield* SmokeSettingError.make({
      message: `${name} must contain unique comma-separated bot IDs`,
    });
  }
  return values;
});

const readConfiguration = Effect.all(
  {
    baseUrl: requiredSetting("SOULFIRE_SMOKE_BASE_URL"),
    token: requiredSetting("SOULFIRE_SMOKE_TOKEN"),
    instanceId: requiredSetting("SOULFIRE_SMOKE_INSTANCE_ID"),
    botIds: commaSeparatedSetting("SOULFIRE_SMOKE_BOT_IDS"),
    runId: textSetting("SOULFIRE_SMOKE_RUN_ID", "beat-game-live-smoke"),
    teamId: textSetting("SOULFIRE_SMOKE_TEAM_ID", "beat-game-live-smoke-team"),
    checkpointDirectory: textSetting("SOULFIRE_SMOKE_CHECKPOINT_DIR", "./beat-game-checkpoints"),
    startBots: booleanSetting("SOULFIRE_SMOKE_START_BOTS", true),
    crashAfterCheckpoints: optionalPositiveIntegerSetting("SOULFIRE_SMOKE_CRASH_AFTER_CHECKPOINTS"),
  },
  { concurrency: 1 },
);

const runWorker = (crash: Deferred.Deferred<undefined>) =>
  Effect.gen(function* () {
    const configuration = yield* readConfiguration;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(configuration.checkpointDirectory, { recursive: true });
    const soulfire = yield* SoulFire.connect({
      baseUrl: configuration.baseUrl,
      token: configuration.token,
    });
    const bots = configuration.botIds.map((botId) =>
      soulfire.instance(configuration.instanceId).bot(botId),
    );
    if (configuration.startBots) {
      yield* Effect.forEach(bots, (bot) => bot.start(), {
        concurrency: "unbounded",
        discard: true,
      });
    }
    const checkpointStore = yield* JsonFileBeatGameCheckpointStore.make(
      configuration.checkpointDirectory,
    );
    const [onlyBot, ...otherBots] = bots;
    const run =
      onlyBot !== undefined && otherBots.length === 0
        ? yield* beatGame(onlyBot, {
            runId: configuration.runId,
            checkpointStore,
            team: { teamId: configuration.teamId },
          })
        : yield* beatGameTeam(bots, {
            teamId: configuration.teamId,
            checkpointStore,
          });
    const memberRuns = "runs" in run ? run.runs : [run];
    let savedCheckpoints = 0;
    const eventConsumers = yield* Effect.forEach(
      memberRuns,
      (memberRun) =>
        Effect.forkScoped(
          memberRun.events.pipe(
            Stream.runForEach((event) =>
              Effect.gen(function* () {
                const line = yield* jsonLine({
                  kind: "beat-game-event",
                  memberRunId: memberRun.id,
                  event,
                });
                process.stdout.write(`${line}\n`);
                if (event.type !== "checkpoint-saved") {
                  return undefined;
                }
                savedCheckpoints += 1;
                if (
                  configuration.crashAfterCheckpoints !== undefined &&
                  savedCheckpoints >= configuration.crashAfterCheckpoints
                ) {
                  const notice = yield* jsonLine({
                    kind: "intentional-hard-crash",
                    savedCheckpoints,
                  });
                  process.stderr.write(`${notice}\n`);
                  yield* Deferred.succeed(crash, undefined);
                  return yield* Effect.never;
                }
                return undefined;
              }),
            ),
          ),
        ),
      { concurrency: 1 },
    );
    const result = yield* run.awaitCompletion;
    yield* Effect.forEach(eventConsumers, Fiber.join, {
      concurrency: "unbounded",
      discard: true,
    });
    const completed = yield* jsonLine({
      kind: "beat-game-completed",
      result,
    });
    process.stdout.write(`${completed}\n`);
  }).pipe(Effect.scoped);

// Own the worker separately so a simulated crash leaves its checkpoint
// and remote session untouched. Every other exit closes the worker scope.
const program = Effect.gen(function* () {
  const crash = yield* Deferred.make<undefined>();
  const scope = yield* Scope.make();
  return yield* runWorker(crash).pipe(
    Effect.forkIn(scope),
    Effect.flatMap((worker) =>
      Fiber.join(worker).pipe(
        Effect.as("complete" as const),
        Effect.raceFirst(Deferred.await(crash).pipe(Effect.as("crash" as const))),
      ),
    ),
    Effect.onExit((exit) =>
      Exit.isSuccess(exit) && exit.value === "crash" ? Effect.void : Scope.close(scope, exit),
    ),
  );
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)), {
  teardown: (exit, onExit) => {
    if (Exit.isSuccess(exit) && exit.value === "crash") {
      onExit(75);
    } else {
      Runtime.defaultTeardown(exit, onExit);
    }
  },
});
