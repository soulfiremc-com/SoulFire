// Generates the Kotlin SDK's base classes from the `sdk_task` and
// `sdk_method` options.
//
// The Kotlin SDK uses messages that Wire generates from the same schema. Wire
// keeps the field names of the schema, such as instance_id, and makes message
// fields, optional fields, and oneof members nullable.

import { ScalarType, type DescEnum, type DescField, type DescMessage } from "@bufbuild/protobuf";

import { groupByTarget, groupScope, scopeSources, type RpcMethod, type Target } from "./methods.ts";
import {
  BIGINT_SCALARS,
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

function ktString(value: string): string {
  return encodeJsonString(value).replaceAll("$", String.raw`\$`);
}

/// The Kotlin package that Wire uses for a file, from its java_package option.
function wirePackage(desc: DescMessage | DescEnum): string {
  if (desc.file.name.startsWith("google/protobuf/")) {
    return "com.squareup.wire";
  }
  const javaPackage = desc.file.proto.options?.javaPackage;
  if (javaPackage === undefined || javaPackage === "") {
    throw new Error(`${desc.file.name} needs a java_package option`);
  }
  return javaPackage;
}

// Wire maps some well-known types to Kotlin types instead of messages.
const WELL_KNOWN: Readonly<Record<string, string>> = {
  "google.protobuf.Any": "com.squareup.wire.AnyMessage",
  "google.protobuf.Timestamp": "com.squareup.wire.Instant",
  "google.protobuf.Duration": "com.squareup.wire.Duration",
};

function ktClass(desc: DescMessage | DescEnum, imports: KtImports): string {
  const wellKnown = WELL_KNOWN[desc.typeName];
  if (wellKnown !== undefined) {
    return imports.add(wellKnown);
  }
  if (desc.file.name.startsWith("google/protobuf/")) {
    throw new Error(`${desc.typeName} has no Kotlin mapping`);
  }
  const [outer = desc.name, ...inner] = nestedNames(desc);
  return [imports.add(`${wirePackage(desc)}.${outer}`), ...inner].join(".");
}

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
function ktFieldType(field: DescField, imports: KtImports): string {
  if (field.fieldKind === "scalar") {
    return ktScalar(field.scalar, imports);
  }
  if (field.fieldKind === "enum") {
    return ktClass(field.enum, imports);
  }
  if (field.fieldKind === "message") {
    return ktClass(field.message, imports);
  }
  if (field.fieldKind === "list") {
    if (field.listKind === "scalar") {
      return `List<${ktScalar(field.scalar, imports)}>`;
    }
    const element = field.listKind === "enum" ? field.enum : field.message;
    return `List<${ktClass(element, imports)}>`;
  }
  throw new Error(`${field.name}: map fields are not supported`);
}

/// Whether Wire makes the field nullable.
function isNullableField(field: DescField): boolean {
  return field.fieldKind === "message" || field.proto.proto3Optional || field.oneof !== undefined;
}

function ktType(param: Param, imports: KtImports): string {
  if (param.ktType !== "") {
    for (const name of identifiers(param.ktType)) {
      const protoType = protoTypes.get(name);
      if (protoType !== undefined) {
        ktClass(protoType, imports);
      } else if (!KOTLIN_TYPES.has(name)) {
        imports.add(`${PACKAGE}.${name}`);
      }
    }
    return param.ktType;
  }
  const { field } = param;
  if (field === undefined || param.adapter !== "") {
    throw new Error(`${param.snakeName} needs kt_type`);
  }
  return ktFieldType(field, imports);
}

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

function ktValue(
  value: Value,
  field: DescField | undefined,
  scalar: ScalarType | undefined,
  imports: KtImports,
): string {
  if (value.case === "stringValue" && field?.fieldKind === "enum") {
    if (!field.enum.values.some((candidate) => candidate.name === value.value)) {
      throw new Error(`${field.name}: unknown enum value ${value.value}`);
    }
    return `${ktClass(field.enum, imports)}.${value.value}`;
  }
  if (value.case === "stringValue") {
    return ktString(value.value);
  }
  if (value.case === "boolValue") {
    return String(value.value);
  }
  return ktNumber(value.value, scalar);
}

function paramValue(param: Param, value: Value, imports: KtImports): string {
  return ktValue(value, param.field, numericScalar(param), imports);
}

function ktParamSignature(param: Param, value: Value | undefined, imports: KtImports): string {
  const name = identifier(param.tsName);
  const type = ktType(param, imports);
  if (value !== undefined) {
    return `${name}: ${type} = ${paramValue(param, value, imports)}`;
  }
  if (hasEmptyListDefault(param)) {
    return `${name}: ${type} = emptyList()`;
  }
  if (isOmittable(param)) {
    return `${name}: ${type}? = null`;
  }
  return `${name}: ${type}`;
}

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

function ktChecks(task: ParamScope, param: Param): string[] {
  if (isOmittable(param)) {
    return [];
  }
  const name = identifier(param.tsName);
  const bounds = boundsOf(task, param, "ts");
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
  return [`  require(${passes.join(" && ")}) { ${ktString(message)} }`];
}

function ktLengthCheck(param: Param): string[] {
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
  return [`  require(${passes.join(" && ")}) { ${ktString(`${param.tsName} ${requirement}`)} }`];
}

function ktTaskInput(task: Task, imports: KtImports): string[] {
  const inputClass = ktClass(task.message, imports);
  const parameters = task.params.map((param) => {
    const type = ktType(param, imports);
    return `${identifier(param.tsName)}: ${isOmittable(param) ? `${type}?` : type}`;
  });
  const fields = task.params.flatMap((param) => {
    const { field } = param;
    if (field === undefined) {
      return [];
    }
    let value = identifier(param.tsName);
    if (param.adapter !== "") {
      const names = [param, ...param.adapterArgs.map((name) => findParam(task, name))].map(
        (candidate) => identifier(candidate.tsName),
      );
      value = `${imports.add(`${PACKAGE}.${camelCase(param.adapter)}`)}(${names.join(", ")})`;
    }
    return [`${wireName(field.name)} = ${value}`];
  });
  for (const { field, value } of task.fixed) {
    fields.push(`${wireName(field.name)} = ${ktValue(value, field, undefined, imports)}`);
  }
  const validator =
    task.validator === ""
      ? []
      : [`  ${imports.add(`${PACKAGE}.${camelCase(task.validator)}`)}(taskInput)`];
  return [
    ...layout(`private fun ${taskInputName(task)}(`, parameters, `): ${inputClass} {`),
    ...task.params.flatMap((param) => ktChecks(task, param)),
    ...layout(`  val taskInput = ${inputClass}(`, fields, ")"),
    ...task.params.flatMap((param) => ktLengthCheck(param)),
    ...validator,
    "  return taskInput",
    "}",
    "",
  ];
}

function ktTaskDefaultDoc(param: Param, kind: MethodKind, imports: KtImports): string {
  const value = defaultOf(param, kind);
  return value === undefined
    ? ""
    : `Defaults to ${docValue(value, paramValue(param, value, imports))}.`;
}

function ktTaskMethod(task: Task, kind: MethodKind, imports: KtImports): string[] {
  const resultClass = ktClass(task.result, imports);
  const ordered = [
    ...task.params.filter((param) => param.tsPositional),
    ...task.params.filter((param) => !param.tsPositional),
  ];
  const parameters = [
    ...ordered.map((param) => ktParamSignature(param, defaultOf(param, kind), imports)),
    "options: TaskStartOptions = TaskStartOptions()",
  ];
  const input = `${taskInputName(task)}(${task.params.map((param) => identifier(param.tsName)).join(", ")})`;
  const docs = ktDoc(
    [
      task.doc,
      "",
      kind === "start"
        ? "Returns a handle once the server accepts the task."
        : "Streams the task's events. Cancelling the collector cancels the task, unless `options.disconnectPolicy` says otherwise.",
      "",
      ...ordered.map(
        (param) =>
          `@param ${param.tsName} ${joinDoc(param.doc, ktTaskDefaultDoc(param, kind, imports), boundsDoc(boundsOf(task, param, "ts"), "ts"))}`,
      ),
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
}

export function emitKotlinTasks(tasks: readonly Task[]): string {
  const imports = new KtImports();
  imports.add("kotlinx.coroutines.flow.Flow");
  imports.add("com.squareup.wire.Message");
  imports.add("com.squareup.wire.ProtoAdapter");
  imports.add("com.soulfiremc.grpc.generated.BotTaskEvent");
  const methods = tasks.flatMap((task) => [
    ...ktTaskMethod(task, "start", imports),
    ...ktTaskMethod(task, "run", imports),
  ]);
  const inputs = tasks.flatMap((task) => ktTaskInput(task, imports));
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
}

// RPC methods

function ktTargetFile(target: Target): string {
  return `${DIRECTORY}/${target.className}.kt`;
}

function ktParams(method: RpcMethod): Param[] {
  return method.tsRequestObject
    ? method.params.filter((param) => param.tsPositional)
    : method.params;
}

function ktReturnType(method: RpcMethod, imports: KtImports): string {
  if (method.returnsVoid) {
    return "Unit";
  }
  if (method.returnsCheck) {
    if (method.checkField === undefined) {
      throw new Error(`${method.method.name}: returns_check needs check_field`);
    }
    return ktFieldType(method.checkField, imports);
  }
  if (method.returnsField !== undefined) {
    const type = ktFieldType(method.returnsField, imports);
    return isNullableField(method.returnsField) ? `${type}?` : type;
  }
  return ktClass(method.method.output, imports);
}

/// The arguments of a check. A check on a field gets the field. A check on the
/// whole response gets its success and error fields, since Kotlin has no
/// structural types to read them from any response.
function ktCheckArguments(method: RpcMethod): string[] {
  const message = method.checkMessage === "" ? [] : [ktString(method.checkMessage)];
  if (method.checkField !== undefined) {
    return [`rpcResponse.${wireName(method.checkField.name)}`, ...message];
  }
  const fields = method.method.output.fields;
  const success = fields.find((field) => field.name === "success");
  if (success === undefined) {
    throw new Error(`${method.method.name}: ${method.check} needs a success field`);
  }
  const error = fields.find((field) => field.name === "error");
  return [
    "rpcResponse.success",
    error === undefined ? "null" : `rpcResponse.${wireName(error.name)}`,
    ...message,
  ];
}

function ktRequest(method: RpcMethod, imports: KtImports): string[] {
  const requestClass = ktClass(method.message, imports);
  const fields: string[] = [];
  for (const param of ktParams(method)) {
    if (param.field !== undefined) {
      fields.push(`${wireName(param.field.name)} = ${identifier(param.tsName)}`);
    }
  }
  for (const [field, values] of groupScope(method)) {
    const [single] = values;
    if (values.length === 1 && single !== undefined && single.nested === undefined) {
      fields.push(`${wireName(field.name)} = scopeValue(${ktString(single.source)})`);
      continue;
    }
    if (field.fieldKind !== "message") {
      throw new Error(`${method.method.name}: ${field.name} is not a message`);
    }
    const nestedClass = ktClass(field.message, imports);
    const base = method.tsRequestObject
      ? `(request.${wireName(field.name)} ?: ${nestedClass}())`
      : nestedClass;
    const nested = values.map(
      ({ nested: nestedField, source }) =>
        `${wireName(nestedField?.name ?? "")} = scopeValue(${ktString(source)})`,
    );
    fields.push(
      `${wireName(field.name)} = ${base}${method.tsRequestObject ? ".copy" : ""}(${nested.join(", ")})`,
    );
  }
  for (const { field, value } of method.fixed) {
    fields.push(`${wireName(field.name)} = ${ktValue(value, field, undefined, imports)}`);
  }
  if (method.tsRequestObject) {
    return fields.length === 0
      ? ["    val rpcRequest = request"]
      : layout("    val rpcRequest = request.copy(", fields, ")");
  }
  return layout(`    val rpcRequest = ${requestClass}(`, fields, ")");
}

function ktRpcMethod(method: RpcMethod, imports: KtImports): string[] {
  const operation = `${method.target.operation}.${method.tsName}`;
  const parameters = ktParams(method).map((param) =>
    ktParamSignature(param, param.startDefault, imports),
  );
  if (method.tsRequestObject) {
    const requestClass = ktClass(method.message, imports);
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
  const outputClass = ktClass(method.method.output, imports);
  const callArguments = [
    ktString(operation),
    ktString(path),
    "rpcRequest",
    `${outputClass}.ADAPTER`,
    ...(method.control ? ["controlHeaders()"] : []),
  ];
  const name = identifier(method.tsName);
  if (method.streaming) {
    const flow = imports.add("kotlinx.coroutines.flow.Flow");
    return [
      ...docs,
      ...layout(`  public fun ${name}(`, parameters, `): ${flow}<${outputClass}> {`),
      ...ktRequest(method, imports),
      ...layout("    return rpc.stream(", callArguments, ")"),
      "  }",
      "",
    ];
  }
  const returnType = ktReturnType(method, imports);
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
    const checkCall = `${check}(${ktCheckArguments(method).join(", ")})`;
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
  return [
    ...docs,
    ...layout(
      `  public suspend fun ${name}(`,
      parameters,
      returnType === "Unit" ? ") {" : `): ${returnType} {`,
    ),
    ...ktRequest(method, imports),
    ...body,
    "  }",
    "",
  ];
}

function emitKotlinTarget(target: Target, methods: readonly RpcMethod[]): string {
  const imports = new KtImports();
  const body = methods.flatMap((method) => ktRpcMethod(method, imports));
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
}

export function emitKotlin(
  tasks: readonly Task[],
  methods: readonly RpcMethod[],
): { name: string; content: string }[] {
  return [
    { name: KT_TASKS_FILE, content: emitKotlinTasks(tasks) },
    ...[...groupByTarget(methods)].map(([target, targetMethods]) => ({
      name: ktTargetFile(target),
      content: emitKotlinTarget(target, targetMethods),
    })),
  ];
}
