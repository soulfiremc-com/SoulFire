// Generates SDK methods that wrap one RPC each, from `sdk_method` options.

import {
  getOption,
  ScalarType,
  type DescField,
  type DescMessage,
  type DescMethod,
  type DescService,
  type FileRegistry,
} from "@bufbuild/protobuf";
import { Effect, Schema } from "effect";

import {
  camelCase,
  SdkCodegenError,
  decodeFieldBehaviors,
  decodeParamOptions,
  encodeJsonString,
  FIELD_BEHAVIOR_REQUIRED,
  FLOAT_SCALARS,
  HEADER,
  hasEmptyListDefault,
  isOmittable,
  pyDescType,
  pyDocText,
  pyFileModule,
  PyImports,
  pyParamSignature,
  pyScalar,
  pyValue,
  requireExtension,
  SdkValue,
  toParam,
  tsDoc,
  TsImports,
  tsLocalName,
  tsMessageType,
  tsModule,
  tsScalar,
  tsType,
  tsValue,
  valueOf,
  wrapPyDoc,
  type Param,
  type ParamOptions,
  type ParamScope,
  type Value,
} from "./shared.ts";

/// A hand-written SDK class whose RPC wrappers are generated into a base class.
export interface Target {
  tsFile: string;
  pyFile: string;
  className: string;
  operation: string;
  tsAdapters: string;
  pyAdapters: string;
  // Python methods of this class take a `headers` parameter.
  pyHeaders: boolean;
}

const TARGETS: Readonly<Record<string, Target>> = {
  admin: {
    tsFile: "admin.generated.ts",
    pyFile: "soulfire/_admin_generated.py",
    className: "GeneratedSoulFireAdmin",
    operation: "SoulFireAdmin",
    tsAdapters: "./rpc-adapters.js",
    pyAdapters: "._rpc_adapters",
    pyHeaders: true,
  },
  world: {
    tsFile: "world.generated.ts",
    pyFile: "soulfire/_world_generated.py",
    className: "GeneratedSoulFireWorld",
    operation: "SoulFireWorld",
    tsAdapters: "./rpc-adapters.js",
    pyAdapters: "._rpc_adapters",
    pyHeaders: false,
  },
  registry: {
    tsFile: "registry.generated.ts",
    pyFile: "soulfire/_registry_generated.py",
    className: "GeneratedSoulFireRegistry",
    operation: "SoulFireRegistry",
    tsAdapters: "./rpc-adapters.js",
    pyAdapters: "._rpc_adapters",
    pyHeaders: false,
  },
  recipes: {
    tsFile: "recipes.generated.ts",
    pyFile: "soulfire/_recipes_generated.py",
    className: "GeneratedSoulFireRecipes",
    operation: "SoulFireRecipes",
    tsAdapters: "./rpc-adapters.js",
    pyAdapters: "._rpc_adapters",
    pyHeaders: false,
  },
  protocol: {
    tsFile: "protocol.generated.ts",
    pyFile: "soulfire/_protocol_generated.py",
    className: "GeneratedSoulFireProtocol",
    operation: "SoulFireProtocol",
    tsAdapters: "./rpc-adapters.js",
    pyAdapters: "._rpc_adapters",
    pyHeaders: false,
  },
  inventory: {
    tsFile: "inventory.generated.ts",
    pyFile: "soulfire/_inventory_generated.py",
    className: "GeneratedSoulFireInventory",
    operation: "SoulFireInventory",
    tsAdapters: "./rpc-adapters.js",
    pyAdapters: "._rpc_adapters",
    pyHeaders: false,
  },
  chat: {
    tsFile: "chat.generated.ts",
    pyFile: "soulfire/_chat_generated.py",
    className: "GeneratedSoulFireChat",
    operation: "SoulFireChat",
    tsAdapters: "./rpc-adapters.js",
    pyAdapters: "._rpc_adapters",
    pyHeaders: false,
  },
  instance: {
    tsFile: "instance.generated.ts",
    pyFile: "soulfire/_instance_generated.py",
    className: "GeneratedSoulFireInstance",
    operation: "SoulFireInstance",
    tsAdapters: "./rpc-adapters.js",
    pyAdapters: "._rpc_adapters",
    pyHeaders: true,
  },
  bot: {
    tsFile: "bot.generated.ts",
    pyFile: "soulfire/_bot_generated.py",
    className: "GeneratedSoulFireBot",
    operation: "SoulFireBot",
    tsAdapters: "./rpc-adapters.js",
    pyAdapters: "._rpc_adapters",
    pyHeaders: false,
  },
};

const MethodOptions = Schema.Struct({
  target: Schema.String,
  tsName: Schema.String,
  pyName: Schema.String,
  doc: Schema.String,
  scope: Schema.Array(Schema.Struct({ field: Schema.String, source: Schema.String })),
  fixed: Schema.Array(Schema.Struct({ field: Schema.String, value: SdkValue })),
  params: Schema.Array(Schema.Unknown),
  tsRequestObject: Schema.Boolean,
  pyRequestObject: Schema.Boolean,
  requestOptional: Schema.Boolean,
  returnsField: Schema.String,
  returnsVoid: Schema.Boolean,
  check: Schema.String,
  checkField: Schema.String,
  returnsCheck: Schema.Boolean,
  control: Schema.Boolean,
  checkMessage: Schema.String,
  tsSkip: Schema.Boolean,
  pySkip: Schema.Boolean,
});

const decodeMethodOptions = Schema.decodeUnknownEffect(Schema.Array(MethodOptions));

export interface RpcMethod extends ParamScope {
  target: Target;
  service: DescService;
  method: DescMethod;
  tsName: string;
  pyName: string;
  doc: string;
  // Request fields that the class fills in. A nested entry fills one field of
  // a message field, such as scope.bot_id.
  scope: { field: DescField; nested: DescField | undefined; source: string }[];
  fixed: { field: DescField; value: Value }[];
  params: Param[];
  tsRequestObject: boolean;
  pyRequestObject: boolean;
  requestOptional: boolean;
  returnsField: DescField | undefined;
  returnsVoid: boolean;
  check: string;
  checkField: DescField | undefined;
  returnsCheck: boolean;
  control: boolean;
  checkMessage: string;
  tsSkip: boolean;
  pySkip: boolean;
  streaming: boolean;
}

// Parameters that one language leaves out.
const tsSkipped = new WeakSet<Param>();
const pySkipped = new WeakSet<Param>();

function tsParams(method: RpcMethod): Param[] {
  return method.params.filter((param) => !tsSkipped.has(param));
}

function pyParams(method: RpcMethod): Param[] {
  return method.params.filter((param) => !pySkipped.has(param));
}

const requireField = Effect.fn("requireField")(function* (message: DescMessage, name: string) {
  const field = message.fields.find((candidate) => candidate.name === name);
  if (field === undefined) {
    return yield* SdkCodegenError.make({ message: `${message.typeName}: unknown field ${name}` });
  }
  return field;
});

const optionalField = Effect.fn("optionalField")(function* (message: DescMessage, name: string) {
  return name === "" ? undefined : yield* requireField(message, name);
});

export const collectMethods = Effect.fn("collectMethods")(function* (
  files: FileRegistry,
  fileNames: readonly string[],
) {
  const methodExtension = yield* requireExtension(files, "soulfire.v1.sdk_method");
  const behaviorExtension = yield* requireExtension(files, "google.api.field_behavior");
  const collected: RpcMethod[] = [];
  for (const fileName of fileNames) {
    for (const service of files.getFile(fileName)?.services ?? []) {
      for (const method of service.methods) {
        for (const options of yield* decodeMethodOptions(getOption(method, methodExtension))) {
          const target = TARGETS[options.target];
          if (target === undefined) {
            return yield* SdkCodegenError.make({
              message: `${method.name}: unknown target ${options.target}`,
            });
          }
          const request = method.input;
          const paramOptions = yield* Effect.forEach(
            options.params,
            (value) => decodeParamOptions(value),
            { concurrency: 1 },
          );
          const scope: RpcMethod["scope"] = [];
          for (const { field, source } of options.scope) {
            const [name = "", nestedName] = field.split(".");
            const top = yield* requireField(request, name);
            if (nestedName === undefined) {
              scope.push({ field: top, nested: undefined, source });
              continue;
            }
            if (top.fieldKind !== "message") {
              return yield* SdkCodegenError.make({
                message: `${method.name}: ${name} is not a message`,
              });
            }
            scope.push({
              field: top,
              nested: yield* requireField(top.message, nestedName),
              source,
            });
          }
          const fixed: RpcMethod["fixed"] = [];
          for (const { field, value } of options.fixed) {
            const fixedValue = valueOf(value);
            if (fixedValue === undefined) {
              return yield* SdkCodegenError.make({
                message: `${method.name}: empty fixed value for ${field}`,
              });
            }
            fixed.push({ field: yield* requireField(request, field), value: fixedValue });
          }
          const filled = new Set([...scope, ...fixed].map(({ field }) => field.name));
          const params: Param[] = [];
          for (const field of request.fields) {
            if (filled.has(field.name)) {
              continue;
            }
            const fieldOptions = paramOptions.find((candidate) => candidate.name === field.name);
            const tsExposed = fieldOptions?.tsPositional === true || !options.tsRequestObject;
            const pyExposed = fieldOptions?.pyPositional === true || !options.pyRequestObject;
            if (!tsExposed && !pyExposed) {
              continue;
            }
            const behaviors = yield* decodeFieldBehaviors(getOption(field, behaviorExtension));
            const base = fieldOptions ?? emptyParamOptions;
            const required = behaviors.includes(FIELD_BEHAVIOR_REQUIRED) || base.required;
            const zero = required ? undefined : zeroValue(field);
            const param = yield* toParam(
              base.defaultValue === undefined && zero !== undefined
                ? { ...base, defaultValue: { kind: zero } }
                : base,
              field,
              required,
            );
            if (fieldOptions?.tsSkip === true) {
              tsSkipped.add(param);
            }
            if (fieldOptions?.pySkip === true) {
              pySkipped.add(param);
            }
            params.push(param);
          }
          const tsName = options.tsName === "" ? camelCase(snakeCase(method.name)) : options.tsName;
          collected.push({
            message: request,
            target,
            service,
            method,
            tsName,
            pyName: options.pyName === "" ? snakeCase(method.name) : options.pyName,
            doc: options.doc,
            scope,
            fixed,
            params,
            tsRequestObject: options.tsRequestObject,
            pyRequestObject: options.pyRequestObject,
            requestOptional: options.requestOptional,
            returnsField: yield* optionalField(method.output, options.returnsField),
            returnsVoid: options.returnsVoid,
            check: options.check,
            checkField: yield* optionalField(method.output, options.checkField),
            returnsCheck: options.returnsCheck,
            control: options.control,
            checkMessage: options.checkMessage,
            tsSkip: options.tsSkip,
            pySkip: options.pySkip,
            streaming: method.methodKind === "server_streaming",
          });
        }
      }
    }
  }
  return collected;
});

// The default of a scalar or enum field that the caller may leave out.
function zeroValue(field: DescField): Value | undefined {
  if (field.proto.proto3Optional || field.oneof !== undefined) {
    return undefined;
  }
  if (field.fieldKind === "enum") {
    const [first] = field.enum.values;
    return first === undefined ? undefined : { case: "stringValue", value: first.name };
  }
  if (field.fieldKind !== "scalar") {
    return undefined;
  }
  if (field.scalar === ScalarType.BOOL) {
    return { case: "boolValue", value: false };
  }
  if (field.scalar === ScalarType.STRING) {
    return { case: "stringValue", value: "" };
  }
  if (field.scalar === ScalarType.BYTES) {
    return undefined;
  }
  return FLOAT_SCALARS.has(field.scalar)
    ? { case: "doubleValue", value: 0 }
    : { case: "intValue", value: 0n };
}

const emptyParamOptions: ParamOptions = {
  name: "",
  tsName: "",
  pyName: "",
  tsPositional: false,
  pyPositional: false,
  minExclusive: false,
  maxExclusive: false,
  minParam: "",
  maxParam: "",
  optional: false,
  required: false,
  doc: "",
  adapter: "",
  adapterArgs: [],
  tsType: "",
  pyType: "",
  ktType: "",
};

/// Converts an RPC name such as GenerateWebDAVToken to generate_web_dav_token,
/// the way connect-python names client methods.
export function snakeCase(name: string): string {
  return name
    .replaceAll(/([a-z0-9])([A-Z])/gu, "$1_$2")
    .replaceAll(/([A-Z]+)([A-Z][a-z])/gu, "$1_$2")
    .toLowerCase();
}

export function groupByTarget(methods: readonly RpcMethod[]): Map<Target, RpcMethod[]> {
  const groups = new Map<Target, RpcMethod[]>();
  for (const method of methods) {
    groups.set(method.target, [...(groups.get(method.target) ?? []), method]);
  }
  return groups;
}

export function groupScope(method: RpcMethod): Map<DescField, RpcMethod["scope"]> {
  const groups = new Map<DescField, RpcMethod["scope"]>();
  for (const entry of method.scope) {
    groups.set(entry.field, [...(groups.get(entry.field) ?? []), entry]);
  }
  return groups;
}

export function scopeSources(methods: readonly RpcMethod[]): string[] {
  return [
    ...new Set(methods.flatMap((method) => method.scope.map(({ source }) => source))),
  ].toSorted();
}

function servicesOf(methods: readonly RpcMethod[]): DescService[] {
  return [...new Set(methods.map((method) => method.service))].toSorted((left, right) =>
    left.name.localeCompare(right.name),
  );
}

// TypeScript

function tsClientAccessor(service: DescService): string {
  return `${camelCase(snakeCase(service.name))}Client`;
}

const tsFieldType = Effect.fn("tsFieldType")(function* (field: DescField, imports: TsImports) {
  if (field.fieldKind === "scalar") {
    return tsScalar(field.scalar);
  }
  if (field.fieldKind === "enum") {
    return imports.type(tsModule(field.enum), tsLocalName(field.enum));
  }
  if (field.fieldKind === "message") {
    return imports.type(tsModule(field.message), tsLocalName(field.message));
  }
  if (field.fieldKind === "list") {
    if (field.listKind === "scalar") {
      return `${tsScalar(field.scalar)}[]`;
    }
    const element = field.listKind === "enum" ? field.enum : field.message;
    return `${imports.type(tsModule(element), tsLocalName(element))}[]`;
  }
  return yield* SdkCodegenError.make({ message: `${field.name}: map fields are not supported` });
});

const tsReturnType = Effect.fn("tsReturnType")(function* (method: RpcMethod, imports: TsImports) {
  if (method.returnsVoid) {
    return "void";
  }
  if (method.returnsCheck) {
    if (method.checkField === undefined) {
      return yield* SdkCodegenError.make({
        message: `${method.method.name}: returns_check needs check_field`,
      });
    }
    return yield* tsFieldType(method.checkField, imports);
  }
  if (method.returnsField !== undefined) {
    return yield* tsFieldType(method.returnsField, imports);
  }
  return imports.type(tsModule(method.method.output), tsLocalName(method.method.output));
});

function tsRequestType(method: RpcMethod, imports: TsImports): string {
  const omitted = [
    "$typeName",
    ...new Set(method.scope.map(({ field }) => field.localName)),
    ...method.fixed.map(({ field }) => field.localName),
    ...method.params
      .filter((param) => param.tsPositional || tsSkipped.has(param))
      .map((param) => param.field?.localName),
  ].filter((name) => name !== undefined);
  if (method.message.fields.every((field) => omitted.includes(field.localName))) {
    return "Readonly<Record<string, never>>";
  }
  return `Omit<${tsMessageType(method.message, imports)}, ${omitted.map((name) => `"${name}"`).join(" | ")}>`;
}

const tsRequestLiteral = Effect.fn("tsRequestLiteral")(function* (
  method: RpcMethod,
  imports: TsImports,
) {
  const entries: string[] = [];
  if (method.tsRequestObject) {
    entries.push("...request");
  }
  for (const param of tsParams(method)) {
    const { field } = param;
    if (field === undefined || (method.tsRequestObject && !param.tsPositional)) {
      continue;
    }
    let property =
      field.localName === param.tsName ? param.tsName : `${field.localName}: ${param.tsName}`;
    if (field.fieldKind === "list") {
      property = `${field.localName}: [...${param.tsName}]`;
    }
    entries.push(
      isOmittable(param) ? `...(${param.tsName} === undefined ? {} : { ${property} })` : property,
    );
  }
  for (const [field, values] of groupScope(method)) {
    const [single] = values;
    if (values.length === 1 && single !== undefined && single.nested === undefined) {
      entries.push(
        `${field.localName}: this.scopeValue(${yield* encodeJsonString(single.source)})`,
      );
    } else {
      const nestedValues = yield* Effect.forEach(
        values,
        ({ nested, source }) =>
          encodeJsonString(source).pipe(
            Effect.map((quoted) => `${nested?.localName ?? ""}: this.scopeValue(${quoted})`),
          ),
        { concurrency: 1 },
      );
      entries.push(`${field.localName}: { ${nestedValues.join(", ")} }`);
    }
  }
  for (const { field, value } of method.fixed) {
    entries.push(`${field.localName}: ${yield* tsValue(value, field, imports)}`);
  }
  const [only] = entries;
  if (entries.length === 1 && only === "...request") {
    return "request";
  }
  if (entries.length === 1 && only?.startsWith("...(") === true) {
    return only.slice(3);
  }
  return `{ ${entries.join(", ")} }`;
});

const TS_INFERRED_TYPES: ReadonlySet<string> = new Set(["number", "string", "boolean", "bigint"]);

const tsMethod = Effect.fn("tsMethod")(function* (method: RpcMethod, imports: TsImports) {
  const operation = `${method.target.operation}.${method.tsName}`;
  const quotedOperation = yield* encodeJsonString(operation);
  const signature: string[] = [];
  for (const param of tsParams(method)) {
    if (!param.tsPositional && method.tsRequestObject) {
      continue;
    }
    if (!param.tsPositional) {
      return yield* SdkCodegenError.make({
        message: `${method.method.name}: TypeScript needs ${param.snakeName} to be positional`,
      });
    }
    const type = yield* tsType(param, imports);
    if (param.startDefault !== undefined) {
      const value = yield* tsValue(param.startDefault, param.field, imports);
      signature.push(
        TS_INFERRED_TYPES.has(type)
          ? `${param.tsName} = ${value}`
          : `${param.tsName}: ${type} = ${value}`,
      );
    } else if (hasEmptyListDefault(param)) {
      signature.push(`${param.tsName}: ${type} = []`);
    } else if (isOmittable(param)) {
      signature.push(`${param.tsName}?: ${type}`);
    } else {
      signature.push(`${param.tsName}: ${type}`);
    }
  }
  if (method.tsRequestObject) {
    const type = tsRequestType(method, imports);
    signature.push(method.requestOptional ? `request: ${type} = {}` : `request: ${type}`);
  }
  imports.type("@connectrpc/connect", "CallOptions");
  signature.push("options?: CallOptions");

  const callOptions = method.control ? "this.controlCallOptions(options)" : "options";
  const requestLiteral = yield* tsRequestLiteral(method, imports);
  const call = `this.${tsClientAccessor(method.service)}().${method.method.localName}(${requestLiteral}, withSignal(${callOptions}, signal))`;
  imports.value("./transport.js", "withSignal");
  const docs = tsDoc(
    [
      method.doc,
      ...tsParams(method)
        .filter((param) => param.tsPositional && param.doc !== "")
        .map((param) => `@param ${param.tsName} - ${param.doc}`),
    ],
    "  ",
  );

  if (method.streaming) {
    imports.value("./transport.js", "rpcStream");
    imports.value("effect", "Stream");
    imports.value("effect", "Effect");
    const output = imports.type(tsModule(method.method.output), tsLocalName(method.method.output));
    return [
      ...docs,
      `  public ${method.tsName}(${signature.join(", ")}): Stream.Stream<${output}, SoulFireOperationError> {`,
      `    return Stream.unwrap(Effect.sync(() => rpcStream(${quotedOperation}, (signal) => ${call})));`,
      "  }",
      "",
    ];
  }

  imports.value("./transport.js", "rpc");
  const rpcCall = `rpc(${quotedOperation}, (signal) => ${call})`;
  const steps: string[] = [];
  if (method.check !== "") {
    const check = imports.value(method.target.tsAdapters, camelCase(method.check));
    imports.value("./errors.js", "operationError");
    const checked =
      method.checkField === undefined
        ? "rpcResponse"
        : `rpcResponse.${method.checkField.localName}`;
    const checkArguments =
      method.checkMessage === ""
        ? checked
        : `${checked}, ${yield* encodeJsonString(method.checkMessage)}`;
    const checkedEffect = `${check}(${checkArguments}).pipe(Effect.mapError((cause) => operationError(${quotedOperation}, cause)))`;
    steps.push(
      method.returnsCheck
        ? `Effect.flatMap((rpcResponse) => ${checkedEffect})`
        : `Effect.tap((rpcResponse) => ${checkedEffect})`,
    );
  }
  const returnsChecked = method.check !== "" && method.returnsCheck;
  if (!returnsChecked && method.returnsField !== undefined && !method.returnsVoid) {
    steps.push(`Effect.map((rpcResponse) => rpcResponse.${method.returnsField.localName})`);
  }
  if (method.returnsVoid) {
    steps.push("Effect.asVoid");
  }
  const body = steps.length === 0 ? rpcCall : `${rpcCall}.pipe(${steps.join(", ")})`;
  if (body.includes("Effect.")) {
    imports.value("effect", "Effect");
  } else {
    imports.type("effect", "Effect");
  }
  const returnType = yield* tsReturnType(method, imports);
  return [
    ...docs,
    `  public ${method.tsName}(${signature.join(", ")}): Effect.Effect<${returnType}, SoulFireOperationError> {`,
    `    return ${body};`,
    "  }",
    "",
  ];
});

const emitTypeScript = Effect.fn("emitTypeScript")(function* (
  target: Target,
  methods: readonly RpcMethod[],
) {
  const imports = new TsImports(target.tsAdapters);
  imports.type("./errors.js", "SoulFireOperationError");
  const body = (yield* Effect.forEach(methods, (method) => tsMethod(method, imports), {
    concurrency: 1,
  })).flat();
  const services = servicesOf(methods);
  imports.type("@connectrpc/connect", "Client");
  const abstracts = services.map((service) => {
    const serviceName = imports.type(tsModule(service), service.name);
    return `  protected abstract ${tsClientAccessor(service)}(): Client<typeof ${serviceName}>;`;
  });
  const sources = scopeSources(methods);
  if (sources.length > 0) {
    const quotedSources = yield* Effect.forEach(sources, (source) => encodeJsonString(source), {
      concurrency: 1,
    });
    abstracts.push(
      `  protected abstract scopeValue(source: ${quotedSources.join(" | ")}): string;`,
    );
  }
  if (methods.some((method) => method.control)) {
    abstracts.push(
      "  protected abstract controlCallOptions(options: CallOptions | undefined): CallOptions | undefined;",
    );
  }
  return [
    `// ${HEADER}`,
    "",
    imports.print(),
    "",
    ...tsDoc(
      [
        "RPC methods generated from the `sdk_method` options in the Protobuf schema.",
        "@category Generated",
      ],
      "",
    ),
    `export abstract class ${target.className} {`,
    ...abstracts,
    "",
    ...body,
    "}",
    "",
  ].join("\n");
});

// Python

function pyClientAccessor(service: DescService): string {
  return `_${snakeCase(service.name)}_client`;
}

const pyFieldType = Effect.fn("pyFieldType")(function* (field: DescField, imports: PyImports) {
  if (field.fieldKind === "scalar") {
    return pyScalar(field.scalar);
  }
  if (field.fieldKind === "enum") {
    return pyDescType(field.enum, imports);
  }
  if (field.fieldKind === "message") {
    return pyDescType(field.message, imports);
  }
  if (field.fieldKind === "list") {
    const element =
      field.listKind === "scalar"
        ? pyScalar(field.scalar)
        : pyDescType(field.listKind === "enum" ? field.enum : field.message, imports);
    return `list[${element}]`;
  }
  return yield* SdkCodegenError.make({ message: `${field.name}: map fields are not supported` });
});

const pyReturnType = Effect.fn("pyReturnType")(function* (method: RpcMethod, imports: PyImports) {
  if (method.returnsVoid) {
    return "None";
  }
  if (method.returnsCheck && method.checkField !== undefined) {
    return yield* pyFieldType(method.checkField, imports);
  }
  if (method.returnsField !== undefined) {
    return yield* pyFieldType(method.returnsField, imports);
  }
  return pyDescType(method.method.output, imports);
});

function pyFieldValue(field: DescField, name: string): string {
  return field.fieldKind === "list" ? `list(${name})` : name;
}

// Field names that Python cannot use as keyword arguments.
const PY_KEYWORDS: ReadonlySet<string> = new Set([
  "from",
  "import",
  "class",
  "def",
  "global",
  "lambda",
  "pass",
  "raise",
  "return",
  "yield",
  "in",
  "is",
  "not",
  "and",
  "or",
  "with",
  "as",
  "if",
  "else",
  "elif",
  "for",
  "while",
  "try",
  "except",
  "finally",
  "del",
  "assert",
  "break",
  "continue",
  "nonlocal",
  "async",
  "await",
]);

const pyBuildMessage = Effect.fn("pyBuildMessage")(function* (
  method: RpcMethod,
  imports: PyImports,
) {
  const requestType = pyDescType(method.message, imports);
  const lines: string[] = [];
  const assignments: { field: DescField; value: string }[] = [];
  const after: string[] = [];
  for (const param of pyParams(method)) {
    const { field } = param;
    if (field === undefined || (method.pyRequestObject && !param.pyPositional)) {
      continue;
    }
    if (isOmittable(param)) {
      after.push(
        `        if ${param.pyName} is not None:`,
        field.fieldKind === "message"
          ? `            rpc_request.${field.name}.CopyFrom(${param.pyName})`
          : `            rpc_request.${field.name} = ${param.pyName}`,
      );
    } else if (PY_KEYWORDS.has(field.name)) {
      after.push(
        `        setattr(rpc_request, ${yield* encodeJsonString(field.name)}, ${param.pyName})`,
      );
    } else {
      assignments.push({ field, value: param.pyName });
    }
  }
  for (const [field, values] of groupScope(method)) {
    const [single] = values;
    if (values.length === 1 && single !== undefined && single.nested === undefined) {
      assignments.push({
        field,
        value: `self._scope_value(${yield* encodeJsonString(single.source)})`,
      });
    } else if (field.fieldKind === "message") {
      const type = pyDescType(field.message, imports);
      const fields = yield* Effect.forEach(
        values,
        ({ nested, source }) =>
          encodeJsonString(source).pipe(
            Effect.map((quoted) => `${nested?.name ?? ""}=self._scope_value(${quoted})`),
          ),
        { concurrency: 1 },
      );
      assignments.push({
        field,
        value: [`${type}(`, ...fields.map((value) => `    ${value},`), ")"].join("\n"),
      });
    }
  }
  for (const { field, value } of method.fixed) {
    assignments.push({ field, value: yield* pyValue(value, field, imports) });
  }
  if (method.pyRequestObject) {
    if (assignments.length === 0 && after.length === 0) {
      return [
        method.requestOptional
          ? `        rpc_request = ${requestType}() if request is None else request`
          : "        rpc_request = request",
      ];
    }
    lines.push(
      `        rpc_request = ${requestType}()`,
      method.requestOptional
        ? "        if request is not None:\n            rpc_request.CopyFrom(request)"
        : "        rpc_request.CopyFrom(request)",
    );
    for (const { field, value } of assignments) {
      if (field.fieldKind === "message") {
        lines.push(
          `        rpc_request.${field.name}.CopyFrom(${value.replaceAll("\n", "\n        ")})`,
        );
      } else if (field.fieldKind === "list") {
        lines.push(`        rpc_request.${field.name}[:] = ${value}`);
      } else {
        lines.push(`        rpc_request.${field.name} = ${value}`);
      }
    }
    return [...lines, ...after];
  }
  if (assignments.length === 0) {
    return [`        rpc_request = ${requestType}()`, ...after];
  }
  return [
    `        rpc_request = ${requestType}(`,
    ...assignments.map(
      ({ field, value }) =>
        `            ${field.name}=${value.replaceAll("\n", "\n            ")},`,
    ),
    "        )",
    ...after,
  ];
});

// Lays out a `validate` call the way ruff format does.
function pyValidate(expression: string, returns: boolean): string[] {
  const call = `yield from validate(lambda: ${expression})`;
  if (!returns) {
    return `        ${call}`.length <= 100
      ? [`        ${call}`]
      : ["        yield from validate(", `            lambda: ${expression}`, "        )"];
  }
  if (`        return (${call})`.length <= 100) {
    return [`        return (${call})`];
  }
  if (`            ${call}`.length <= 100) {
    return ["        return (", `            ${call}`, "        )"];
  }
  return [
    "        return (",
    "            yield from validate(",
    `                lambda: ${expression}`,
    "            )",
    "        )",
  ];
}

const pyMethod = Effect.fn("pyMethod")(function* (method: RpcMethod, imports: PyImports) {
  const operation = yield* encodeJsonString(`${method.target.operation}.${method.pyName}`);
  const positional: string[] = [];
  const keywords: string[] = [];
  for (const param of pyParams(method)) {
    if (method.pyRequestObject && !param.pyPositional) {
      continue;
    }
    const signature = yield* pyParamSignature(param, param.startDefault, imports);
    (param.pyPositional ? positional : keywords).push(signature);
  }
  if (method.pyRequestObject) {
    const requestType = pyDescType(method.message, imports);
    positional.push(
      method.requestOptional ? `request: ${requestType} | None = None` : `request: ${requestType}`,
    );
  }
  if (method.target.pyHeaders) {
    keywords.push("headers: dict[str, str] | None = None");
  }
  keywords.push("timeout_ms: int | None = None");
  const signature = ["self", ...positional, "*", ...keywords];

  let headers = "";
  if (method.control) {
    headers = method.target.pyHeaders
      ? "self._control_headers(headers)"
      : "self._control_headers(None)";
  } else if (method.target.pyHeaders) {
    headers = "headers";
  }
  const call = [
    `lambda: self.${pyClientAccessor(method.service)}().${snakeCase(method.method.name)}(`,
    "                rpc_request,",
    ...(headers === "" ? [] : [`                headers=${headers},`]),
    "                timeout_ms=timeout_ms,",
    "            ),",
  ];
  const hasArgs = pyParams(method).some((param) => param.doc !== "");
  const summary = wrapPyDoc(`"""${pyDocText(method.doc)}`, "        ", "        ");
  const oneLine = `${summary[0] ?? ""}"""`;
  const docs =
    !hasArgs && summary.length === 1 && oneLine.length <= 100
      ? [oneLine]
      : [
          ...summary,
          ...(hasArgs
            ? [
                "",
                "        Args:",
                ...pyParams(method)
                  .filter((param) => param.doc !== "")
                  .flatMap((param) =>
                    wrapPyDoc(
                      `${param.pyName}: ${pyDocText(param.doc)}`,
                      "            ",
                      "                ",
                    ),
                  ),
              ]
            : []),
          '        """',
        ];
  const header = [`    def ${method.pyName}(`, ...signature.map((part) => `        ${part},`)];
  const build = yield* pyBuildMessage(method, imports);

  if (method.streaming) {
    imports.add(".transport", "rpc_stream");
    imports.add(".streams", "Stream");
    return [
      ...header,
      `    ) -> Stream[${pyDescType(method.method.output, imports)}, SoulFireOperationError]:`,
      ...docs,
      ...build,
      "        return rpc_stream(",
      `            ${operation},`,
      `            ${call[0] ?? ""}`,
      ...call.slice(1),
      "        )",
      "",
    ];
  }

  imports.add(".transport", "rpc");
  imports.add("effect_py", "EffectGen");
  imports.add("effect_py", "fn");
  const rpcLines = [
    `        rpc_response = yield from rpc(`,
    `            ${operation},`,
    `            ${call[0] ?? ""}`,
    ...call.slice(1),
    "        )",
  ];
  const result: string[] = [];
  if (method.check !== "") {
    imports.add(".transport", "validate");
    const check = imports.add(method.target.pyAdapters, method.check);
    const checked =
      method.checkField === undefined ? "rpc_response" : `rpc_response.${method.checkField.name}`;
    const checkArguments =
      method.checkMessage === ""
        ? checked
        : `${checked}, ${yield* encodeJsonString(method.checkMessage)}`;
    result.push(...pyValidate(`${check}(${checkArguments})`, method.returnsCheck));
  }
  if (!method.returnsVoid && !method.returnsCheck) {
    result.push(
      method.returnsField === undefined
        ? "        return rpc_response"
        : `        return ${pyFieldValue(method.returnsField, `rpc_response.${method.returnsField.name}`)}`,
    );
  }
  if (method.returnsVoid && method.check === "") {
    rpcLines[0] = "        yield from rpc(";
  }
  const returnType = yield* pyReturnType(method, imports);
  return [
    `    @fn(${operation})`,
    ...header,
    `    ) -> EffectGen[${returnType}, SoulFireOperationError]:`,
    ...docs,
    ...build,
    ...rpcLines,
    ...result,
    "",
  ];
});

const emitPython = Effect.fn("emitPython")(function* (
  target: Target,
  methods: readonly RpcMethod[],
) {
  const imports = new PyImports(target.pyAdapters);
  imports.add(".errors", "SoulFireOperationError");
  const body = (yield* Effect.forEach(methods, (method) => pyMethod(method, imports), {
    concurrency: 1,
  })).flat();
  const abstracts: string[] = [];
  for (const service of servicesOf(methods)) {
    const client = imports.add(
      `${pyFileModule(service.file.name)}_connect`,
      `${service.name}Client`,
    );
    abstracts.push(
      `    def ${pyClientAccessor(service)}(self) -> ${client}:`,
      "        raise NotImplementedError",
      "",
    );
  }
  if (scopeSources(methods).length > 0) {
    abstracts.push(
      "    def _scope_value(self, source: str) -> str:",
      "        raise NotImplementedError",
      "",
    );
  }
  if (methods.some((method) => method.control)) {
    abstracts.push(
      "    def _control_headers(self, headers: dict[str, str] | None) -> dict[str, str] | None:",
      "        raise NotImplementedError",
      "",
    );
  }
  return [
    `# ${HEADER}`,
    "",
    "from __future__ import annotations",
    "",
    imports.print(),
    "",
    "",
    `class ${target.className}:`,
    '    """RPC methods generated from the ``sdk_method`` options in the Protobuf schema."""',
    "",
    ...abstracts,
    ...body.slice(0, -1),
    "",
  ].join("\n");
});

export const emitMethodFiles = Effect.fn("emitMethodFiles")(function* (
  methods: readonly RpcMethod[],
  language: "typescript" | "python",
) {
  const included = methods.filter((method) =>
    language === "typescript" ? !method.tsSkip : !method.pySkip,
  );
  return yield* Effect.forEach(
    groupByTarget(included),
    ([target, targetMethods]) =>
      language === "typescript"
        ? emitTypeScript(target, targetMethods).pipe(
            Effect.map((content) => ({ name: target.tsFile, content })),
          )
        : emitPython(target, targetMethods).pipe(
            Effect.map((content) => ({ name: target.pyFile, content })),
          ),
    { concurrency: 1 },
  );
});
