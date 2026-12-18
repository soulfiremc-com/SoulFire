// The end-to-end harness: a real Minecraft server (Docker) with a void world, SoulFire started from
// a local jar, and one bot on that server. Tests build their scene with server commands (RCON),
// drive the bot through the SDK and check the result.
import assert from "node:assert/strict";
import { create, type DescEnum } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { type Code, ConnectError } from "@connectrpc/connect";
import type { SoulFireBot, SoulFireClient, SoulFireOperationError } from "@soulfiremc/sdk";
import { SoulFire } from "@soulfiremc/sdk/node";
import {
  type Cause,
  Config,
  Console,
  Duration,
  Effect,
  Fiber,
  FiberSet,
  FileSystem,
  ManagedRuntime,
  Option,
  Path,
  Queue,
  Record as EffectRecord,
  Result,
  Schedule,
  Schema,
  Semaphore,
  Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const encodeJsonValue = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
/** Formats `input` as JSON for logs and check messages. `undefined` stays `undefined`. */
export const encodeJson = (input: unknown): Effect.Effect<string | undefined, CheckFailed> =>
  input === undefined
    ? Effect.undefined
    : encodeJsonValue(input).pipe(
        Effect.mapError((error) =>
          CheckFailed.make({ message: `Could not encode JSON: ${error.message}` }),
        ),
      );

// Synchronous scenario factories share Web Crypto and the serial RCON permit.
const harnessRuntime = ManagedRuntime.make(SecureRandom.layerWebCrypto);
export function randomUuid(): string {
  return harnessRuntime.runSync(SecureRandom.SecureRandom.use((random) => random.uuidV4()));
}

export const E2E_DIR = import.meta.dirname;
const repoDir = Path.Path.useSync((path) => path.dirname(E2E_DIR));

// ---- errors ----------------------------------------------------------------------------------

/** A command (docker, RCON) that couldn't run, or whose output says it failed. */
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
export class CommandFailed extends Schema.TaggedError<
  CommandFailed,
  { readonly brand: unique symbol }
>()("CommandFailed", {
  command: Schema.String,
  message: Schema.String,
}) {}

/** Something a test or the setup expected didn't happen. */
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
export class CheckFailed extends Schema.TaggedError<
  CheckFailed,
  { readonly brand: unique symbol }
>()("CheckFailed", {
  message: Schema.String,
}) {}

/** Cleanup also runs when a bot has disconnected or a task has already finished. */
export function cleanupAfterTest<R>(operation: Effect.Effect<unknown, TestError, R>) {
  return operation.pipe(
    Effect.asVoid,
    Effect.catch((error) => Effect.logDebug("Optional test cleanup failed", error)),
  );
}

/** A broken reset invalidates later tests. Finalizers cannot return a typed failure. */
export function requireWorldReset<A, E, R>(operation: Effect.Effect<A, E, R>) {
  return operation.pipe(
    Effect.catch((cause) =>
      Effect.sync(() => assert.fail(new Error("Could not restore the test world", { cause }))),
    ),
  );
}

export type TestError = CommandFailed | CheckFailed | SoulFireOperationError;

/** The platform services tests may use: commands (`rcon`) and the file system. */
export type E2EServices = ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem;

/** Fails with `message` unless `condition` holds. */
export const check = (condition: boolean, message: string): Effect.Effect<void, CheckFailed> =>
  condition ? Effect.void : Effect.fail(CheckFailed.make({ message }));

/** Succeeds with `item`, or fails with `message` when it is missing. */
export const present = <T>(
  item: T | null | undefined,
  message: string,
): Effect.Effect<T, CheckFailed> =>
  item === undefined || item === null
    ? Effect.fail(CheckFailed.make({ message }))
    : Effect.succeed(item);

// Generated enums are `as const` objects, so they have no reverse mapping from a value to its name.
export const enumName = (schema: DescEnum, enumValue: number): string | undefined =>
  schema.value[enumValue]?.localName;

/** Returns `item`, or fails the test when something the test depends on is missing. */
export const required = <T>(item: T | null | undefined, what: string): T => {
  assert.ok(item !== undefined && item !== null, `Expected ${what} to be present`);
  return item;
};

/** Fails with a `CheckFailed` that carries `message`. */
export const failCheck = (message: string): Effect.Effect<never, CheckFailed> =>
  Effect.fail(CheckFailed.make({ message }));

/** Runs a Connect unary call. Interrupting the effect aborts the call. */
export const call = <A>(
  evaluate: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, CheckFailed> =>
  Effect.tryPromise({
    try: evaluate,
    catch: (cause) => CheckFailed.make({ message: String(cause) }),
  });

/**
 * Runs a Connect call that the server may reject. Succeeds with the call's result, or with the
 * `ConnectError` it fails with. Any other failure fails the effect.
 */
export const callResult = <A>(
  evaluate: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<Result.Result<A, ConnectError>, CheckFailed> =>
  Effect.tryPromise({
    try: evaluate,
    catch: (cause) =>
      cause instanceof ConnectError ? cause : CheckFailed.make({ message: String(cause) }),
  }).pipe(
    Effect.map(Result.succeed),
    Effect.catchIf(
      (error) => error instanceof ConnectError,
      (error) => Effect.succeed(Result.fail(error)),
    ),
  );

/**
 * Runs a Connect call that the server may reject. Succeeds with the `ConnectError` it fails
 * with, or `undefined` when it succeeds. Any other failure fails the effect.
 */
export const connectError = (
  evaluate: (signal: AbortSignal) => Promise<unknown>,
): Effect.Effect<ConnectError | undefined, CheckFailed> =>
  callResult(evaluate).pipe(
    Effect.map(Result.match({ onSuccess: () => undefined, onFailure: (error) => error })),
  );

/**
 * Fails unless the server rejects `action` with a `ConnectError` that has `code`.
 * `acceptedMessage` describes the failure when the server accepts it.
 */
export const expectRejected = (
  code: Code,
  action: (signal: AbortSignal) => Promise<unknown>,
  acceptedMessage: string,
): Effect.Effect<void, CheckFailed> =>
  connectError(action).pipe(
    Effect.flatMap((error) =>
      error?.code === code
        ? Effect.void
        : failCheck(error === undefined ? acceptedMessage : String(error)),
    ),
  );

/** Retries `effect` until it succeeds or `timeout` has passed; then fails with its last error. */
export const eventually = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  timeout: Duration.Input,
  interval: Duration.Input = "250 millis",
) => Effect.retry(effect, Schedule.spaced(interval).pipe(Schedule.upTo({ duration: timeout })));

/** Runs a command to completion. Fails when it can't start, exits non-zero, or outlives `timeout`. */
const run = (
  command: string,
  args: readonly string[],
  options: { timeout?: Duration.Duration } = {},
): Effect.Effect<
  { stdout: string; stderr: string },
  CommandFailed,
  ChildProcessSpawner.ChildProcessSpawner
> => {
  const commandLine = `${command} ${args.join(" ")}`;
  const completed = Effect.scoped(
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
        return yield* CommandFailed.make({
          command: commandLine,
          message: `Command failed: ${commandLine}\n${stderr}`,
        });
      }
      return { stdout, stderr };
    }),
  ).pipe(
    Effect.catchTag("PlatformError", (error) =>
      Effect.fail(CommandFailed.make({ command: commandLine, message: error.message })),
    ),
  );
  // Closing the scope on timeout kills the child process.
  const { timeout } = options;
  return timeout === undefined
    ? completed
    : completed.pipe(
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () =>
            Effect.fail(
              CommandFailed.make({
                command: commandLine,
                message: `Command timed out after ${Duration.format(timeout)}: ${commandLine}`,
              }),
            ),
        }),
      );
};

// ---- Minecraft server ------------------------------------------------------------------------

/** Kept between runs (unless --fresh), so a run doesn't wait for the server to start. */
const CONTAINER = "soulfire-e2e";
/** The image the beat-game smoke uses. */
const IMAGE = "itzg/minecraft-server:2026.3.2-java25";
/** SoulFire's native version, so the bot needs no protocol translation. */
export const MINECRAFT_VERSION = "26.4";

/** Not 25565, so a server someone runs for play keeps its port. */
export const minecraftPort = Config.Port("SOULFIRE_E2E_MINECRAFT_PORT").pipe(
  Config.withDefault(25_566),
  Effect.mapError((error) => CheckFailed.make({ message: error.message })),
);
/** A flat world of one air layer: nothing exists that a test didn't build. */
const VOID_WORLD = '{"layers":[{"block":"minecraft:air","height":1}],"biome":"minecraft:the_void"}';
/** First start downloads the server jar and generates the world. */
const MINECRAFT_START_TIMEOUT = "5 minutes";

/** Command output that means the command failed (RCON itself still succeeds). */
const RCON_ERROR =
  /Unknown or incomplete command|Incorrect argument|Expected |Invalid |That position is not loaded|No player was found|Unknown |Could not /u;

// Vanilla's RCON handlers share one command-output buffer.
const rconCommands = harnessRuntime.runSync(Semaphore.make(1));

/**
 * Runs a server command and returns its output. Fails when the output says the command failed,
 * unless `check` is false (for commands whose failure is the answer, like `execute if`).
 */
export const rcon = (
  command: string,
  { check: checkReply = true } = {},
): Effect.Effect<string, CommandFailed, ChildProcessSpawner.ChildProcessSpawner> =>
  rconCommands.withPermit(
    run("docker", ["exec", CONTAINER, "rcon-cli", command], { timeout: Duration.seconds(10) }).pipe(
      // Cancellation must not release the buffer while the child process is still running.
      Effect.uninterruptible,
      Effect.map(({ stdout }) => stdout.trim()),
      Effect.filterOrFail(
        (out) => !checkReply || !RCON_ERROR.test(out),
        (out) => CommandFailed.make({ command: `/${command}`, message: out }),
      ),
    ),
  );

const containerRunning = run("docker", [
  "inspect",
  "--format",
  "{{.State.Running}}",
  CONTAINER,
]).pipe(
  Effect.map(({ stdout }) => stdout.trim() === "true"),
  Effect.orElseSucceed(() => false),
);

/** The host address the running container publishes the server on, e.g. `127.0.0.1:25566`. */
const publishedAddress = run("docker", ["port", CONTAINER, "25565/tcp"]).pipe(
  Effect.map(({ stdout }) => stdout.trim()),
  Effect.orElseSucceed(() => undefined),
);

export const stopMinecraft = run("docker", ["rm", "--force", CONTAINER]).pipe(cleanupAfterTest);

export const saveMinecraftLog = (file: string) =>
  run("docker", ["logs", CONTAINER]).pipe(
    Effect.flatMap(({ stdout, stderr }) =>
      FileSystem.FileSystem.use((fs) => fs.writeFileString(file, stdout + stderr, { flag: "a" })),
    ),
    Effect.catch((error) => Effect.logDebug("Cannot save Minecraft log", error)),
  );

/** Starts the server, or reuses the one left running by an earlier run (on the same port). */
export const startMinecraft = Effect.fn("startMinecraft")(function* ({
  fresh,
}: {
  fresh: boolean;
}) {
  const port = yield* minecraftPort;
  if (fresh || ((yield* containerRunning) && (yield* publishedAddress) !== `127.0.0.1:${port}`)) {
    yield* stopMinecraft;
  }
  if (yield* containerRunning) {
    yield* Console.log(`[minecraft] reusing container ${CONTAINER}`);
  } else {
    yield* Console.log(
      `[minecraft] starting ${IMAGE} (Minecraft ${MINECRAFT_VERSION}, void world)...`,
    );
    yield* run("docker", [
      "run",
      "--detach",
      "--rm",
      "--name",
      CONTAINER,
      "--publish",
      `127.0.0.1:${port}:25565`,
      ...env({
        EULA: "TRUE",
        TYPE: "VANILLA",
        VERSION: MINECRAFT_VERSION,
        MEMORY: "2G",
        ONLINE_MODE: "FALSE",
        ENFORCE_SECURE_PROFILE: "FALSE",
        ENABLE_RCON: "TRUE",
        RCON_PASSWORD: "soulfire-e2e",
        LEVEL_TYPE: "minecraft:flat",
        GENERATOR_SETTINGS: VOID_WORLD,
        GENERATE_STRUCTURES: "FALSE",
        DIFFICULTY: "peaceful",
        MODE: "survival",
        SPAWN_PROTECTION: "0",
        VIEW_DISTANCE: "6",
        SIMULATION_DISTANCE: "6",
        // Vanilla syncs every chunk write to disk. On a busy disk, a `forceload add` that
        // generates a chunk then blocks the server thread for many seconds behind those writes.
        SYNC_CHUNK_WRITES: "FALSE",
      }),
      IMAGE,
    ]);
  }
  const ready = eventually(rcon("list"), MINECRAFT_START_TIMEOUT, "1 second").pipe(
    Effect.mapError((e) =>
      CommandFailed.make({
        command: e.command,
        message: `the server didn't start: ${e.message} (see \`docker logs ${CONTAINER}\`)`,
      }),
    ),
  );
  const [took] = yield* Effect.timed(ready);
  yield* Console.log(`[minecraft] ready in ${seconds(took)}`);
  yield* prepareWorld;
  return { host: "127.0.0.1", port };
});

/** A world where nothing changes on its own, and a pad to spawn on (the void kills). */
const prepareWorld = Effect.forEach(
  [
    ...[
      "advance_time false",
      "advance_weather false",
      "spawn_mobs false",
      "random_tick_speed 0",
      "respawn_radius 0",
      "show_advancement_messages false",
    ].map((rule) => `gamerule ${rule}`),
    "time set noon",
    "weather clear",
    "forceload add -16 -16 15 15",
    "fill -2 63 -2 2 63 2 minecraft:stone",
    "setworldspawn 0 64 0",
  ],
  (command) => rcon(command),
  { discard: true, concurrency: 1 },
);

function env(vars: Record<string, string>) {
  return EffectRecord.toEntries(vars).flatMap(([k, v]) => ["--env", `${k}=${v}`]);
}

// ---- SoulFire --------------------------------------------------------------------------------

/** The jar `./gradlew :dedicated-launcher:uberJar` builds, unless SOULFIRE_E2E_JAR names another. */
export const soulfireJar = Effect.fn("soulfireJar")(function* () {
  const path = yield* Path.Path;
  const configuredJar = yield* Config.option(Config.String("SOULFIRE_E2E_JAR"));
  if (Option.isSome(configuredJar)) return path.resolve(configuredJar.value);
  const fs = yield* FileSystem.FileSystem;
  const root = yield* repoDir;
  const properties = yield* fs.readFileString(path.join(root, "gradle.properties"));
  const version = /^maven_version=(.+)$/mu.exec(properties)?.[1];
  return path.join(root, "dedicated-launcher", "build", "libs", `SoulFireDedicated-${version}.jar`);
});

/** Java 25: SOULFIRE_E2E_JAVA, else the `java` on PATH. */
const javaPath = Effect.fn("javaPath")(function* () {
  const configuredJava = yield* Config.option(Config.String("SOULFIRE_E2E_JAVA"));
  if (Option.isSome(configuredJava)) return configuredJava.value;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const searchPath = yield* Config.String("PATH").pipe(Config.withDefault(""));
  for (const dir of searchPath.split(path.sep === "\\" ? ";" : ":")) {
    const candidate = path.join(dir, "java");
    const executable = yield* fs.stat(candidate).pipe(
      Effect.map((info) => info.type === "File" && (info.mode & 0o111) !== 0),
      Effect.orElseSucceed(() => false),
    );
    if (executable) return candidate;
  }
  return yield* CheckFailed.make({ message: "no java on PATH; set SOULFIRE_E2E_JAVA" });
});

const INSTANCE_NAME = "e2e";
export const BOT_NAME = "E2EBot";

/** Settings for the bot: nothing acts on its own. */
const BOT_SETTINGS: Record<string, Record<string, ReturnType<typeof value>>> = {
  "client-settings": { "render-distance": value(6) },
  "auto-eat": { enabled: value(false) },
  "auto-armor": { enabled: value(false) },
  "auto-totem": { enabled: value(false) },
  "auto-jump": { enabled: value(false) },
  "anti-afk": { enabled: value(false) },
  "auto-respawn": { enabled: value(false) },
  "auto-reconnect": { enabled: value(false) },
};

/**
 * Starts SoulFire from the jar, points a fresh instance at the Minecraft server, and brings the bot
 * in. SoulFire's console goes to `logFile`. Closing the scope stops the bot and SoulFire, whether
 * the setup finished or not.
 */
export const startSoulFire = Effect.fn("startSoulFire")(function* (
  jarPath: string,
  minecraft: { host: string; port: number },
  logFile: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* repoDir;
  yield* Console.log(`[soulfire] starting ${path.relative(root, jarPath)}...`);
  const directory = path.join(E2E_DIR, ".soulfire");
  yield* fs.makeDirectory(directory, { recursive: true });
  const java = yield* javaPath();
  // SoulFire reports log lines through a synchronous callback. The queue keeps their order, and
  // the writer appends them to the log until the scope closes, after SoulFire has stopped.
  const submitLine = yield* FiberSet.makeRuntime();
  const logLines = yield* Queue.unbounded<string, Cause.Done>();
  const logWriter = yield* Stream.fromQueue(logLines).pipe(
    Stream.runForEachArray((lines) =>
      fs
        .writeFileString(logFile, lines.join(""), { flag: "a" })
        .pipe(
          Effect.catch((error) =>
            Console.error(`[soulfire] could not write the log: ${error.message}`),
          ),
        ),
    ),
    Effect.forkScoped,
  );
  yield* Effect.addFinalizer(() =>
    Queue.end(logLines).pipe(Effect.andThen(Fiber.await(logWriter))),
  );
  const [took, soulfire] = yield* Effect.timed(
    SoulFire.install({
      directory,
      jarPath,
      javaPath: java,
      javaArgs: ["-Xms1G", "-Xmx4G"],
      startupTimeoutMs: 180_000,
      onLog: (line) => {
        submitLine(Queue.offer(logLines, `${line}\n`));
      },
    }),
  );
  yield* Console.log(`[soulfire] ready in ${seconds(took)}`);

  // SoulFire keeps its instances in its database: start from a clean one each run.
  const old = (yield* soulfire.instances()).filter((i) => i.friendlyName === INSTANCE_NAME);
  yield* Effect.forEach(old, (i) => soulfire.instance(i.id).delete(), {
    discard: true,
    concurrency: 1,
  });
  const instance = yield* Effect.acquireRelease(
    soulfire.getOrCreateInstance(INSTANCE_NAME, { server: `${minecraft.host}:${minecraft.port}` }),
    (i) => i.delete().pipe(cleanupAfterTest),
  );
  for (const [namespace, entries] of EffectRecord.toEntries(BOT_SETTINGS)) {
    for (const [key, v] of EffectRecord.toEntries(entries)) {
      yield* instance.setConfigEntry({ namespace, key, value: v });
    }
  }
  const [joined, bot] = yield* Effect.timed(
    instance.getOrCreateBot(BOT_NAME, {
      readyTimeoutMs: 120_000,
    }),
  );
  yield* Console.log(`[soulfire] ${BOT_NAME} online in ${seconds(joined)}`);
  // The server keeps the bot's state between runs. An earlier run can leave it dead or falling.
  if ((yield* eventually(bot.world.player(), "30 seconds")).dead) yield* bot.respawn();
  yield* placeBot(bot, { x: 0.5, y: 64, z: 0.5 });
  return { bot, client: soulfire };
});

// ---- what tests use --------------------------------------------------------------------------

export interface Pos {
  x: number;
  y: number;
  z: number;
}

export interface TestContext {
  bot: SoulFireBot;
  client: SoulFireClient;
}

/** A test: `run` builds its scene with `rcon`, drives the bot, and fails when a check fails. */
export interface E2ETest {
  name: string;
  run: (t: TestContext) => Effect.Effect<void, TestError, E2EServices>;
}

/**
 * Moves the bot to `at` (feet position) with an empty inventory and no effects, and waits until
 * SoulFire sees it there with the chunks around it loaded.
 */
export const placeBot = Effect.fn("placeBot")(function* (bot: SoulFireBot, at: Pos, yaw = 0) {
  yield* rcon(`clear ${BOT_NAME}`, { check: false }); // "No items were found" when already empty
  yield* rcon(`effect clear ${BOT_NAME}`, { check: false });
  yield* rcon(`tp ${BOT_NAME} ${at.x} ${at.y} ${at.z} ${yaw} 0`);
  yield* eventually(
    Effect.flatMap(bot.world.player(), ({ position: p }) =>
      Effect.gen(function* () {
        yield* check(
          !!p &&
            Math.abs(p.x - at.x) < 0.01 &&
            Math.abs(p.y - at.y) < 0.01 &&
            Math.abs(p.z - at.z) < 0.01,
          `bot not at ${yield* encodeJson(at)} after teleport (at ${yield* encodeJson(p)})`,
        );
      }),
    ),
    "10 seconds",
    "100 millis",
  );
  yield* bot.waitForChunks({ radiusChunks: 2, timeoutMs: 10_000 }, { timeoutMs: 15_000 });
});

/** The bot's position as the server has it (not as SoulFire believes it is). */
export const serverPosition: Effect.Effect<
  Pos,
  CommandFailed | CheckFailed,
  ChildProcessSpawner.ChildProcessSpawner
> = Effect.flatMap(rcon(`data get entity ${BOT_NAME} Pos`), (out) => {
  const m = /\[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]/u.exec(out);
  return m
    ? Effect.succeed({ x: Number(m[1]), y: Number(m[2]), z: Number(m[3]) })
    : Effect.fail(CheckFailed.make({ message: `unexpected Pos output: ${out}` }));
});

/** The block a position is in. */
export const blockOf = (p: Pos): Pos => ({
  x: Math.floor(p.x),
  y: Math.floor(p.y),
  z: Math.floor(p.z),
});

// ---- helpers ---------------------------------------------------------------------------------

export const seconds = (d: Duration.Duration) => `${(Duration.toMillis(d) / 1000).toFixed(1)}s`;

function value(v: string | number | boolean) {
  const kind =
    typeof v === "string"
      ? { case: "stringValue" as const, value: v }
      : typeof v === "number"
        ? { case: "numberValue" as const, value: v }
        : { case: "boolValue" as const, value: v };
  return create(ValueSchema, { kind });
}
