import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Path, Record as EffectRecord, Schema } from "effect";

const encodePrettyJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }));

const decodeJsrConfig = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const formatGeneratedDirectory = Effect.fn("formatGeneratedDirectory")(function* (
  directory: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const entry of yield* fs.readDirectory(directory, { recursive: true })) {
    if (!isGeneratedSource(path.basename(entry))) {
      continue;
    }

    const filePath = path.join(directory, entry);
    const source = yield* fs.readFileString(filePath);
    const formatted = `${source
      .split(/\r?\n/u)
      .map((line) => line.trimEnd())
      .join("\n")
      .trimEnd()}\n`;
    if (formatted !== source) {
      yield* fs.writeFileString(filePath, formatted);
    }
  }
});

function isGeneratedSource(fileName: string): boolean {
  return (
    fileName.endsWith("_connect.py") ||
    fileName.endsWith("_pb2.py") ||
    fileName.endsWith("_pb2.pyi") ||
    fileName.endsWith("_pb.ts")
  );
}

const updateJsrExports = Effect.fn("updateJsrExports")(function* (repositoryRoot: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const jsrPath = path.join(repositoryRoot, "sdk/typescript/jsr.json");
  const jsrSource = yield* fs.readFileString(jsrPath);
  const jsr = yield* decodeJsrConfig(jsrSource);
  const generatedRoot = path.join(repositoryRoot, "sdk/typescript/src/generated");
  const generated = (yield* fs.readDirectory(generatedRoot, { recursive: true }))
    .map((modulePath) => modulePath.split(path.sep).join("/"))
    .filter((modulePath) => modulePath.endsWith("_pb.ts"))
    .toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const updated = {
    ...jsr,
    exports: {
      ".": "./src/index.ts",
      "./platform": "./src/platform.ts",
      ...EffectRecord.fromEntries(
        generated.map((modulePath) => [
          `./generated/${modulePath.replace(/_pb\.ts$/u, "_pb")}`,
          `./src/generated/${modulePath}`,
        ]),
      ),
    },
  };
  yield* fs.writeFileString(jsrPath, `${yield* encodePrettyJson(updated)}\n`);
});

const program = Effect.gen(function* () {
  const path = yield* Path.Path;
  const repositoryRoot = process.cwd();
  yield* formatGeneratedDirectory(path.join(repositoryRoot, "sdk/typescript/src/generated"));
  yield* formatGeneratedDirectory(path.join(repositoryRoot, "sdk/python/src/soulfire"));
  yield* updateJsrExports(repositoryRoot);
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
