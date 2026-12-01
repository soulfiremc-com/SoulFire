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
import process from "node:process";
import { buffer } from "node:stream/consumers";

import { emitKotlin } from "./sdk-codegen/kotlin.ts";
import { collectMethods, emitMethodFiles } from "./sdk-codegen/methods.ts";
import { indexProtoTypes } from "./sdk-codegen/shared.ts";
import { collectTasks, emitPython, emitTypeScript, PY_FILE, TS_FILE } from "./sdk-codegen/tasks.ts";

const request = fromBinary(CodeGeneratorRequestSchema, new Uint8Array(await buffer(process.stdin)));
const registry = createFileRegistry(create(FileDescriptorSetSchema, { file: request.protoFile }));
const language = /(?:^|,)lang=(typescript|python|kotlin)(?:,|$)/u.exec(request.parameter)?.[1];
if (language !== "typescript" && language !== "python" && language !== "kotlin") {
  throw new Error("Pass lang=typescript, lang=python, or lang=kotlin");
}
indexProtoTypes(registry);
const tasks = collectTasks(registry, request.fileToGenerate);
const methods = collectMethods(registry, request.fileToGenerate);
function generate(target: "typescript" | "python" | "kotlin"): { name: string; content: string }[] {
  if (target === "kotlin") {
    return emitKotlin(tasks, methods);
  }
  return [
    target === "typescript"
      ? { name: TS_FILE, content: emitTypeScript(tasks) }
      : { name: PY_FILE, content: emitPython(tasks) },
    ...emitMethodFiles(methods, target),
  ];
}
const files = generate(language);
const response = create(CodeGeneratorResponseSchema, {
  supportedFeatures: BigInt(CodeGeneratorResponse_Feature.PROTO3_OPTIONAL),
  file: files,
});
process.stdout.write(toBinary(CodeGeneratorResponseSchema, response));
