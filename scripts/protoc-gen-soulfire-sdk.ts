// Generates the hand-maintained parts of the TypeScript, Python, and Kotlin SDKs.
//
// buf runs this file as a local plugin, once per language. It reads the
// options from proto/src/main/proto/soulfire/sdk_options.proto and writes one
// generated base class per SDK class. The hand-written class extends it.

import { create, createFileRegistry, fromBinary, toBinary } from "@bufbuild/protobuf";
import {
  CodeGeneratorRequestSchema,
  CodeGeneratorResponse_Feature,
  CodeGeneratorResponseSchema,
  FileDescriptorSetSchema,
} from "@bufbuild/protobuf/wkt";
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Schema, Stdio, Stream } from "effect";

import { emitKotlin } from "./sdk-codegen/kotlin.ts";
import { collectMethods, emitMethodFiles } from "./sdk-codegen/methods.ts";
import { indexProtoTypes } from "./sdk-codegen/shared.ts";
import { collectTasks, emitPython, emitTypeScript, PY_FILE, TS_FILE } from "./sdk-codegen/tasks.ts";

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class SdkCodegenError extends Schema.TaggedError<
  SdkCodegenError,
  { readonly brand: unique symbol }
>()("SdkCodegenError", { message: Schema.String }) {}

const readStdin = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  const chunks = yield* Stream.runCollect(stdio.stdin);
  const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
});

const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio;
  const input = yield* readStdin;
  const request = fromBinary(CodeGeneratorRequestSchema, input);
  const registry = createFileRegistry(create(FileDescriptorSetSchema, { file: request.protoFile }));
  const language = /(?:^|,)lang=(typescript|python|kotlin)(?:,|$)/u.exec(request.parameter)?.[1];
  if (language !== "typescript" && language !== "python" && language !== "kotlin") {
    return yield* SdkCodegenError.make({
      message: "Pass lang=typescript, lang=python, or lang=kotlin",
    });
  }
  indexProtoTypes(registry);
  const tasks = yield* collectTasks(registry, request.fileToGenerate);
  const methods = yield* collectMethods(registry, request.fileToGenerate);
  const files =
    language === "kotlin"
      ? yield* emitKotlin(tasks, methods)
      : [
          language === "typescript"
            ? { name: TS_FILE, content: yield* emitTypeScript(tasks) }
            : { name: PY_FILE, content: yield* emitPython(tasks) },
          ...(yield* emitMethodFiles(methods, language)),
        ];
  const response = create(CodeGeneratorResponseSchema, {
    supportedFeatures: BigInt(CodeGeneratorResponse_Feature.PROTO3_OPTIONAL),
    file: files,
  });
  return yield* Stream.make(toBinary(CodeGeneratorResponseSchema, response)).pipe(
    Stream.run(stdio.stdout()),
  );
});

NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)));
