import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { SecureRandom } from "effect/crypto";
import process from "node:process";
import {
  Console,
  DateTime,
  Effect,
  FileSystem,
  Number as EffectNumber,
  Option,
  Path,
  Schema,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { readEnvironment } from "./environment.ts";

const encodePrettyJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class QualificationCommandFailed extends Schema.TaggedError<
  QualificationCommandFailed,
  { readonly brand: unique symbol }
>()("QualificationCommandFailed", { message: Schema.String }) {}

const runCount = positiveIntegerEnvironment("SOULFIRE_QUALIFICATION_RUNS", 5);
const seed = environment("SOULFIRE_QUALIFICATION_SEED", "SoulFire beat-game qualification v1");
const controlled = booleanEnvironment("SOULFIRE_QUALIFICATION_CONTROLLED", false);
const continueAfterFailure = booleanEnvironment(
  "SOULFIRE_QUALIFICATION_CONTINUE_ON_FAILURE",
  false,
);
const skipBuild = booleanEnvironment("SOULFIRE_QUALIFICATION_SKIP_BUILD", false);
const qualificationId = environment(
  "SOULFIRE_QUALIFICATION_ID",
  `${DateTime.formatIso(DateTime.nowUnsafe()).replaceAll(/[:.]/gu, "-")}-${SecureRandom.uuidV4Unsafe()}`,
);

const QualificationMetrics = Schema.Struct({
  runId: Schema.String,
  mode: Schema.Literals(["controlled", "survival"]),
  seed: Schema.String,
  completed: Schema.Boolean,
  durationMs: Schema.Finite,
  deaths: Schema.Finite,
  pathAttempts: Schema.Finite,
  pathCompletions: Schema.Finite,
  pathFailures: Schema.Finite,
  pathInterruptions: Schema.Finite,
  actionRetries: Schema.Finite,
  safetyInterruptions: Schema.Finite,
  skillRetries: Schema.Finite,
  portalWorkspaces: Schema.Finite,
  observedPhases: Schema.Array(Schema.String),
});
type QualificationMetrics = typeof QualificationMetrics.Type;
const decodeQualificationMetrics = Schema.decodeEffect(Schema.fromJsonString(QualificationMetrics));

interface QualificationRunResult {
  readonly index: number;
  readonly runId: string;
  readonly artifactDirectory: string;
  readonly exitCode: number;
  readonly metrics?: QualificationMetrics;
  readonly error?: string;
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repositoryRoot = path.resolve(import.meta.dirname, "../../..");
  const packageDirectory = path.resolve(import.meta.dirname, "..");
  const artifactRoot = path.resolve(
    environment(
      "SOULFIRE_QUALIFICATION_ARTIFACT_DIR",
      path.join(repositoryRoot, "temp", "beat-game-qualification", qualificationId),
    ),
  );
  yield* fs.makeDirectory(artifactRoot, { recursive: true });
  if (!skipBuild) {
    yield* runCommand("bun", ["run", "--filter", "@soulfiremc/sdk", "build"], {
      cwd: repositoryRoot,
    });
    yield* runCommand("bun", ["run", "build"], { cwd: packageDirectory });
    yield* runCommand("bun", ["run", "typecheck:smoke"], {
      cwd: packageDirectory,
    });
    yield* runCommand("./gradlew", [":dedicated-launcher:uberJar"], {
      cwd: repositoryRoot,
    });
  }

  const results: QualificationRunResult[] = [];
  for (let index = 1; index <= runCount; index += 1) {
    const runId = `${qualificationId}-${index}`;
    const artifactDirectory = path.join(artifactRoot, `run-${index}`);
    yield* fs.makeDirectory(artifactDirectory, { recursive: true });
    yield* Console.log(`Starting beat-game qualification ${index}/${runCount} (${runId})`);
    const exitCode = yield* runCommand(
      process.execPath,
      ["--experimental-strip-types", "smoke/e2e.ts"],
      {
        cwd: packageDirectory,
        allowFailure: true,
        env: {
          SOULFIRE_E2E_ARTIFACT_DIR: artifactDirectory,
          SOULFIRE_E2E_CONTROLLED: String(controlled),
          SOULFIRE_E2E_KEEP_CONTAINER: "false",
          SOULFIRE_E2E_RUN_ID: runId,
          SOULFIRE_E2E_SEED: seed,
        },
      },
    );
    const result = yield* readRunResult(index, runId, artifactDirectory, exitCode);
    results.push(result);
    yield* writeReport(artifactRoot, results);
    if (exitCode !== 0 && !continueAfterFailure) {
      break;
    }
  }

  const report = yield* writeReport(artifactRoot, results);
  const encodedReport = yield* encodePrettyJson(report);
  yield* Console.log(encodedReport);
  if (!report.qualified) {
    yield* Effect.sync(() => {
      process.exitCode = 1;
    });
  }
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));

const readRunResult = Effect.fn("readRunResult")(function* (
  index: number,
  runId: string,
  artifactDirectory: string,
  exitCode: number,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(artifactDirectory, "qualification.json")).pipe(
    Effect.flatMap(decodeQualificationMetrics),
    Effect.map((metrics): QualificationRunResult => ({
      index,
      runId,
      artifactDirectory,
      exitCode,
      metrics,
    })),
    Effect.catch((cause) =>
      Effect.succeed<QualificationRunResult>({
        index,
        runId,
        artifactDirectory,
        exitCode,
        error: cause.message,
      }),
    ),
  );
});

const writeReport = Effect.fn("writeReport")(function* (
  artifactRoot: string,
  runResults: readonly QualificationRunResult[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const completed = runResults.flatMap(({ metrics }) =>
    metrics?.completed === true ? [metrics] : [],
  );
  const durations = completed.map(({ durationMs }) => durationMs).toSorted(EffectNumber.Order);
  const generatedAt = yield* DateTime.now;
  const qualificationReport = {
    qualificationId,
    generatedAt: DateTime.formatIso(generatedAt),
    mode: controlled ? "controlled" : "survival",
    seed,
    requiredConsecutiveRuns: runCount,
    attemptedRuns: runResults.length,
    successfulRuns: completed.length,
    qualified:
      runResults.length === runCount &&
      completed.length === runCount &&
      runResults.every(({ exitCode }) => exitCode === 0),
    completionRate: Option.getOrElse(
      EffectNumber.divide(completed.length, runResults.length),
      () => 0,
    ),
    medianCompletionTimeMs: percentile(durations, 0.5),
    p95CompletionTimeMs: percentile(durations, 0.95),
    totals: {
      deaths: sum(completed, "deaths"),
      pathAttempts: sum(completed, "pathAttempts"),
      pathFailures: sum(completed, "pathFailures"),
      pathInterruptions: sum(completed, "pathInterruptions"),
      actionRetries: sum(completed, "actionRetries"),
      safetyInterruptions: sum(completed, "safetyInterruptions"),
      skillRetries: sum(completed, "skillRetries"),
      portalWorkspaces: sum(completed, "portalWorkspaces"),
    },
    results: runResults,
  } as const;
  yield* fs.writeFileString(
    path.join(artifactRoot, "qualification-report.json"),
    `${yield* encodePrettyJson(qualificationReport)}\n`,
  );
  return qualificationReport;
});

function percentile(values: readonly number[], fraction: number): number | null {
  if (values.length === 0) {
    return null;
  }
  const rank = Math.max(0, Math.ceil(values.length * fraction) - 1);
  return values[rank] ?? null;
}

function sum(values: readonly QualificationMetrics[], key: keyof QualificationMetrics): number {
  return values.reduce((total, value) => {
    const item = value[key];
    return total + (typeof item === "number" ? item : 0);
  }, 0);
}

const runCommand = Effect.fn("runCommand")(function* (
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly allowFailure?: boolean;
    readonly env?: Readonly<Record<string, string>>;
  },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const status = yield* Effect.scoped(
    spawner
      .spawn(
        ChildProcess.make(command, args, {
          cwd: options.cwd,
          ...(options.env === undefined ? {} : { env: options.env, extendEnv: true }),
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
        }),
      )
      .pipe(Effect.flatMap((handle) => handle.exitStatus)),
  );
  const exitCode = status._tag === "Exited" ? status.code : 1;
  if (exitCode === 0 || options.allowFailure === true) {
    return exitCode;
  }
  return yield* QualificationCommandFailed.make({
    message: `${command} ${args.join(" ")} exited with ${exitCode}${status._tag === "Signaled" ? ` after ${status.signal}` : ""}`,
  });
});

function environment(name: string, fallback: string): string {
  const value = readEnvironment(name)?.trim();
  return value === undefined || value.length === 0 ? fallback : value;
}

function booleanEnvironment(name: string, fallback: boolean): boolean {
  const value = readEnvironment(name)?.trim().toLowerCase();
  if (value === undefined || value.length === 0) {
    return fallback;
  }
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  throw new Error(`${name} must be true or false`);
}

function positiveIntegerEnvironment(name: string, fallback: number): number {
  const source = readEnvironment(name)?.trim();
  if (source === undefined || source.length === 0) {
    return fallback;
  }
  const value = Number(source);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}
