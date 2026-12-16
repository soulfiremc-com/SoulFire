import { Effect, Schema } from "effect";
import { fromBinary } from "@bufbuild/protobuf";
import { safeObjectProperty } from "@bufbuild/protobuf/reflect";
import {
  FileDescriptorSetSchema,
  type FileDescriptorProto,
  type FileDescriptorSet,
} from "@bufbuild/protobuf/wkt";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- published SDK must not depend on unstable Effect platform modules; the generator runs Buf through child_process
import { execFile } from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- published SDK must not depend on unstable Effect platform modules; the descriptor hash uses node:crypto
import { createHash } from "node:crypto";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  rmdir,
  writeFile,
  // oxlint-disable-next-line effecttsgo/node-builtin-import -- published SDK must not depend on unstable Effect platform modules; generator output is written with node:fs
} from "node:fs/promises";
import { createRequire } from "node:module";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- published SDK must not depend on unstable Effect platform modules; output paths use node:path
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";

import { SDK_VERSION } from "./connection.js";
import type { PluginApiDescriptor } from "./generated/soulfire/plugin_api_pb.js";

// oxlint-disable-next-line typescript/strict-void-return -- promisify uses execFile's custom promisified form; the ChildProcess return value is not used
const executeFile = promisify(execFile);
const require = createRequire(import.meta.url);

/// A generation step failed. `message` repeats the original error's message so
/// the CLI output stays the same, and `cause` keeps the original error.
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class PluginSdkGenerationError extends Schema.TaggedError<
  PluginSdkGenerationError,
  { readonly brand: unique symbol }
>()("PluginSdkGenerationError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown),
}) {}

function generationError(cause: unknown): PluginSdkGenerationError {
  return PluginSdkGenerationError.make({
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
}

const encodeCompactJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const encodeIndentedJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

function encodeJson(value: unknown): Effect.Effect<string, PluginSdkGenerationError> {
  return encodeCompactJson(value).pipe(Effect.mapError(generationError));
}

function encodePrettyJson(value: unknown): Effect.Effect<string, PluginSdkGenerationError> {
  return encodeIndentedJson(value).pipe(Effect.mapError(generationError));
}

function failGeneration(message: string): Effect.Effect<never, PluginSdkGenerationError> {
  return Effect.fail(generationError(new Error(message)));
}

function attempt<A>(run: () => A): Effect.Effect<A, PluginSdkGenerationError> {
  return Effect.try({ try: run, catch: generationError });
}

function attemptPromise<A>(run: () => Promise<A>): Effect.Effect<A, PluginSdkGenerationError> {
  return Effect.tryPromise({ try: run, catch: generationError });
}

function writeText(path: string, contents: string): Effect.Effect<void, PluginSdkGenerationError> {
  return attemptPromise(() => writeFile(path, contents, "utf8"));
}
const PYTHON_KEYWORDS = new Set([
  "False",
  "None",
  "True",
  "and",
  "as",
  "assert",
  "async",
  "await",
  "break",
  "class",
  "continue",
  "def",
  "del",
  "elif",
  "else",
  "except",
  "finally",
  "for",
  "from",
  "global",
  "if",
  "import",
  "in",
  "is",
  "lambda",
  "nonlocal",
  "not",
  "or",
  "pass",
  "raise",
  "return",
  "try",
  "while",
  "with",
  "yield",
]);

export type PluginSdkLanguage = "typescript" | "python";

export interface PluginSdkMetadata {
  readonly pluginId: string;
  readonly pluginVersion: string;
  readonly description: string;
  readonly author: string;
  readonly license: string;
  readonly requiredSoulFireVersion: string;
  readonly apiMajorVersion: number;
  readonly descriptorSha256: string;
  readonly serviceNames: readonly string[];
  readonly eventTypeUrls: readonly string[];
  readonly taskTypeUrls: readonly string[];
  readonly taskTypes: readonly PluginTaskMetadata[];
  readonly documentationUrl?: string;
  readonly sourceUrl?: string;
  readonly typescriptPackage?: string;
  readonly pythonPackage?: string;
}

export interface PluginTaskMetadata {
  readonly inputTypeUrl: string;
  readonly resultTypeUrl: string;
  readonly progressTypeUrl?: string;
  readonly permissions: readonly string[];
}

export interface GeneratePluginSdkOptions {
  readonly descriptorSet: Uint8Array;
  readonly metadata?: PluginSdkMetadata;
  readonly pluginId?: string;
  readonly pluginVersion?: string;
  readonly apiMajorVersion?: number;
  readonly requiredSoulFireVersion?: string;
  readonly language: PluginSdkLanguage;
  readonly outputDirectory?: string;
  readonly packageName?: string;
}

interface MethodModel {
  readonly name: string;
  readonly localName: string;
  readonly pythonName: string;
  readonly inputType: PythonType;
  readonly outputType: PythonType;
  readonly serverStreaming: boolean;
}

interface ServiceModel {
  readonly name: string;
  readonly fullName: string;
  readonly localName: string;
  readonly pythonName: string;
  readonly fileName: string;
  readonly methods: readonly MethodModel[];
}

interface EventModel {
  readonly typeUrl: string;
  readonly localName: string;
  readonly pythonName: string;
  readonly messageType: PythonType;
}

interface TaskModel {
  readonly inputTypeUrl: string;
  readonly resultTypeUrl: string;
  readonly progressTypeUrl?: string;
  readonly localName: string;
  readonly pythonName: string;
  readonly inputType: PythonType;
  readonly resultType: PythonType;
  readonly progressType?: PythonType;
}

interface PythonType {
  readonly fileName: string;
  readonly moduleName: string;
  readonly importName: string;
  readonly expression: string;
  readonly typescriptSchemaName: string;
}

interface GenerationModel {
  readonly descriptorSet: FileDescriptorSet;
  readonly metadata: PluginSdkMetadata;
  readonly services: readonly ServiceModel[];
  readonly events: readonly EventModel[];
  readonly tasks: readonly TaskModel[];
  readonly sourceFiles: readonly string[];
  readonly typescriptPackageName: string;
  readonly pythonPackageName: string;
  readonly pythonModuleName: string;
}

export function pluginMetadata(descriptor: PluginApiDescriptor): PluginSdkMetadata {
  return {
    pluginId: descriptor.pluginId,
    pluginVersion: descriptor.pluginVersion,
    description: descriptor.description,
    author: descriptor.author,
    license: descriptor.license,
    requiredSoulFireVersion: descriptor.requiredSoulfireVersion,
    apiMajorVersion: descriptor.apiMajorVersion,
    descriptorSha256: descriptor.descriptorSha256.toLowerCase(),
    serviceNames: descriptor.services.map((service) => service.fullName),
    eventTypeUrls: [...descriptor.eventTypeUrls],
    taskTypeUrls: [...descriptor.taskTypeUrls],
    taskTypes: descriptor.taskTypes.map((task) => ({
      inputTypeUrl: task.inputTypeUrl,
      resultTypeUrl: task.resultTypeUrl,
      ...(task.progressTypeUrl === undefined ? {} : { progressTypeUrl: task.progressTypeUrl }),
      permissions: [...task.permissions],
    })),
    ...(descriptor.documentationUrl === undefined
      ? {}
      : { documentationUrl: descriptor.documentationUrl }),
    ...(descriptor.sourceUrl === undefined ? {} : { sourceUrl: descriptor.sourceUrl }),
    ...(descriptor.sdkPackages?.typescriptPackage === undefined
      ? {}
      : { typescriptPackage: descriptor.sdkPackages.typescriptPackage }),
    ...(descriptor.sdkPackages?.pythonPackage === undefined
      ? {}
      : { pythonPackage: descriptor.sdkPackages.pythonPackage }),
  };
}

export function generatePluginSdk(options: GeneratePluginSdkOptions): Promise<string> {
  // oxlint-disable-next-line eslint/no-restricted-properties -- generatePluginSdk is the published Promise API of @soulfiremc/sdk/plugin-generator
  return Effect.runPromise(generatePluginSdkEffect(options));
}

const generatePluginSdkEffect = Effect.fn("generatePluginSdk")(function* (
  options: GeneratePluginSdkOptions,
) {
  const model = yield* generationModel(options);
  const defaultDirectory = `${model.pythonPackageName}-${options.language}`;
  const outputDirectory = resolve(options.outputDirectory ?? defaultDirectory);
  const parent = dirname(outputDirectory);
  yield* attemptPromise(() => mkdir(parent, { recursive: true }));
  const outputState = yield* inspectOutput(outputDirectory);
  const staging = yield* attemptPromise(() => mkdtemp(join(parent, ".soulfire-sdk-")));

  return yield* Effect.gen(function* () {
    yield* attemptPromise(() =>
      writeFile(join(staging, "plugin-api.binpb"), options.descriptorSet),
    );
    yield* writeText(
      join(staging, "soulfire-plugin.json"),
      `${yield* encodePrettyJson(model.metadata)}\n`,
    );

    if (options.language === "typescript") {
      yield* generateTypeScript(staging, model);
    } else {
      yield* generatePython(staging, model);
    }

    if (outputState === "empty") {
      yield* attemptPromise(() => rmdir(outputDirectory));
    }
    yield* attemptPromise(() => rename(staging, outputDirectory));
    return outputDirectory;
  }).pipe(
    Effect.onError(() =>
      attemptPromise(() => rm(staging, { recursive: true, force: true })).pipe(
        Effect.asVoid,
        Effect.catch(() => Effect.logDebug("Could not remove the plugin staging directory")),
      ),
    ),
  );
});

const generationModel = Effect.fn("generationModel")(function* (options: GeneratePluginSdkOptions) {
  const { descriptorSha256, descriptorSet, inferred } = yield* attempt(() => {
    const sha256 = createHash("sha256").update(options.descriptorSet).digest("hex");
    const decoded = fromBinary(FileDescriptorSetSchema, options.descriptorSet);
    return {
      descriptorSha256: sha256,
      descriptorSet: decoded,
      inferred: inferMetadata(decoded, sha256),
    };
  });
  const supplied = options.metadata;
  const pluginId = options.pluginId ?? supplied?.pluginId ?? inferred.pluginId;
  if (pluginId.trim().length === 0) {
    return yield* failGeneration("Unable to infer a plugin ID from the descriptor. Pass --plugin.");
  }
  if (supplied !== undefined && supplied.descriptorSha256.toLowerCase() !== descriptorSha256) {
    return yield* failGeneration(
      `Descriptor hash mismatch: expected ${supplied.descriptorSha256}, received ${descriptorSha256}`,
    );
  }
  const serviceNames = supplied?.serviceNames.length
    ? supplied.serviceNames
    : inferred.serviceNames;
  const metadata: PluginSdkMetadata = {
    ...(supplied ?? inferred),
    pluginId,
    pluginVersion: options.pluginVersion ?? supplied?.pluginVersion ?? inferred.pluginVersion,
    apiMajorVersion:
      options.apiMajorVersion ?? supplied?.apiMajorVersion ?? inferred.apiMajorVersion,
    requiredSoulFireVersion:
      options.requiredSoulFireVersion ??
      supplied?.requiredSoulFireVersion ??
      inferred.requiredSoulFireVersion,
    descriptorSha256,
    serviceNames,
    taskTypes: supplied?.taskTypes ?? inferred.taskTypes,
  };
  const messageTypes = indexPythonTypes(descriptorSet);
  const services = yield* serviceModels(descriptorSet, serviceNames, messageTypes);
  const events = yield* eventModels(messageTypes, metadata.eventTypeUrls);
  const tasks = yield* taskModels(messageTypes, metadata.taskTypes);
  if (
    services.length === 0 &&
    events.length === 0 &&
    tasks.length === 0 &&
    metadata.taskTypeUrls.length === 0
  ) {
    return yield* failGeneration(
      "The descriptor set does not contain a plugin RPC service, event, or task",
    );
  }
  const sourceFiles = yield* sourceClosure(descriptorSet.file, [
    ...services.map((service) => service.fileName),
    ...events.map((event) => event.messageType.fileName),
    ...tasks.flatMap((task) => [
      task.inputType.fileName,
      task.resultType.fileName,
      ...(task.progressType === undefined ? [] : [task.progressType.fileName]),
    ]),
  ]);
  const safeId = packageSegment(pluginId);
  const typescriptPackageName =
    options.packageName ?? metadata.typescriptPackage ?? `soulfire-plugin-${safeId}`;
  const pythonPackageName =
    options.packageName ?? metadata.pythonPackage ?? `soulfire-plugin-${safeId}`;

  const model: GenerationModel = {
    descriptorSet,
    metadata,
    services,
    events,
    tasks,
    sourceFiles,
    typescriptPackageName,
    pythonPackageName,
    pythonModuleName: `soulfire.plugin.${pythonIdentifier(safeId)}`,
  };
  return model;
});

function inferMetadata(
  descriptorSet: FileDescriptorSet,
  descriptorSha256: string,
): PluginSdkMetadata {
  const services = descriptorSet.file.flatMap((file) =>
    file.service.map((service) => ({
      file,
      fullName: qualify(file.package, service.name),
    })),
  );
  const first = services[0];
  const packageParts = first?.file.package.split(".") ?? [];
  const pluginIndex = packageParts.indexOf("plugin");
  const pluginId =
    pluginIndex !== -1
      ? (packageParts[pluginIndex + 1] ?? "")
      : (packageParts.at(-2) ?? packageParts.at(-1) ?? "");
  const versionPart = packageParts.findLast((part) => /^v\d+$/u.test(part));

  return {
    pluginId,
    pluginVersion: "0.1.0",
    description: `Generated SoulFire SDK for ${pluginId || "plugin"}`,
    author: "",
    license: "LicenseRef-Proprietary",
    requiredSoulFireVersion: "*",
    apiMajorVersion: versionPart === undefined ? 1 : Number(versionPart.slice(1)),
    descriptorSha256,
    serviceNames: services.map(({ fullName }) => fullName),
    eventTypeUrls: [],
    taskTypeUrls: [],
    taskTypes: [],
  };
}

function serviceModels(
  descriptorSet: FileDescriptorSet,
  allowedServices: readonly string[],
  messageTypes: ReadonlyMap<string, PythonType>,
): Effect.Effect<readonly ServiceModel[], PluginSdkGenerationError> {
  const allowed = new Set(allowedServices);
  const services = descriptorSet.file.flatMap((file) =>
    file.service
      .map((service) => ({ file, service, fullName: qualify(file.package, service.name) }))
      .filter(({ fullName }) => allowed.has(fullName)),
  );
  return Effect.forEach(
    services,
    ({ file, service, fullName }) =>
      Effect.map(
        Effect.forEach(
          service.method,
          (method) =>
            Effect.gen(function* () {
              const inputType = yield* requirePythonType(messageTypes, method.inputType);
              const outputType = yield* requirePythonType(messageTypes, method.outputType);
              return {
                name: method.name,
                localName: safeObjectProperty(lowerCamel(method.name)),
                pythonName: pythonMemberName(snakeCase(method.name)),
                inputType,
                outputType,
                serverStreaming: method.serverStreaming,
              };
            }),
          { concurrency: 1 },
        ),
        (methods): ServiceModel => ({
          name: service.name,
          fullName,
          localName: safeObjectProperty(lowerCamel(service.name)),
          pythonName: pythonMemberName(snakeCase(service.name)),
          fileName: file.name,
          methods,
        }),
      ),
    { concurrency: 1 },
  );
}

function indexPythonTypes(descriptorSet: FileDescriptorSet): ReadonlyMap<string, PythonType> {
  const result = new Map<string, PythonType>();
  for (const file of descriptorSet.file) {
    const moduleName = protoPythonModule(file.name);
    const visit = (
      messages: FileDescriptorProto["messageType"],
      parentNames: readonly string[],
    ): void => {
      for (const message of messages) {
        const names = [...parentNames, message.name];
        result.set(`.${qualify(file.package, names.join("."))}`, {
          fileName: file.name,
          moduleName,
          importName: names[0] ?? message.name,
          expression: names.join("."),
          typescriptSchemaName: `${names.join("_")}Schema`,
        });
        visit(message.nestedType, names);
      }
    };
    visit(file.messageType, []);
  }
  return result;
}

function eventModels(
  messageTypes: ReadonlyMap<string, PythonType>,
  typeUrls: readonly string[],
): Effect.Effect<readonly EventModel[], PluginSdkGenerationError> {
  return Effect.forEach(
    [...new Set(typeUrls)],
    (typeUrl) => {
      const typeName = typeUrl.includes("/")
        ? typeUrl.slice(typeUrl.lastIndexOf("/") + 1)
        : typeUrl;
      const simpleName = typeName.slice(typeName.lastIndexOf(".") + 1);
      return Effect.map(
        requirePythonType(messageTypes, `.${typeName}`),
        (messageType): EventModel => ({
          typeUrl,
          localName: `${lowerCamel(simpleName)}Events`,
          pythonName: `${snakeCase(simpleName)}_events`,
          messageType,
        }),
      );
    },
    { concurrency: 1 },
  );
}

function taskModels(
  messageTypes: ReadonlyMap<string, PythonType>,
  tasks: readonly PluginTaskMetadata[],
): Effect.Effect<readonly TaskModel[], PluginSdkGenerationError> {
  return Effect.forEach(
    tasks,
    (task) =>
      Effect.gen(function* () {
        const inputType = yield* requirePythonType(
          messageTypes,
          `.${typeNameFromUrl(task.inputTypeUrl)}`,
        );
        const resultType = yield* requirePythonType(
          messageTypes,
          `.${typeNameFromUrl(task.resultTypeUrl)}`,
        );
        const inputName = typeNameFromUrl(task.inputTypeUrl).split(".").at(-1) ?? "PluginTask";
        const methodName = inputName.replace(/Task$/u, "") || inputName;
        const progressType =
          task.progressTypeUrl === undefined
            ? undefined
            : yield* requirePythonType(messageTypes, `.${typeNameFromUrl(task.progressTypeUrl)}`);
        const model: TaskModel = {
          inputTypeUrl: task.inputTypeUrl,
          resultTypeUrl: task.resultTypeUrl,
          ...(task.progressTypeUrl === undefined ? {} : { progressTypeUrl: task.progressTypeUrl }),
          localName: safeObjectProperty(lowerCamel(methodName)),
          pythonName: pythonMemberName(snakeCase(methodName)),
          inputType,
          resultType,
          ...(progressType === undefined ? {} : { progressType }),
        };
        return model;
      }),
    { concurrency: 1 },
  );
}

function typeNameFromUrl(typeUrl: string): string {
  return typeUrl.includes("/") ? typeUrl.slice(typeUrl.lastIndexOf("/") + 1) : typeUrl;
}

function requirePythonType(
  types: ReadonlyMap<string, PythonType>,
  fullName: string,
): Effect.Effect<PythonType, PluginSdkGenerationError> {
  const type = types.get(fullName);
  return type === undefined
    ? failGeneration(`RPC message type is missing from descriptor set: ${fullName}`)
    : Effect.succeed(type);
}

function sourceClosure(
  files: readonly FileDescriptorProto[],
  roots: readonly string[],
): Effect.Effect<readonly string[], PluginSdkGenerationError> {
  const indexed = new Map(files.map((file) => [file.name, file]));
  const included = new Set<string>();
  const pending = [...roots];
  while (pending.length > 0) {
    const name = pending.pop();
    if (name === undefined || included.has(name) || isSharedSchema(name)) {
      continue;
    }
    const file = indexed.get(name);
    if (file === undefined) {
      return failGeneration(`Descriptor dependency is missing: ${name}`);
    }
    included.add(name);
    pending.push(...file.dependency);
  }
  return Effect.succeed([...included].toSorted());
}

const generateTypeScript = Effect.fn("generateTypeScript")(function* (
  outputDirectory: string,
  model: GenerationModel,
) {
  const packageJson = {
    name: model.typescriptPackageName,
    version: model.metadata.pluginVersion,
    packageManager: "bun@1.4.0",
    description: model.metadata.description,
    license: model.metadata.license,
    type: "module",
    sideEffects: false,
    files: ["dist", "README.md", "plugin-api.binpb", "soulfire-plugin.json"],
    exports: {
      ".": {
        types: "./dist/index.d.ts",
        import: "./dist/index.js",
      },
      "./generated/*": {
        types: "./dist/generated/*.d.ts",
        import: "./dist/generated/*.js",
      },
    },
    scripts: {
      build: "tsc -p tsconfig.json",
      check: "tsc -p tsconfig.json --noEmit",
    },
    peerDependencies: {
      "@soulfiremc/sdk": `^${SDK_VERSION}`,
      effect: "^4.0.0",
    },
    dependencies: {
      "@bufbuild/protobuf": "2.17.0",
      "@connectrpc/connect": "2.1.2",
    },
    devDependencies: {
      "@soulfiremc/sdk": `^${SDK_VERSION}`,
      effect: "4.0.0",
      typescript: "^7.0.0",
    },
  };
  const tsconfig = {
    compilerOptions: {
      declaration: true,
      declarationMap: true,
      exactOptionalPropertyTypes: true,
      forceConsistentCasingInFileNames: true,
      lib: ["DOM", "ES2023", "ESNext.Disposable"],
      module: "NodeNext",
      moduleResolution: "NodeNext",
      noEmit: false,
      noUncheckedIndexedAccess: true,
      outDir: "dist",
      rootDir: "src",
      sourceMap: true,
      strict: true,
      target: "ES2023",
      verbatimModuleSyntax: true,
    },
    include: ["src/**/*.ts"],
  };
  yield* attemptPromise(() => mkdir(join(outputDirectory, "src"), { recursive: true }));
  yield* writeText(
    join(outputDirectory, "package.json"),
    `${yield* encodePrettyJson(packageJson)}\n`,
  );
  yield* writeText(
    join(outputDirectory, "tsconfig.json"),
    `${yield* encodePrettyJson(tsconfig)}\n`,
  );
  yield* writeText(join(outputDirectory, "bunfig.toml"), '[install]\nlinker = "hoisted"\n');
  const indexSource = yield* typeScriptEffectSource(model);
  yield* writeText(join(outputDirectory, "src", "index.ts"), indexSource);
  yield* writeText(join(outputDirectory, "README.md"), typeScriptReadme(model));
  yield* runBufGenerate(outputDirectory, model.sourceFiles, {
    version: "v2",
    plugins: [
      {
        remote: "buf.build/bufbuild/es:v2.17.0",
        out: "src/generated",
        opt: ["target=ts", "import_extension=js"],
      },
    ],
  });
  yield* rewriteTypeScriptSharedImports(outputDirectory);
});

const generatePython = Effect.fn("generatePython")(function* (
  outputDirectory: string,
  model: GenerationModel,
) {
  const moduleDirectory = join(outputDirectory, "src", ...model.pythonModuleName.split("."));
  yield* attemptPromise(() => mkdir(moduleDirectory, { recursive: true }));
  const pyproject = `[build-system]
requires = ["hatchling>=1.27"]
build-backend = "hatchling.build"

[project]
name = ${yield* encodeJson(model.pythonPackageName)}
version = ${yield* encodeJson(model.metadata.pluginVersion)}
description = ${yield* encodeJson(model.metadata.description)}
readme = "README.md"
requires-python = ">=3.14"
license = ${yield* encodeJson(model.metadata.license)}
dependencies = [
  "soulfire>=${SDK_VERSION},<${yield* nextMinorVersion(SDK_VERSION)}",
  "connectrpc>=0.13,<0.14",
  "googleapis-common-protos>=1.70,<2",
  "protobuf>=6.31.1,<8",
]

[tool.hatch.build.targets.wheel]
packages = ["src/soulfire"]

[tool.pyright]
include = ["src/soulfire"]
exclude = ["src/**/*_connect.py", "src/**/*_pb2.py", "src/**/*_pb2.pyi"]
ignore = ["src/**/*_connect.py", "src/**/*_pb2.py", "src/**/*_pb2.pyi"]
pythonVersion = "3.14"
typeCheckingMode = "strict"

[tool.ruff]
extend-exclude = ["src/**/*_connect.py", "src/**/*_pb2.py", "src/**/*_pb2.pyi"]
line-length = 100
target-version = "py314"

[tool.ruff.lint]
select = ["E", "F", "I", "UP", "B", "SIM", "RUF"]
`;
  yield* writeText(join(outputDirectory, "pyproject.toml"), pyproject);
  const sdkSource = yield* pythonSdkSource(model);
  const initSource = yield* pythonInitSource(model);
  yield* writeText(join(moduleDirectory, "sdk.py"), sdkSource);
  yield* writeText(join(moduleDirectory, "__init__.py"), initSource);
  yield* writeText(join(moduleDirectory, "py.typed"), "");
  for (const fileName of ["plugin-api.binpb", "soulfire-plugin.json"]) {
    const contents = yield* attemptPromise(() => readFile(join(outputDirectory, fileName)));
    yield* attemptPromise(() => writeFile(join(moduleDirectory, fileName), contents));
  }
  yield* writeText(join(outputDirectory, "README.md"), pythonReadme(model));
  yield* runBufGenerate(outputDirectory, model.sourceFiles, {
    version: "v2",
    plugins: [
      {
        remote: "buf.build/protocolbuffers/python:v31.1",
        out: "src",
      },
      {
        remote: "buf.build/protocolbuffers/pyi:v31.1",
        out: "src",
      },
      {
        remote: "buf.build/connectrpc/py:v0.13.0",
        out: "src",
        opt: ["protobuf=google"],
      },
    ],
  });
});

const runBufGenerate = Effect.fn("runBufGenerate")(function* (
  outputDirectory: string,
  sourceFiles: readonly string[],
  template: unknown,
) {
  const descriptorPath = join(outputDirectory, "plugin-api.binpb");
  const executable = yield* resolveBufExecutable();
  const bufArguments = [
    "generate",
    descriptorPath,
    "--template",
    yield* encodeJson(template),
    ...sourceFiles.flatMap((file) => ["--path", file]),
  ];
  yield* Effect.tryPromise({
    try: () =>
      executeFile(executable, bufArguments, {
        cwd: outputDirectory,
        maxBuffer: 16 * 1024 * 1024,
      }),
    catch: (error) =>
      PluginSdkGenerationError.make({
        message: `Buf code generation failed: ${error instanceof Error ? error.message : String(error)}`,
        cause: error,
      }),
  });
});

function resolveBufExecutable(): Effect.Effect<string, PluginSdkGenerationError> {
  const platformPackages: Readonly<Record<string, string>> = {
    "darwin-arm64": "@bufbuild/buf-darwin-arm64",
    "darwin-x64": "@bufbuild/buf-darwin-x64",
    "linux-arm64": "@bufbuild/buf-linux-aarch64",
    "linux-arm": "@bufbuild/buf-linux-armv7",
    "linux-x64": "@bufbuild/buf-linux-x64",
    "win32-arm64": "@bufbuild/buf-win32-arm64",
    "win32-x64": "@bufbuild/buf-win32-x64",
  };
  const key = `${process.platform}-${process.arch}`;
  const packageName = platformPackages[key];
  if (packageName === undefined) {
    return failGeneration(
      `The SoulFire SDK generator does not support ${process.platform} ${process.arch}`,
    );
  }
  return Effect.try({
    try: () => {
      const packagePath = require.resolve(`${packageName}/package.json`);
      return join(dirname(packagePath), "bin", process.platform === "win32" ? "buf.exe" : "buf");
    },
    catch: (error) =>
      generationError(
        new Error(
          `The optional Buf binary package ${packageName} is unavailable. Reinstall @soulfiremc/sdk with optional dependencies enabled.`,
          { cause: error },
        ),
      ),
  });
}

const typeScriptEffectSource = Effect.fn("typeScriptEffectSource")(function* (
  model: GenerationModel,
) {
  const imports = typeScriptImports(model);
  const clientSources = yield* Effect.forEach(
    model.services,
    (service) => effectServiceSource(service),
    { concurrency: 1 },
  );
  const clients = clientSources.join("\n\n");
  const fields = model.services
    .map((service) => `    private readonly ${service.localName}: ${service.name}Client,`)
    .join("\n");
  const constructors = model.services
    .map(
      (service) =>
        `new ${service.name}Client(
  yield* catalog.service(PLUGIN_ID, ${service.name}),
),`,
    )
    .join("\n");
  const extensionMethods = [
    yield* extensionMethodSources(model.services),
    eventMethodSources(model.events),
    taskMethodSources(model.tasks),
  ]
    .filter((source) => source.length > 0)
    .join("\n\n");
  const serviceChecks = yield* Effect.forEach(
    model.services,
    Effect.fnUntraced(function* (service) {
      return `descriptor.services.some((service) =>
      service.fullName === ${yield* encodeJson(service.fullName)}
    )`;
    }),
    { concurrency: 1 },
  );
  const eventChecks = yield* Effect.forEach(
    model.events,
    Effect.fnUntraced(function* (event) {
      return `descriptor.eventTypeUrls.includes(${yield* encodeJson(event.typeUrl)})`;
    }),
    { concurrency: 1 },
  );
  const taskChecks = yield* Effect.forEach(
    model.tasks,
    Effect.fnUntraced(function* (task) {
      return `descriptor.taskTypes.some((task) =>
      task.inputTypeUrl === ${yield* encodeJson(task.inputTypeUrl)}
      && task.resultTypeUrl === ${yield* encodeJson(task.resultTypeUrl)}
    )`;
    }),
    { concurrency: 1 },
  );
  const compatibilityChecks =
    [...serviceChecks, ...eventChecks, ...taskChecks].join("\n    && ") || "true";

  return `import type { MessageInitShape } from "@bufbuild/protobuf";
import type { Client } from "@connectrpc/connect";
import { Effect, Result, Stream } from "effect";
import {
  type PluginCatalog,
  type SoulFireTask,
  type SoulFireTasks,
  defineSoulFirePlugin,
  SoulFireExtensionTypeId,
  SoulFirePluginError,
  rpcStream,
  type SoulFireOperationError,
  type TaskStartOptions,
  type TypedPluginEvent,
  type WatchPluginEventOptions,
} from "@soulfiremc/sdk";
${imports}

const PLUGIN_ID = ${yield* encodeJson(model.metadata.pluginId)};
const API_MAJOR_VERSION = ${model.metadata.apiMajorVersion};

type StreamValue<T> = T extends AsyncIterable<infer Value> ? Value : never;

${clients}

export class ${pascalCase(model.metadata.pluginId)}PluginClient {
  public readonly [SoulFireExtensionTypeId] = true as const;

  public constructor(
    private readonly catalog: PluginCatalog,
${fields}
  ) {}

${extensionMethods}
}

export const plugin = defineSoulFirePlugin<${pascalCase(model.metadata.pluginId)}PluginClient>({
  pluginId: PLUGIN_ID,
  isCompatible: (descriptor) =>
    descriptor.apiMajorVersion === API_MAJOR_VERSION
    && ${compatibilityChecks},
  create(catalog: PluginCatalog) {
    return Result.gen(function* () {
      return new ${pascalCase(model.metadata.pluginId)}PluginClient(
        catalog,
${indent(constructors, 8)}
      );
    });
  },
});
`;
});

function typeScriptImports(model: GenerationModel): string {
  const groups = new Map<string, Set<string>>();
  for (const service of model.services) {
    addImport(groups, service.fileName, service.name);
  }
  for (const event of model.events) {
    addImport(groups, event.messageType.fileName, event.messageType.typescriptSchemaName);
  }
  for (const task of model.tasks) {
    addImport(groups, task.inputType.fileName, task.inputType.typescriptSchemaName);
    addImport(groups, task.resultType.fileName, task.resultType.typescriptSchemaName);
    if (task.progressType !== undefined) {
      addImport(groups, task.progressType.fileName, task.progressType.typescriptSchemaName);
    }
  }
  return [...groups.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(
      ([fileName, names]) =>
        `import { ${[...names].toSorted().join(", ")} } from "./generated/${protoTypeScriptModule(fileName)}";`,
    )
    .join("\n");
}

function taskMethodSources(tasks: readonly TaskModel[]): string {
  return tasks
    .map(
      (task) =>
        `  public ${task.localName}(
    tasks: SoulFireTasks,
    input: MessageInitShape<typeof ${task.inputType.typescriptSchemaName}>,
    options: TaskStartOptions = {},
  ): Effect.Effect<
    SoulFireTask<typeof ${task.resultType.typescriptSchemaName}>,
    SoulFireOperationError
  > {
    return tasks.start(
      ${task.inputType.typescriptSchemaName},
      input,
      ${task.resultType.typescriptSchemaName},
      options,
    );
  }`,
    )
    .join("\n\n");
}

function eventMethodSources(events: readonly EventModel[]): string {
  return events
    .map(
      (event) =>
        `  public ${event.localName}(
    options: Omit<WatchPluginEventOptions, "pluginIds" | "typeUrls"> = {},
  ): Stream.Stream<
    TypedPluginEvent<typeof ${event.messageType.typescriptSchemaName}>,
    SoulFirePluginError
  > {
    return this.catalog.typedEvents(
      PLUGIN_ID,
      ${event.messageType.typescriptSchemaName},
      options,
    ).pipe(Stream.mapError((cause) => new SoulFirePluginError({ pluginId: PLUGIN_ID, cause })));
  }`,
    )
    .join("\n\n");
}

const effectServiceSource = Effect.fn("effectServiceSource")(function* (service: ServiceModel) {
  const methodSources = yield* Effect.forEach(
    service.methods,
    Effect.fnUntraced(function* (method) {
      const methodKey = yield* encodeJson(method.localName);
      const request = `Parameters<Client<typeof ${service.name}>[${methodKey}]>[0]`;
      if (method.serverStreaming) {
        return `  public ${method.localName}(
    request: ${request},
  ): Stream.Stream<
    StreamValue<ReturnType<Client<typeof ${service.name}>[${methodKey}]>>,
    SoulFirePluginError
  > {
    return rpcStream(PLUGIN_ID + ".${method.localName}", (signal) =>
      this.client.${method.localName}(request, { signal }),
    ).pipe(Stream.mapError((cause) => new SoulFirePluginError({ pluginId: PLUGIN_ID, cause })));
  }`;
      }
      return `  public ${method.localName}(
    request: ${request},
  ): Effect.Effect<
    Awaited<ReturnType<Client<typeof ${service.name}>[${methodKey}]>>,
    SoulFirePluginError
  > {
    return Effect.tryPromise({
      try: (signal) => this.client.${method.localName}(request, { signal }),
      catch: (cause) => new SoulFirePluginError({ pluginId: PLUGIN_ID, cause }),
    });
  }`;
    }),
    { concurrency: 1 },
  );
  const methods = methodSources.join("\n\n");
  return `export class ${service.name}Client {
  public constructor(
    private readonly client: Client<typeof ${service.name}>,
  ) {}

${methods}
}`;
});

const pythonSdkSource = Effect.fn("pythonSdkSource")(function* (model: GenerationModel) {
  const className = `${pascalCase(model.metadata.pluginId)}PluginClient`;
  const services = yield* Effect.forEach(
    model.services,
    (service) => pythonServiceSource(service),
    { concurrency: 1 },
  );
  const clientClass = yield* pythonPluginClientClass(model, className);
  const compatibilityReturn = yield* pythonCompatibilityReturn(model);
  const definitions = [
    ...services,
    clientClass,
    `def _is_compatible(descriptor: PluginApiDescriptor) -> bool:
${compatibilityReturn}`,
  ].join("\n\n\n");
  return `from __future__ import annotations

${pythonRuntimeImports(model)}

${yield* pythonImports(model)}

PLUGIN_ID = ${yield* encodeJson(model.metadata.pluginId)}
API_MAJOR_VERSION = ${model.metadata.apiMajorVersion}


${definitions}


class _PluginModule:
    plugin_id = PLUGIN_ID

    @staticmethod
    def is_compatible(descriptor: PluginApiDescriptor) -> bool:
        return _is_compatible(descriptor)

    @staticmethod
    def create(catalog: PluginCatalog, _: PluginApiDescriptor) -> ${className}:
        return ${className}(catalog)


plugin = _PluginModule()
`;
});

const pythonPluginClientClass = Effect.fn("pythonPluginClientClass")(function* (
  model: GenerationModel,
  className: string,
) {
  const fields = model.services
    .map(
      (service) =>
        `        self.${service.pythonName} = ${service.name}Effects(
            catalog.service(${service.name}Client)
        )`,
    )
    .join("\n");
  const sections = [
    `    def __init__(self, catalog: PluginCatalog) -> None:
        self._catalog = catalog${fields.length === 0 ? "" : `\n${fields}`}`,
    pythonEventMethods(model.events),
    pythonTaskMethods(model.tasks),
  ]
    .filter((value) => value.length > 0)
    .join("\n\n");
  return `class ${className}:
    __slots__ = (${yield* pythonSlots(model.services)})

${sections}`;
});

const pythonCompatibilityReturn = Effect.fn("pythonCompatibilityReturn")(function* (
  model: GenerationModel,
) {
  const predicates: (
    | { readonly kind: "service"; readonly value: string }
    | { readonly kind: "event"; readonly value: string }
    | {
        readonly input: string;
        readonly kind: "task";
        readonly result: string;
      }
  )[] = [
    ...model.services.map((service) => ({
      kind: "service" as const,
      value: service.fullName,
    })),
    ...model.events.map((event) => ({
      kind: "event" as const,
      value: event.typeUrl,
    })),
    ...model.tasks.map((task) => ({
      input: task.inputTypeUrl,
      kind: "task" as const,
      result: task.resultTypeUrl,
    })),
  ];
  const apiVersion = "descriptor.api_major_version == API_MAJOR_VERSION";
  const [onlyPredicate, ...otherPredicates] = predicates;
  if (onlyPredicate === undefined) {
    return `    return ${apiVersion}`;
  }
  if (otherPredicates.length === 0) {
    return `    return ${apiVersion} and ${yield* pythonCompatibilityPredicate(onlyPredicate, 4)}`;
  }
  const lines = yield* Effect.forEach(
    predicates,
    Effect.fnUntraced(function* (predicate) {
      return `        and ${yield* pythonCompatibilityPredicate(predicate, 8)}`;
    }),
    { concurrency: 1 },
  );
  return `    return (
        ${apiVersion}
${lines.join("\n")}
    )`;
});

const pythonCompatibilityPredicate = Effect.fn("pythonCompatibilityPredicate")(function* (
  predicate:
    | { readonly kind: "service"; readonly value: string }
    | { readonly kind: "event"; readonly value: string }
    | {
        readonly input: string;
        readonly kind: "task";
        readonly result: string;
      },
  indentation: number,
) {
  if (predicate.kind === "event") {
    return `${yield* encodeJson(predicate.value)} in descriptor.event_type_urls`;
  }
  const padding = " ".repeat(indentation);
  const body = " ".repeat(indentation + 4);
  if (predicate.kind === "service") {
    return `any(
${body}service.full_name == ${yield* encodeJson(predicate.value)}
${body}for service in descriptor.services
${padding})`;
  }
  return `any(
${body}task.input_type_url == ${yield* encodeJson(predicate.input)}
${body}and task.result_type_url == ${yield* encodeJson(predicate.result)}
${body}for task in descriptor.task_types
${padding})`;
});

function pythonRuntimeImports(model: GenerationModel): string {
  const hasUnaryMethods = model.services.some((service) =>
    service.methods.some((method) => !method.serverStreaming),
  );
  const hasStreamingMethods = model.services.some((service) =>
    service.methods.some((method) => method.serverStreaming),
  );
  const effectImports = [
    ...(model.tasks.length > 0 ? ["Effect"] : []),
    ...(hasUnaryMethods ? ["EffectGen", "fn"] : []),
  ];
  const transportImports = [
    ...(hasUnaryMethods ? ["rpc"] : []),
    ...(hasStreamingMethods ? ["rpc_stream"] : []),
  ];
  const imports = [
    effectImports.length > 0 ? `from effect_py import ${effectImports.join(", ")}` : "",
    "from soulfire.errors import SoulFireOperationError",
    "from soulfire.plugin_api_pb2 import PluginApiDescriptor",
    model.events.length > 0
      ? "from soulfire.plugins import PluginCatalog, TypedPluginEvent"
      : "from soulfire.plugins import PluginCatalog",
    model.events.length > 0 || hasStreamingMethods ? "from soulfire.streams import Stream" : "",
    model.tasks.length > 0
      ? "from soulfire.tasks import SoulFireTask, SoulFireTasks, TaskStartOptions"
      : "",
    transportImports.length > 0
      ? `from soulfire.transport import ${transportImports.join(", ")}`
      : "",
  ];
  return [
    model.tasks.length > 0 ? "from typing import Unpack" : "",
    imports.filter((value) => value.length > 0).join("\n"),
  ]
    .filter((value) => value.length > 0)
    .join("\n\n");
}

const pythonImports = Effect.fn("pythonImports")(function* (model: GenerationModel) {
  const groups = new Map<string, Set<string>>();
  for (const service of model.services) {
    const connect = yield* pythonImportModule(model, protoPythonConnectModule(service.fileName));
    addImport(groups, connect, `${service.name}Client`);
    for (const method of service.methods) {
      const inputModule = yield* pythonImportModule(model, method.inputType.moduleName);
      addImport(groups, inputModule, method.inputType.importName);
      const outputModule = yield* pythonImportModule(model, method.outputType.moduleName);
      addImport(groups, outputModule, method.outputType.importName);
    }
  }
  for (const event of model.events) {
    const eventModule = yield* pythonImportModule(model, event.messageType.moduleName);
    addImport(groups, eventModule, event.messageType.importName);
  }
  for (const task of model.tasks) {
    const inputModule = yield* pythonImportModule(model, task.inputType.moduleName);
    addImport(groups, inputModule, task.inputType.importName);
    const resultModule = yield* pythonImportModule(model, task.resultType.moduleName);
    addImport(groups, resultModule, task.resultType.importName);
    if (task.progressType !== undefined) {
      const progressModule = yield* pythonImportModule(model, task.progressType.moduleName);
      addImport(groups, progressModule, task.progressType.importName);
    }
  }
  return [...groups.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([module, names]) => {
      const sorted = [...names].toSorted();
      return sorted.length === 1
        ? `from ${module} import ${sorted[0]}`
        : `from ${module} import (\n${sorted.map((name) => `    ${name},`).join("\n")}\n)`;
    })
    .join("\n");
});

function addImport(imports: Map<string, Set<string>>, module: string, name: string): void {
  const names = imports.get(module) ?? new Set<string>();
  names.add(name);
  imports.set(module, names);
}

const pythonServiceSource = Effect.fn("pythonServiceSource")(function* (service: ServiceModel) {
  const methodSources = yield* Effect.forEach(
    service.methods,
    Effect.fnUntraced(function* (method) {
      const operation = yield* encodeJson(`${service.fullName}/${method.name}`);
      return method.serverStreaming
        ? `    def ${method.pythonName}(
        self,
        request: ${method.inputType.expression},
        *,
        timeout_ms: int | None = None,
    ) -> Stream[${method.outputType.expression}, SoulFireOperationError]:
        return rpc_stream(
            ${operation},
            lambda: self._client.${method.pythonName}(request, timeout_ms=timeout_ms),
        )`
        : `    @fn(${operation})
    def ${method.pythonName}(
        self,
        request: ${method.inputType.expression},
        *,
        timeout_ms: int | None = None,
    ) -> EffectGen[${method.outputType.expression}, SoulFireOperationError]:
        return (
            yield from rpc(
                ${operation},
                lambda: self._client.${method.pythonName}(request, timeout_ms=timeout_ms),
            )
        )`;
    }),
    { concurrency: 1 },
  );
  const methods = methodSources.join("\n\n");
  return `class ${service.name}Effects:
    __slots__ = ("_client",)

    def __init__(self, client: ${service.name}Client) -> None:
        self._client = client

${methods}`;
});

function pythonEventMethods(events: readonly EventModel[]): string {
  return events
    .map(
      (event) => `    def ${event.pythonName}(
        self, *, instance_id: str | None = None, bot_id: str | None = None,
        task_id: str | None = None, after_sequence: int = 0, timeout_ms: int | None = None,
    ) -> Stream[TypedPluginEvent[${event.messageType.expression}], SoulFireOperationError]:
        return self._catalog.typed_events(
            PLUGIN_ID, ${event.messageType.expression}, instance_id=instance_id,
            bot_id=bot_id, task_id=task_id, after_sequence=after_sequence, timeout_ms=timeout_ms,
        )`,
    )
    .join("\n\n");
}

function pythonTaskMethods(tasks: readonly TaskModel[]): string {
  return tasks
    .map(
      (task) => `    def ${task.pythonName}(
        self, tasks: SoulFireTasks, task_input: ${task.inputType.expression},
        **options: Unpack[TaskStartOptions],
    ) -> Effect[SoulFireTask[${task.resultType.expression}], SoulFireOperationError]:
        return tasks.start(task_input, ${task.resultType.expression}, **options)`,
    )
    .join("\n\n");
}

const pythonInitSource = Effect.fn("pythonInitSource")(function* (model: GenerationModel) {
  const exports = [
    `${pascalCase(model.metadata.pluginId)}PluginClient`,
    "plugin",
    ...model.services.map((service) => `${service.name}Effects`),
  ].toSorted();
  const quotedExports = yield* Effect.forEach(exports, (name) => encodeJson(name), {
    concurrency: 1,
  });
  return `from .sdk import (
${exports.map((name) => `    ${name},`).join("\n")}
)

__all__ = [
${quotedExports.map((name) => `    ${name},`).join("\n")}
]
`;
});

function typeScriptReadme(model: GenerationModel): string {
  return `# ${model.typescriptPackageName}

Typed TypeScript companion SDK for the SoulFire \`${model.metadata.pluginId}\` plugin.

The companion API returns Effect operations and streams. Run a scoped workflow with \`Effect.runPromise\` from an async application.

\`\`\`ts
import { Effect } from "effect";
import { SoulFire } from "@soulfiremc/sdk";
import { plugin } from "${model.typescriptPackageName}";

const program = Effect.scoped(
  Effect.gen(function* () {
    const soulfire = yield* SoulFire.connect({
      baseUrl: process.env.SOULFIRE_URL!,
      token: process.env.SOULFIRE_TOKEN,
    });
    const definition = yield* Effect.fromResult(plugin);
    const extension = yield* soulfire.plugins.require(definition);
    return extension;
  }),
);
\`\`\`

This package requires plugin API major version ${model.metadata.apiMajorVersion}. Regenerate it whenever the plugin descriptor changes.
`;
}

function pythonReadme(model: GenerationModel): string {
  return `# ${model.pythonPackageName}

Typed Python 3.14 companion SDK for the SoulFire \`${model.metadata.pluginId}\` plugin.

The companion API returns native effect-py effects and scoped streams:

\`\`\`python
from ${model.pythonModuleName} import plugin

extension = client.plugins.require(plugin)
\`\`\`

This package requires plugin API major version ${model.metadata.apiMajorVersion}. Regenerate it whenever the plugin descriptor changes.
`;
}

const inspectOutput = Effect.fn("inspectOutput")(function* (outputDirectory: string) {
  const exists = yield* attemptPromise(() => access(outputDirectory)).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (!exists) {
    return "missing" as const;
  }
  const entries = yield* attemptPromise(() => readdir(outputDirectory));
  if (entries.length > 0) {
    return yield* PluginSdkGenerationError.make({
      message: `Output directory is not empty: ${outputDirectory}. Choose a new directory.`,
    });
  }
  return "empty" as const;
});

function isSharedSchema(name: string): boolean {
  return name.startsWith("google/") || /^soulfire\/[^/]+\.proto$/u.test(name);
}

function qualify(packageName: string, name: string): string {
  return packageName.length === 0 ? name : `${packageName}.${name}`;
}

function protoTypeScriptModule(name: string): string {
  return `${name.replace(/\.proto$/u, "")}_pb.js`;
}

function protoPythonModule(name: string): string {
  return `${name.replace(/\.proto$/u, "")}_pb2`.replaceAll("/", ".");
}

function protoPythonConnectModule(name: string): string {
  return `${name.replace(/\.proto$/u, "")}_connect`.replaceAll("/", ".");
}

function lowerCamel(value: string): string {
  if (value.length === 0) {
    return value;
  }
  return `${value[0]?.toLowerCase()}${value.slice(1)}`;
}

function snakeCase(value: string): string {
  return value
    .replaceAll(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .replaceAll(/([A-Z]+)([A-Z][a-z])/gu, "$1_$2")
    .replaceAll("-", "_")
    .toLowerCase();
}

function pascalCase(value: string): string {
  return (
    value
      .split(/[^a-zA-Z0-9]+/u)
      .filter((part) => part.length > 0)
      .map((part) => `${part[0]?.toUpperCase()}${part.slice(1)}`)
      .join("") || "SoulFire"
  );
}

function packageSegment(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]+/gu, "-")
    .replaceAll(/^-+|-+$/gu, "");
}

function nextMinorVersion(version: string): Effect.Effect<string, PluginSdkGenerationError> {
  const [majorText, minorText] = version.split(".");
  const major = Number(majorText);
  const minor = Number(minorText);
  return !Number.isSafeInteger(major) || !Number.isSafeInteger(minor)
    ? Effect.fail(generationError(new TypeError(`Invalid SoulFire SDK version: ${version}`)))
    : Effect.succeed(`${major}.${minor + 1}`);
}

function pythonMemberName(value: string): string {
  return PYTHON_KEYWORDS.has(value) ? `${value}_` : value;
}

function pythonIdentifier(value: string): string {
  const normalized = value.replaceAll(/[^a-zA-Z0-9_]+/gu, "_");
  return /^\d/u.test(normalized) ? `plugin_${normalized}` : normalized;
}

const pythonSlots = Effect.fn("pythonSlots")(function* (services: readonly ServiceModel[]) {
  const slots = yield* Effect.forEach(
    ["_catalog", ...services.map((service) => service.pythonName)],
    (slot) => encodeJson(slot),
    { concurrency: 1 },
  );
  const joined = slots.join(", ");
  return slots.length === 1 ? `${joined},` : joined;
});

function indent(value: string, spaces: number): string {
  const prefix = " ".repeat(spaces);
  return value
    .split("\n")
    .map((line) => `${prefix}${line}`)
    .join("\n");
}

const extensionMethodSources = Effect.fn("extensionMethodSources")(function* (
  services: readonly ServiceModel[],
) {
  const counts = new Map<string, number>();
  for (const service of services) {
    for (const method of service.methods) {
      counts.set(method.localName, (counts.get(method.localName) ?? 0) + 1);
    }
  }
  const methods = services.flatMap((service) =>
    service.methods.map((method) => ({ service, method })),
  );
  const sources = yield* Effect.forEach(
    methods,
    Effect.fnUntraced(function* ({ service, method }) {
      const publicName =
        counts.get(method.localName) === 1
          ? method.localName
          : `${service.localName}${pascalCase(method.name)}`;
      const methodKey = yield* encodeJson(method.localName);
      return `  public ${publicName}(
    request: Parameters<${service.name}Client[${methodKey}]>[0],
  ): ReturnType<${service.name}Client[${methodKey}]> {
    return this.${service.localName}.${method.localName}(request);
  }`;
    }),
    { concurrency: 1 },
  );
  return sources.join("\n\n");
});

function pythonImportModule(
  model: GenerationModel,
  fullName: string,
): Effect.Effect<string, PluginSdkGenerationError> {
  const prefix = `${model.pythonModuleName}.`;
  if (fullName.startsWith(prefix)) {
    return Effect.succeed(`.${fullName.slice(prefix.length)}`);
  }
  if (fullName.startsWith("soulfire.") || fullName.startsWith("google.protobuf.")) {
    return Effect.succeed(fullName);
  }
  return failGeneration(
    `Plugin RPC module ${fullName} is neither part of the generated package nor a supported shared schema`,
  );
}

const rewriteTypeScriptSharedImports = Effect.fn("rewriteTypeScriptSharedImports")(function* (
  outputDirectory: string,
) {
  const generatedRoot = join(outputDirectory, "src", "generated");
  const files = yield* listTypeScriptFiles(generatedRoot);
  const existingFiles = new Set(files);
  for (const file of files) {
    const source = yield* attemptPromise(() => readFile(file, "utf8"));
    const escaping: string[] = [];
    const rewritten = source.replaceAll(/from "(\.[^"]+_pb\.js)"/gu, (match, specifier: string) => {
      const target = resolve(dirname(file), specifier.replace(/\.js$/u, ".ts"));
      if (existingFiles.has(target)) {
        return match;
      }
      const modulePath = relative(generatedRoot, target)
        .replaceAll("\\", "/")
        .replace(/\.ts$/u, "");
      if (modulePath.startsWith("../")) {
        escaping.push(specifier);
        return match;
      }
      return `from "@soulfiremc/sdk/generated/${modulePath}"`;
    });
    const [escaped] = escaping;
    if (escaped !== undefined) {
      return yield* failGeneration(`Generated import escapes its output directory: ${escaped}`);
    }
    if (rewritten !== source) {
      yield* writeText(file, rewritten);
    }
  }
  return undefined;
});

function listTypeScriptFiles(
  directory: string,
): Effect.Effect<readonly string[], PluginSdkGenerationError> {
  const visit = (current: string): Effect.Effect<readonly string[], PluginSdkGenerationError> =>
    attemptPromise(() => readdir(current, { withFileTypes: true })).pipe(
      Effect.flatMap((entries) =>
        Effect.forEach(
          entries,
          (entry) => {
            const path = join(current, entry.name);
            if (entry.isDirectory()) {
              return visit(path);
            }
            return Effect.succeed(entry.isFile() && entry.name.endsWith(".ts") ? [path] : []);
          },
          { concurrency: 1 },
        ),
      ),
      Effect.map((nested) => nested.flat()),
    );
  return visit(directory);
}
