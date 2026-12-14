import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  cleanBuildOutputDir,
  writeAssets,
  writeRootConfig,
  writeWorkerConfig,
} from "@cloudflare/build-output-utils";
import { resolveAndParseConfig } from "@cloudflare/config";
import { Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import config from "./cloudflare.config";

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class ReferenceBuildError extends Schema.TaggedError<
  ReferenceBuildError,
  { readonly brand: unique symbol }
>()("ReferenceBuildError", {
  message: Schema.String,
  cause: Schema.optionalKey(Schema.Unknown),
}) {}

const decodePackageVersion = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ version: Schema.String })),
);

const run = Effect.fn("run")(function* (command: string, args: readonly string[], cwd: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const status = yield* Effect.scoped(
    spawner
      .spawn(
        ChildProcess.make(command, args, {
          cwd,
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
        }),
      )
      .pipe(Effect.flatMap((handle) => handle.exitStatus)),
  );
  if (status._tag !== "Exited" || status.code !== 0) {
    return yield* ReferenceBuildError.make({
      message: `Command failed: ${[command, ...args].join(" ")} (${
        status._tag === "Exited" ? `exit code ${status.code}` : `signal ${status.signal}`
      })`,
    });
  }
  return undefined;
});

const cloudflare = <A>(step: string, evaluate: () => Promise<A>) =>
  Effect.tryPromise({
    try: evaluate,
    catch: (cause) =>
      ReferenceBuildError.make({
        message: `${step} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      }),
  });

const program = Effect.gen(function* () {
  const language = process.argv[2];
  if (language !== "typescript" && language !== "python") {
    return yield* ReferenceBuildError.make({ message: "Usage: bun build.ts <typescript|python>" });
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = import.meta.dirname;
  const { version } = yield* fs.readFileString(path.join(root, "../typescript/package.json")).pipe(
    Effect.flatMap(decodePackageVersion),
    Effect.mapError((cause) =>
      ReferenceBuildError.make({ message: "sdk/typescript/package.json has no version", cause }),
    ),
  );
  const assets = path.join(root, "dist", language);
  yield* fs.remove(assets, { recursive: true, force: true });
  yield* fs.makeDirectory(assets, { recursive: true });

  if (language === "typescript") {
    yield* run("bun", ["install", "--frozen-lockfile"], path.join(root, "../.."));
    yield* run(
      "bun",
      [
        "x",
        "--no-install",
        "typedoc",
        "--options",
        "typedoc.json",
        "--name",
        `SoulFire TypeScript SDK ${version}`,
      ],
      root,
    );
  } else {
    const python = path.join(root, ".venv", "bin", "python");
    if (!(yield* fs.exists(python))) {
      yield* run("python3.14", ["-m", "venv", ".venv"], root);
    }
    yield* run(python, ["-m", "pip", "install", "-r", "requirements.txt"], root);
    yield* run(
      python,
      [
        "-m",
        "sphinx",
        "-b",
        "dirhtml",
        "-j",
        "4",
        "-d",
        path.join(root, "dist", "doctrees", "python"),
        "python-docs",
        assets,
      ],
      root,
    );
  }

  const context = {
    isPreview: false,
    mode: language === "python" ? "python" : "production",
  };
  if (language === "typescript") {
    yield* fs.writeFileString(path.join(assets, "_redirects"), "/ /index.html 200\n");
  }
  const result = yield* cloudflare("Resolving the Cloudflare configuration", () =>
    resolveAndParseConfig(config, context),
  );
  if (!result.success) {
    return yield* ReferenceBuildError.make({
      message: `Invalid Cloudflare configuration: ${result.error.message}`,
      cause: result.error,
    });
  }
  const { worker, containers: _containers, ...settings } = result.data;
  if (!worker) {
    return yield* ReferenceBuildError.make({
      message: "Missing static reference Worker configuration",
    });
  }
  yield* cloudflare("Cleaning the build output", () => cleanBuildOutputDir(root));
  yield* cloudflare("Writing the root configuration", () =>
    writeRootConfig({ root, settings, buildContext: context }),
  );
  yield* cloudflare("Writing the Worker configuration", () =>
    writeWorkerConfig({ root, config: worker }),
  );
  yield* cloudflare("Writing the assets", () => writeAssets({ root, sourceDirectory: assets }));
  return undefined;
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
