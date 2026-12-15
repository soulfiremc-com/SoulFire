// Generates the Kotlin SDK's base classes from the `sdk_task` and
// `sdk_method` options.
//
// The Kotlin SDK uses messages that Wire generates from the same schema. Wire
// keeps the field names of the schema, such as instance_id, and makes message
// fields, optional fields, and oneof members nullable.

import { ScalarType, type DescEnum, type DescField, type DescMessage } from "@bufbuild/protobuf";
import { Effect } from "effect";

import { groupByTarget, groupScope, scopeSources, type RpcMethod, type Target } from "./methods.ts";
import {
  BIGINT_SCALARS,
  SdkCodegenError,
  FLOAT_SCALARS,
  HEADER,
  type MethodKind,
  type Param,
  type ParamScope,
  type Value,
  boundsOf,
  boundsDoc,
  camelCase,
  defaultOf,
  docValue,
  encodeJsonString,
  findParam,
  hasEmptyListDefault,
  identifiers,
  isFloatParam,
  isOmittable,
  joinDoc,
  lengthRequirement,
  nestedNames,
  pascalCase,
  protoTypes,
  requirementText,
  tsNumber,
} from "./shared.ts";
import type { Task } from "./tasks.ts";

const PACKAGE = "com.soulfiremc.sdk";
const DIRECTORY = "com/soulfiremc/sdk";
const KOTLIN_TYPES: ReadonlySet<string> = new Set([
  "Boolean",
  "Double",
  "Float",
  "Int",
  "List",
  "Long",
  "Map",
  "Set",
  "String",
]);
const KEYWORDS: ReadonlySet<string> = new Set([
  "as",
  "break",
  "class",
  "continue",
  "do",
  "else",
  "false",
  "for",
  "fun",
  "if",
  "in",
  "interface",
  "is",
  "null",
  "object",
  "package",
  "return",
  "super",
  "this",
  "throw",
  "true",
  "try",
  "typealias",
  "typeof",
  "val",
  "var",
  "when",
  "while",
]);

// Names that Wire does not use for a message property. It appends an
// underscore to a field with one of these names, such as value_.
const WIRE_RESERVED: ReadonlySet<string> = new Set([
  "as",
  "break",
  "class",
  "continue",
  "do",
  "else",
  "false",
  "for",
  "fun",
  "if",
  "in",
  "interface",
  "is",
  "null",
  "object",
  "package",
  "return",
  "super",
  "this",
  "throw",
  "true",
  "try",
  "typealias",
  "typeof",
  "val",
  "var",
  "when",
  "while",
  "by",
  "catch",
  "constructor",
  "delegate",
  "dynamic",
  "field",
  "file",
  "finally",
  "get",
  "import",
  "init",
  "param",
  "property",
  "receiver",
  "set",
  "setparam",
  "where",
  "actual",
  "abstract",
  "annotation",
  "companion",
  "const",
  "crossinline",
  "data",
  "enum",
  "expect",
  "external",
  "final",
  "infix",
  "inline",
  "inner",
  "internal",
  "lateinit",
  "noinline",
  "open",
  "operator",
  "out",
  "override",
  "private",
  "protected",
  "public",
  "reified",
  "sealed",
  "suspend",
  "tailrec",
  "value",
  "vararg",
  "header",
  "impl",
  "yield",
  "unknownFields",
  "ADAPTER",
  "adapter",
  "reader",
  "Builder",
  "builder",
  "MESSAGE_OPTIONS",
]);

class KtImports {
  readonly #names = new Set<string>();

  public add(qualifiedName: string): string {
    this.#names.add(qualifiedName);
    return qualifiedName.slice(qualifiedName.lastIndexOf(".") + 1);
  }

  public print(): string {
    return [...this.#names]
      .filter((name) => name.slice(0, name.lastIndexOf(".")) !== PACKAGE)
      .toSorted()
      .map((name) => `import ${name}`)
      .join("\n");
  }
}

function identifier(name: string): string {
  return KEYWORDS.has(name) ? `\`${name}\`` : name;
}

/// The name of a message property, as Wire generates it.
function wireName(name: string): string {
  return WIRE_RESERVED.has(name) ? `${name}_` : name;
}

const ktString = Effect.fn("ktString")(function* (value: string) {
  return (yield* encodeJsonString(value)).replaceAll("$", String.raw`\$`);
});

/// The Kotlin package that Wire uses for a file, from its java_package option.
const wirePackage = Effect.fn("wirePackage")(function* (desc: DescMessage | DescEnum) {
  if (desc.file.name.startsWith("google/protobuf/")) {
    return "com.squareup.wire";
  }
  const javaPackage = desc.file.proto.options?.javaPackage;
  if (javaPackage === undefined || javaPackage === "") {
    return yield* SdkCodegenError.make({
      message: `${desc.file.name} needs a java_package option`,
    });
  }
  return javaPackage;
});

// Wire maps some well-known types to Kotlin types instead of messages.
const WELL_KNOWN: Readonly<Record<string, string>> = {
  "google.protobuf.Any": "com.squareup.wire.AnyMessage",
  "google.protobuf.Timestamp": "com.squareup.wire.Instant",
  "google.protobuf.Duration": "com.squareup.wire.Duration",
};

const ktClass = Effect.fn("ktClass")(function* (desc: DescMessage | DescEnum, imports: KtImports) {
  const wellKnown = WELL_KNOWN[desc.typeName];
  if (wellKnown !== undefined) {
    return imports.add(wellKnown);
  }
  if (desc.file.name.startsWith("google/protobuf/")) {
    return yield* SdkCodegenError.make({ message: `${desc.typeName} has no Kotlin mapping` });
  }
  const [outer = desc.name, ...inner] = nestedNames(desc);
  return [imports.add(`${yield* wirePackage(desc)}.${outer}`), ...inner].join(".");
});

function ktScalar(scalar: ScalarType, imports: KtImports): string {
  if (scalar === ScalarType.BOOL) {
    return "Boolean";
  }
  if (scalar === ScalarType.STRING) {
    return "String";
  }
  if (scalar === ScalarType.BYTES) {
    return imports.add("okio.ByteString");
  }
  if (scalar === ScalarType.DOUBLE) {
    return "Double";
  }
  if (scalar === ScalarType.FLOAT) {
    return "Float";
  }
  return BIGINT_SCALARS.has(scalar) ? "Long" : "Int";
}

/// The type of a field as Wire declares it, without nullability.
const ktFieldType = Effect.fn("ktFieldType")(function* (field: DescField, imports: KtImports) {
  if (field.fieldKind === "scalar") {
    return ktScalar(field.scalar, imports);
  }
  if (field.fieldKind === "enum") {
    return yield* ktClass(field.enum, imports);
  }
  if (field.fieldKind === "message") {
    return yield* ktClass(field.message, imports);
  }
  if (field.fieldKind === "list") {
    if (field.listKind === "scalar") {
      return `List<${ktScalar(field.scalar, imports)}>`;
    }
    const element = field.listKind === "enum" ? field.enum : field.message;
    return `List<${yield* ktClass(element, imports)}>`;
  }
  return yield* SdkCodegenError.make({ message: `${field.name}: map fields are not supported` });
});

/// Whether Wire makes the field nullable.
function isNullableField(field: DescField): boolean {
  return field.fieldKind === "message" || field.proto.proto3Optional || field.oneof !== undefined;
}

const ktType = Effect.fn("ktType")(function* (param: Param, imports: KtImports) {
  if (param.ktType !== "") {
    for (const name of identifiers(param.ktType)) {
      const protoType = protoTypes.get(name);
      if (protoType !== undefined) {
        yield* ktClass(protoType, imports);
      } else if (!KOTLIN_TYPES.has(name)) {
        imports.add(`${PACKAGE}.${name}`);
      }
    }
    return param.ktType;
  }
  const { field } = param;
  if (field === undefined || param.adapter !== "") {
    return yield* SdkCodegenError.make({ message: `${param.snakeName} needs kt_type` });
  }
  return yield* ktFieldType(field, imports);
});

/// The numeric scalar a parameter holds, for writing literals of its type.
function numericScalar(param: Param): ScalarType | undefined {
  const { field } = param;
  if (field?.fieldKind === "scalar") {
    return field.scalar;
  }
  const types: Readonly<Record<string, ScalarType>> = {
    Double: ScalarType.DOUBLE,
    Float: ScalarType.FLOAT,
    Long: ScalarType.INT64,
    Int: ScalarType.INT32,
  };
  return types[param.ktType];
}

function ktNumber(value: number | bigint, scalar: ScalarType | undefined): string {
  const text = tsNumber(value);
  if (scalar !== undefined && FLOAT_SCALARS.has(scalar)) {
    const decimal = /[.eE]/u.test(text) ? text : `${text}.0`;
    return scalar === ScalarType.FLOAT ? `${decimal}f` : decimal;
  }
  if (scalar !== undefined && BIGINT_SCALARS.has(scalar)) {
    return `${text}L`;
  }
  return text;
}

const ktValue = Effect.fn("ktValue")(function* (
  value: Value,
  field: DescField | undefined,
  scalar: ScalarType | undefined,
  imports: KtImports,
) {
  if (value.case === "stringValue" && field?.fieldKind === "enum") {
    if (!field.enum.values.some((candidate) => candidate.name === value.value)) {
      return yield* SdkCodegenError.make({
        message: `${field.name}: unknown enum value ${value.value}`,
      });
    }
    return `${yield* ktClass(field.enum, imports)}.${value.value}`;
  }
  if (value.case === "stringValue") {
    return yield* ktString(value.value);
  }
  if (value.case === "boolValue") {
    return String(value.value);
  }
  return ktNumber(value.value, scalar);
});

function paramValue(param: Param, value: Value, imports: KtImports) {
  return ktValue(value, param.field, numericScalar(param), imports);
}

const ktParamSignature = Effect.fn("ktParamSignature")(function* (
  param: Param,
  value: Value | undefined,
  imports: KtImports,
) {
  const name = identifier(param.tsName);
  const type = yield* ktType(param, imports);
  if (value !== undefined) {
    return `${name}: ${type} = ${yield* paramValue(param, value, imports)}`;
  }
  if (hasEmptyListDefault(param)) {
    return `${name}: ${type} = emptyList()`;
  }
  if (isOmittable(param)) {
    return `${name}: ${type}? = null`;
  }
  return `${name}: ${type}`;
});

function ktDoc(lines: readonly string[], indent: string): string[] {
  const content = lines.map((line) => line.replaceAll("*/", "*&#47;"));
  while (content.at(-1) === "") {
    content.pop();
  }
  if (content.length === 0) {
    return [];
  }
  return [
    `${indent}/**`,
    ...content.map((line) => (line === "" ? `${indent} *` : `${indent} * ${line}`)),
    `${indent} */`,
  ];
}

/// Lays out a declaration or call on one line, or with one entry per line.
function layout(start: string, entries: readonly string[], end: string): string[] {
  const single = `${start}${entries.join(", ")}${end}`;
  if (single.length <= 100) {
    return [single];
  }
  const indent = /^ */u.exec(start)?.[0] ?? "";
  return [start, ...entries.map((entry) => `${indent}  ${entry},`), `${indent}${end.trimStart()}`];
}

function fileHeader(imports: KtImports): string[] {
  const printed = imports.print();
  return [`// ${HEADER}`, "", `package ${PACKAGE}`, "", ...(printed === "" ? [] : [printed, ""])];
}

// Tasks

export const KT_TASKS_FILE = `${DIRECTORY}/GeneratedSoulFireTasks.kt`;

function taskMethodName(task: Task, kind: MethodKind): string {
  return kind === "start" ? camelCase(task.method) : `run${pascalCase(task.method)}`;
}

function taskInputName(task: Task): string {
  return `${camelCase(task.method)}TaskInput`;
}

function ktBound(bound: { value: string; number: number | undefined }, param: Param): string {
  return bound.number === undefined
    ? identifier(bound.value)
    : ktNumber(bound.number, numericScalar(param));
}

const ktChecks = Effect.fn("ktChecks")(function* (task: ParamScope, param: Param) {
  if (isOmittable(param)) {
    return [];
  }
  const name = identifier(param.tsName);
  const bounds = yield* boundsOf(task, param, "ts");
  const passes = isFloatParam(param) ? [`${name}.isFinite()`] : [];
  if (bounds.lower !== undefined) {
    passes.push(`${name} ${bounds.lower.exclusive ? ">" : ">="} ${ktBound(bounds.lower, param)}`);
  }
  if (bounds.upper !== undefined) {
    passes.push(`${name} ${bounds.upper.exclusive ? "<" : "<="} ${ktBound(bounds.upper, param)}`);
  }
  if (passes.length === 0) {
    return [];
  }
  const message = `${param.tsName} must be ${requirementText(param, bounds).join(" and ")}`;
  return [`  require(${passes.join(" && ")}) { ${yield* ktString(message)} }`];
});

const ktLengthCheck = Effect.fn("ktLengthCheck")(function* (param: Param) {
  const requirement = lengthRequirement(param);
  const { field } = param;
  if (requirement === undefined || field === undefined) {
    return [];
  }
  const property = `taskInput.${wireName(field.name)}`;
  const length = field.fieldKind === "list" ? `${property}.size` : `${property}.length`;
  const passes = [
    ...(param.minLength === undefined ? [] : [`${length} >= ${tsNumber(param.minLength)}`]),
    ...(param.maxLength === undefined ? [] : [`${length} <= ${tsNumber(param.maxLength)}`]),
  ];
  const message = yield* ktString(`${param.tsName} ${requirement}`);
  return [`  require(${passes.join(" && ")}) { ${message} }`];
});

const ktTaskInput = Effect.fn("ktTaskInput")(function* (task: Task, imports: KtImports) {
  const inputClass = yield* ktClass(task.message, imports);
  const parameters = yield* Effect.forEach(
    task.params,
    (param) =>
      ktType(param, imports).pipe(
        Effect.map(
          (type) => `${identifier(param.tsName)}: ${isOmittable(param) ? `${type}?` : type}`,
        ),
      ),
    { concurrency: 1 },
  );
  const fields: string[] = [];
  for (const param of task.params) {
    const { field } = param;
    if (field === undefined) {
      continue;
    }
    let value = identifier(param.tsName);
    if (param.adapter !== "") {
      const adapterArgs = yield* Effect.forEach(
        param.adapterArgs,
        (name) => findParam(task, name),
        { concurrency: 1 },
      );
      const names = [param, ...adapterArgs].map((candidate) => identifier(candidate.tsName));
      value = `${imports.add(`${PACKAGE}.${camelCase(param.adapter)}`)}(${names.join(", ")})`;
    }
    fields.push(`${wireName(field.name)} = ${value}`);
  }
  for (const { field, value } of task.fixed) {
    fields.push(`${wireName(field.name)} = ${yield* ktValue(value, field, undefined, imports)}`);
  }
  const validator =
    task.validator === ""
      ? []
      : [`  ${imports.add(`${PACKAGE}.${camelCase(task.validator)}`)}(taskInput)`];
  const checks = yield* Effect.forEach(task.params, (param) => ktChecks(task, param), {
    concurrency: 1,
  });
  const lengthChecks = yield* Effect.forEach(task.params, (param) => ktLengthCheck(param), {
    concurrency: 1,
  });
  return [
    ...layout(`private fun ${taskInputName(task)}(`, parameters, `): ${inputClass} {`),
    ...checks.flat(),
    ...layout(`  val taskInput = ${inputClass}(`, fields, ")"),
    ...lengthChecks.flat(),
    ...validator,
    "  return taskInput",
    "}",
    "",
  ];
});

const ktTaskDefaultDoc = Effect.fn("ktTaskDefaultDoc")(function* (
  param: Param,
  kind: MethodKind,
  imports: KtImports,
) {
  const value = defaultOf(param, kind);
  if (value === undefined) {
    return "";
  }
  const rendered = yield* paramValue(param, value, imports);
  return `Defaults to ${docValue(value, rendered)}.`;
});

const ktTaskMethod = Effect.fn("ktTaskMethod")(function* (
  task: Task,
  kind: MethodKind,
  imports: KtImports,
) {
  const resultClass = yield* ktClass(task.result, imports);
  const ordered = [
    ...task.params.filter((param) => param.tsPositional),
    ...task.params.filter((param) => !param.tsPositional),
  ];
  const parameters = [
    ...(yield* Effect.forEach(
      ordered,
      (param) => ktParamSignature(param, defaultOf(param, kind), imports),
      { concurrency: 1 },
    )),
    "options: TaskStartOptions = TaskStartOptions()",
  ];
  const input = `${taskInputName(task)}(${task.params.map((param) => identifier(param.tsName)).join(", ")})`;
  const parameterDocs = yield* Effect.forEach(
    ordered,
    (param) =>
      Effect.gen(function* () {
        const defaultDoc = yield* ktTaskDefaultDoc(param, kind, imports);
        const bounds = yield* boundsOf(task, param, "ts");
        return `@param ${param.tsName} ${joinDoc(param.doc, defaultDoc, boundsDoc(bounds, "ts"))}`;
      }),
    { concurrency: 1 },
  );
  const docs = ktDoc(
    [
      task.doc,
      "",
      kind === "start"
        ? "Returns a handle once the server accepts the task."
        : "Streams the task's events. Cancelling the collector cancels the task, unless `options.disconnectPolicy` says otherwise.",
      "",
      ...parameterDocs,
      "@param options Task settings and scheduling.",
    ],
    "  ",
  );
  const name = taskMethodName(task, kind);
  if (kind === "start") {
    return [
      ...docs,
      ...layout(`  public suspend fun ${name}(`, parameters, `): SoulFireTask<${resultClass}> =`),
      ...layout("    start(", [input, `${resultClass}.ADAPTER`, "options"], ")"),
      "",
    ];
  }
  return [
    ...docs,
    ...layout(`  public fun ${name}(`, parameters, "): Flow<BotTaskEvent> ="),
    ...layout("    run(", [input, "options"], ")"),
    "",
  ];
});

const emitKotlinTasks = Effect.fn("emitKotlinTasks")(function* (tasks: readonly Task[]) {
  const imports = new KtImports();
  imports.add("kotlinx.coroutines.flow.Flow");
  imports.add("com.squareup.wire.Message");
  imports.add("com.squareup.wire.ProtoAdapter");
  imports.add("com.soulfiremc.grpc.generated.BotTaskEvent");
  const methods: string[] = [];
  for (const task of tasks) {
    methods.push(
      ...(yield* ktTaskMethod(task, "start", imports)),
      ...(yield* ktTaskMethod(task, "run", imports)),
    );
  }
  const inputs = (yield* Effect.forEach(tasks, (task) => ktTaskInput(task, imports), {
    concurrency: 1,
  })).flat();
  return [
    ...fileHeader(imports),
    ...ktDoc(
      [
        "Task methods generated from the `sdk_task` options in the Protobuf schema.",
        "Use them through [SoulFireTasks].",
      ],
      "",
    ),
    "public abstract class GeneratedSoulFireTasks internal constructor() {",
    ...ktDoc(
      [
        "Submits a task input and returns a handle once the server accepts it.",
        "",
        "@param input Task input message, such as a `GoToTask`.",
        "@param result Adapter of the task's result message.",
        "@param options Task settings and scheduling.",
      ],
      "  ",
    ),
    "  public abstract suspend fun <R : Any> start(",
    "    input: Message<*, *>,",
    "    result: ProtoAdapter<R>,",
    "    options: TaskStartOptions = TaskStartOptions(),",
    "  ): SoulFireTask<R>",
    "",
    ...ktDoc(
      [
        "Submits a task input and streams the task's events.",
        "",
        "Cancelling the collector cancels the task, unless `options.disconnectPolicy` says otherwise.",
        "",
        "@param input Task input message, such as a `GoToTask`.",
        "@param options Task settings and scheduling.",
      ],
      "  ",
    ),
    "  public abstract fun run(",
    "    input: Message<*, *>,",
    "    options: TaskStartOptions = TaskStartOptions(),",
    "  ): Flow<BotTaskEvent>",
    "",
    ...methods,
    "}",
    "",
    ...inputs,
  ].join("\n");
});

// RPC methods

function ktTargetFile(target: Target): string {
  return `${DIRECTORY}/${target.className}.kt`;
}

function ktParams(method: RpcMethod): Param[] {
  return method.tsRequestObject
    ? method.params.filter((param) => param.tsPositional)
    : method.params;
}

const ktReturnType = Effect.fn("ktReturnType")(function* (method: RpcMethod, imports: KtImports) {
  if (method.returnsVoid) {
    return "Unit";
  }
  if (method.returnsCheck) {
    if (method.checkField === undefined) {
      return yield* SdkCodegenError.make({
        message: `${method.method.name}: returns_check needs check_field`,
      });
    }
    return yield* ktFieldType(method.checkField, imports);
  }
  if (method.returnsField !== undefined) {
    const type = yield* ktFieldType(method.returnsField, imports);
    return isNullableField(method.returnsField) ? `${type}?` : type;
  }
  return yield* ktClass(method.method.output, imports);
});

/// The arguments of a check. A check on a field gets the field. A check on the
/// whole response gets its success and error fields, since Kotlin has no
/// structural types to read them from any response.
const ktCheckArguments = Effect.fn("ktCheckArguments")(function* (method: RpcMethod) {
  const message = method.checkMessage === "" ? [] : [yield* ktString(method.checkMessage)];
  if (method.checkField !== undefined) {
    return [`rpcResponse.${wireName(method.checkField.name)}`, ...message];
  }
  const fields = method.method.output.fields;
  const success = fields.find((field) => field.name === "success");
  if (success === undefined) {
    return yield* SdkCodegenError.make({
      message: `${method.method.name}: ${method.check} needs a success field`,
    });
  }
  const error = fields.find((field) => field.name === "error");
  return [
    "rpcResponse.success",
    error === undefined ? "null" : `rpcResponse.${wireName(error.name)}`,
    ...message,
  ];
});

const ktRequest = Effect.fn("ktRequest")(function* (method: RpcMethod, imports: KtImports) {
  const requestClass = yield* ktClass(method.message, imports);
  const fields: string[] = [];
  for (const param of ktParams(method)) {
    if (param.field !== undefined) {
      fields.push(`${wireName(param.field.name)} = ${identifier(param.tsName)}`);
    }
  }
  for (const [field, values] of groupScope(method)) {
    const [single] = values;
    if (values.length === 1 && single !== undefined && single.nested === undefined) {
      fields.push(`${wireName(field.name)} = scopeValue(${yield* ktString(single.source)})`);
      continue;
    }
    if (field.fieldKind !== "message") {
      return yield* SdkCodegenError.make({
        message: `${method.method.name}: ${field.name} is not a message`,
      });
    }
    const nestedClass = yield* ktClass(field.message, imports);
    const base = method.tsRequestObject
      ? `(request.${wireName(field.name)} ?: ${nestedClass}())`
      : nestedClass;
    const nested = yield* Effect.forEach(
      values,
      ({ nested: nestedField, source }) =>
        ktString(source).pipe(
          Effect.map((quoted) => `${wireName(nestedField?.name ?? "")} = scopeValue(${quoted})`),
        ),
      { concurrency: 1 },
    );
    fields.push(
      `${wireName(field.name)} = ${base}${method.tsRequestObject ? ".copy" : ""}(${nested.join(", ")})`,
    );
  }
  for (const { field, value } of method.fixed) {
    fields.push(`${wireName(field.name)} = ${yield* ktValue(value, field, undefined, imports)}`);
  }
  if (method.tsRequestObject) {
    return fields.length === 0
      ? ["    val rpcRequest = request"]
      : layout("    val rpcRequest = request.copy(", fields, ")");
  }
  return layout(`    val rpcRequest = ${requestClass}(`, fields, ")");
});

const ktRpcMethod = Effect.fn("ktRpcMethod")(function* (method: RpcMethod, imports: KtImports) {
  const operation = `${method.target.operation}.${method.tsName}`;
  const parameters = yield* Effect.forEach(
    ktParams(method),
    (param) => ktParamSignature(param, param.startDefault, imports),
    { concurrency: 1 },
  );
  if (method.tsRequestObject) {
    const requestClass = yield* ktClass(method.message, imports);
    parameters.push(
      method.requestOptional
        ? `request: ${requestClass} = ${requestClass}()`
        : `request: ${requestClass}`,
    );
  }
  const docs = ktDoc(
    [
      method.doc,
      ...(ktParams(method).some((param) => param.doc !== "") ? [""] : []),
      ...ktParams(method)
        .filter((param) => param.doc !== "")
        .map((param) => `@param ${param.tsName} ${param.doc}`),
    ],
    "  ",
  );
  const path = `${method.service.typeName}/${method.method.name}`;
  const outputClass = yield* ktClass(method.method.output, imports);
  const callArguments = [
    yield* ktString(operation),
    yield* ktString(path),
    "rpcRequest",
    `${outputClass}.ADAPTER`,
    ...(method.control ? ["controlHeaders()"] : []),
  ];
  const name = identifier(method.tsName);
  if (method.streaming) {
    const flow = imports.add("kotlinx.coroutines.flow.Flow");
    const request = yield* ktRequest(method, imports);
    return [
      ...docs,
      ...layout(`  public fun ${name}(`, parameters, `): ${flow}<${outputClass}> {`),
      ...request,
      ...layout("    return rpc.stream(", callArguments, ")"),
      "  }",
      "",
    ];
  }
  const returnType = yield* ktReturnType(method, imports);
  const body: string[] = [];
  const call = layout("rpc.unary(", callArguments, ")");
  const assign = (prefix: string): string[] => [
    `    ${prefix}${call[0] ?? ""}`,
    ...call.slice(1).map((line) => `    ${line}`),
  ];
  if (method.check === "") {
    if (method.returnsVoid) {
      body.push(...assign(""));
    } else if (method.returnsField === undefined) {
      body.push(...assign("return "));
    } else {
      body.push(
        ...assign("val rpcResponse = "),
        `    return rpcResponse.${wireName(method.returnsField.name)}`,
      );
    }
  } else {
    const check = imports.add(`${PACKAGE}.${camelCase(method.check)}`);
    body.push(...assign("val rpcResponse = "));
    const checkArguments = yield* ktCheckArguments(method);
    const checkCall = `${check}(${checkArguments.join(", ")})`;
    if (method.returnsCheck) {
      body.push(`    return ${checkCall}`);
    } else {
      body.push(`    ${checkCall}`);
      if (method.returnsField !== undefined && !method.returnsVoid) {
        body.push(`    return rpcResponse.${wireName(method.returnsField.name)}`);
      } else if (!method.returnsVoid) {
        body.push("    return rpcResponse");
      }
    }
  }
  const request = yield* ktRequest(method, imports);
  return [
    ...docs,
    ...layout(
      `  public suspend fun ${name}(`,
      parameters,
      returnType === "Unit" ? ") {" : `): ${returnType} {`,
    ),
    ...request,
    ...body,
    "  }",
    "",
  ];
});

const emitKotlinTarget = Effect.fn("emitKotlinTarget")(function* (
  target: Target,
  methods: readonly RpcMethod[],
) {
  const imports = new KtImports();
  const body = (yield* Effect.forEach(methods, (method) => ktRpcMethod(method, imports), {
    concurrency: 1,
  })).flat();
  const members = ["  internal abstract val rpc: SoulFireRpc"];
  if (scopeSources(methods).length > 0) {
    members.push("", "  internal abstract fun scopeValue(source: String): String");
  }
  if (methods.some((method) => method.control)) {
    members.push("", "  internal abstract fun controlHeaders(): Map<String, String>");
  }
  return [
    ...fileHeader(imports),
    ...ktDoc(["RPC methods generated from the `sdk_method` options in the Protobuf schema."], ""),
    `public abstract class ${target.className} internal constructor() {`,
    ...members,
    "",
    ...body,
    "}",
    "",
  ].join("\n");
});

export const emitKotlin = Effect.fn("emitKotlin")(function* (
  tasks: readonly Task[],
  methods: readonly RpcMethod[],
) {
  const tasksFile = { name: KT_TASKS_FILE, content: yield* emitKotlinTasks(tasks) };
  const targetFiles = yield* Effect.forEach(
    groupByTarget(methods),
    ([target, targetMethods]) =>
      emitKotlinTarget(target, targetMethods).pipe(
        Effect.map((content) => ({ name: ktTargetFile(target), content })),
      ),
    { concurrency: 1 },
  );
  return [tasksFile, ...targetFiles];
});
