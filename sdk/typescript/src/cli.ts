#!/usr/bin/env node

import { Cause, Config, ConfigProvider, Effect, Option, Schema } from "effect";

// oxlint-disable-next-line effecttsgo/node-builtin-import -- published SDK must not depend on unstable Effect platform modules; the CLI reads the descriptor with node:fs
import { readFile } from "node:fs/promises";
import process from "node:process";
import { pathToFileURL } from "node:url";

import { formatSdkFailure } from "./cli-failure.js";
import { SDK_VERSION } from "./connection.js";
import { SoulFire } from "./index.js";
import {
  generatePluginSdk,
  pluginMetadata,
  type GeneratePluginSdkOptions,
  type PluginSdkLanguage,
  type PluginSdkMetadata,
} from "./plugin-generator.js";

interface GenerateArguments {
  readonly descriptor?: string;
  readonly server?: string;
  readonly plugin?: string;
  readonly token?: string;
  readonly language: PluginSdkLanguage;
  readonly output?: string;
  readonly packageName?: string;
  readonly pluginVersion?: string;
  readonly apiMajorVersion?: number;
  readonly requiredSoulFireVersion?: string;
}

/// Only argument validation messages are safe to display.
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class SoulFireCliError extends Schema.TaggedError<
  SoulFireCliError,
  { readonly brand: unique symbol }
>()("SoulFireCliError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
}) {}

function cliError(cause: unknown): SoulFireCliError {
  return SoulFireCliError.make({
    message: "SDK operation failed",
    cause,
  });
}

function write(text: string): Effect.Effect<void> {
  return Effect.sync(() => {
    process.stdout.write(text);
  });
}

const main = Effect.fn("main")(function* (arguments_: readonly string[]) {
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (!Number.isFinite(nodeMajor) || nodeMajor < 22) {
    return yield* SoulFireCliError.make({ message: "soulfire-sdk requires Node.js 22 or newer" });
  }
  const [command, ...rest] = arguments_;
  if (command === undefined || command === "--help" || command === "-h") {
    return yield* write(help());
  }
  if (command === "--version" || command === "-v") {
    return yield* write(`${SDK_VERSION}\n`);
  }
  if (command !== "generate") {
    return yield* SoulFireCliError.make({ message: "Unknown command. Run soulfire-sdk --help" });
  }

  const options = yield* parseGenerateArguments(rest);
  if (options === undefined) return yield* write(help());
  let source: {
    readonly descriptorSet: Uint8Array;
    readonly metadata: PluginSdkMetadata | undefined;
  };
  if (options.server === undefined) {
    const descriptorPath = yield* requireValue(options.descriptor, "--descriptor");
    source = { descriptorSet: yield* readDescriptor(descriptorPath), metadata: undefined };
  } else {
    const pluginId = yield* requireValue(options.plugin, "--plugin");
    source = yield* downloadDescriptor(options.server, pluginId, options.token);
  }
  const generateOptions: GeneratePluginSdkOptions = {
    descriptorSet: source.descriptorSet,
    ...(source.metadata === undefined ? {} : { metadata: source.metadata }),
    ...(options.plugin === undefined ? {} : { pluginId: options.plugin }),
    ...(options.pluginVersion === undefined ? {} : { pluginVersion: options.pluginVersion }),
    ...(options.apiMajorVersion === undefined ? {} : { apiMajorVersion: options.apiMajorVersion }),
    ...(options.requiredSoulFireVersion === undefined
      ? {}
      : { requiredSoulFireVersion: options.requiredSoulFireVersion }),
    language: options.language,
    ...(options.output === undefined ? {} : { outputDirectory: options.output }),
    ...(options.packageName === undefined ? {} : { packageName: options.packageName }),
  };
  const outputDirectory = yield* Effect.tryPromise({
    try: () => generatePluginSdk(generateOptions),
    catch: cliError,
  });
  return yield* write(`Generated ${options.language} plugin SDK at ${outputDirectory}\n`);
});

function readDescriptor(path: string): Effect.Effect<Uint8Array, SoulFireCliError> {
  return Effect.tryPromise({ try: () => readFile(path), catch: cliError }).pipe(
    Effect.map((contents) => new Uint8Array(contents)),
  );
}

function downloadDescriptor(
  server: string,
  pluginId: string,
  token: string | undefined,
): Effect.Effect<
  {
    readonly descriptorSet: Uint8Array;
    readonly metadata: PluginSdkMetadata;
  },
  SoulFireCliError
> {
  return Effect.gen(function* () {
    const client = yield* SoulFire.connect({
      baseUrl: server,
      ...(token === undefined ? {} : { token }),
      requiredCapabilities: ["plugin.rpc.v1", "plugin.discovery.v1"],
      requiredPlugins: [{ pluginId }],
    });
    const descriptor = yield* Effect.fromResult(client.plugins.requireDescriptor(pluginId));
    return {
      descriptorSet: yield* client.plugins.descriptorSet(pluginId),
      metadata: pluginMetadata(descriptor),
    };
  }).pipe(Effect.scoped, Effect.mapError(cliError));
}

const parseGenerateArguments = Effect.fn("parseGenerateArguments")(function* (
  arguments_: readonly string[],
) {
  const values = new Map<string, string>();
  for (let index = 0; index < arguments_.length; index += 1) {
    const key = arguments_[index];
    if (key === "--help" || key === "-h") {
      return undefined;
    }
    if (key === undefined || !key.startsWith("--")) {
      return yield* SoulFireCliError.make({ message: "Unexpected argument" });
    }
    const value = arguments_[index + 1];
    if (value === undefined || value.startsWith("--")) {
      return yield* SoulFireCliError.make({ message: "Missing option value" });
    }
    if (values.has(key)) {
      return yield* SoulFireCliError.make({ message: "Duplicate option" });
    }
    values.set(key, value);
    index += 1;
  }
  const known = new Set([
    "--descriptor",
    "--server",
    "--plugin",
    "--token",
    "--language",
    "--output",
    "--package",
    "--plugin-version",
    "--api-major-version",
    "--required-soulfire-version",
  ]);
  for (const key of values.keys()) {
    if (!known.has(key)) {
      return yield* SoulFireCliError.make({
        message: "Unknown option. Run soulfire-sdk generate --help",
      });
    }
  }
  const descriptor = values.get("--descriptor");
  const server = values.get("--server");
  if ((descriptor === undefined) === (server === undefined)) {
    return yield* SoulFireCliError.make({
      message: "Pass exactly one of --descriptor or --server",
    });
  }
  const language = values.get("--language");
  if (language !== "typescript" && language !== "python") {
    return yield* SoulFireCliError.make({ message: "--language must be typescript or python" });
  }
  const apiMajorVersion = yield* optionalPositiveInteger(
    values.get("--api-major-version"),
    "--api-major-version",
  );
  const plugin = values.get("--plugin");
  const token =
    values.get("--token") ??
    (yield* Config.option(Config.String("SOULFIRE_TOKEN"))
      .parse(ConfigProvider.fromEnv({ preserveEmptyStrings: true }))
      .pipe(Effect.mapBoth({ onSuccess: Option.getOrUndefined, onFailure: cliError })));
  const output = values.get("--output");
  const packageName = values.get("--package");
  const pluginVersion = values.get("--plugin-version");
  const requiredSoulFireVersion = values.get("--required-soulfire-version");
  const parsed: GenerateArguments = {
    language,
    ...(descriptor === undefined ? {} : { descriptor }),
    ...(server === undefined ? {} : { server }),
    ...(plugin === undefined ? {} : { plugin }),
    ...(token === undefined ? {} : { token }),
    ...(output === undefined ? {} : { output }),
    ...(packageName === undefined ? {} : { packageName }),
    ...(pluginVersion === undefined ? {} : { pluginVersion }),
    ...(apiMajorVersion === undefined ? {} : { apiMajorVersion }),
    ...(requiredSoulFireVersion === undefined ? {} : { requiredSoulFireVersion }),
  };
  return parsed;
});

function optionalPositiveInteger(
  value: string | undefined,
  option: string,
): Effect.Effect<number | undefined, SoulFireCliError> {
  if (value === undefined) {
    return Effect.undefined;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return Effect.fail(SoulFireCliError.make({ message: `${option} must be a positive integer` }));
  }
  return Effect.succeed(parsed);
}

function requireValue(
  value: string | undefined,
  option: string,
): Effect.Effect<string, SoulFireCliError> {
  if (value === undefined || value.length === 0) {
    return Effect.fail(SoulFireCliError.make({ message: `${option} is required` }));
  }
  return Effect.succeed(value);
}

function help(): string {
  return `SoulFire plugin SDK generator

Usage:
  soulfire-sdk generate --server <url> --plugin <id> --language <typescript|python>
  soulfire-sdk generate --descriptor <file.binpb> --language <typescript|python>

Options:
  --server <url>                       Download the descriptor from SoulFire
  --descriptor <path>                 Read a FileDescriptorSet from disk
  --plugin <id>                       Plugin ID, required with --server
  --token <token>                     SoulFire token, or use SOULFIRE_TOKEN
  --language <typescript|python>       Companion SDK language
  --output <directory>                Output directory
  --package <name>                    npm or Python distribution name
  --plugin-version <version>          Override descriptor-only package version
  --api-major-version <number>        Override inferred API major version
  --required-soulfire-version <range> Override inferred SoulFire version range
`;
}

function isMain(moduleUrl: string): boolean {
  const entry = process.argv[1];
  return entry !== undefined && pathToFileURL(entry).href === moduleUrl;
}

if (isMain(import.meta.url)) {
  // oxlint-disable-next-line eslint/no-restricted-properties -- the soulfire-sdk bin entry point runs the root CLI Effect; the published SDK has no @effect/platform-node dependency for NodeRuntime.runMain
  await Effect.runPromise(
    main(process.argv.slice(2)).pipe(
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          const error = Cause.squash(cause);
          const message = Cause.hasInterruptsOnly(cause)
            ? "cancelled"
            : Cause.hasDies(cause)
              ? "unexpected failure"
              : Schema.is(SoulFireCliError)(error) && error.cause === undefined
                ? error.message
                : formatSdkFailure(Schema.is(SoulFireCliError)(error) ? error.cause : error);
          process.stderr.write(`soulfire-sdk: ${message}\n`);
          process.exitCode = 1;
        }),
      ),
    ),
  );
}
