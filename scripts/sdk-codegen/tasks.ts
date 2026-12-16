// Generates the task methods of SoulFireTasks from `sdk_task` options.

import { getOption, type DescField, type DescMessage, type FileRegistry } from "@bufbuild/protobuf";
import { Effect, Schema } from "effect";

import {
  SdkCodegenError,
  FIELD_BEHAVIOR_REQUIRED,
  HEADER,
  type Language,
  type MethodKind,
  type Param,
  ParamOptions,
  PyImports,
  SdkValue,
  TS_BUILT_IN_TYPES,
  TsImports,
  type Value,
  boundsDoc,
  boundsOf,
  camelCase,
  decodeFieldBehaviors,
  decodeParamOptions,
  defaultOf,
  docValue,
  findParam,
  hasEmptyListDefault,
  isList,
  isOmittable,
  joinDoc,
  lengthRequirement,
  pascalCase,
  pyDescType,
  pyDocText,
  pyParamSignature,
  pyRaiseIf,
  pyRangeCheck,
  pyType,
  pyValue,
  requireExtension,
  toParam,
  tsCheck,
  tsChecks,
  tsDoc,
  tsMessageType,
  tsNumber,
  tsParamDoc,
  tsSchema,
  tsType,
  tsValue,
  valueOf,
  wrapPyDoc,
} from "./shared.ts";

export const TS_FILE = "tasks.generated.ts";
export const PY_FILE = "soulfire/_tasks_generated.py";
const TaskOptions = Schema.Struct({
  method: Schema.String,
  result: Schema.String,
  doc: Schema.String,
  extraParams: Schema.Array(ParamOptions),
  tsOptions: Schema.String,
  omit: Schema.Array(Schema.String),
  fixed: Schema.Array(Schema.Struct({ field: Schema.String, value: SdkValue })),
  validator: Schema.String,
});

const decodeTaskOptions = Schema.decodeUnknownEffect(Schema.Array(TaskOptions));
export interface Task {
  message: DescMessage;
  result: DescMessage;
  method: string;
  doc: string;
  params: Param[];
  fixed: { field: DescField; value: Value }[];
  validator: string;
  tsOptions: string;
}

export const collectTasks = Effect.fn("collectTasks")(function* (
  files: FileRegistry,
  fileNames: readonly string[],
) {
  const taskExtension = yield* requireExtension(files, "soulfire.v1.sdk_task");
  const paramExtension = yield* requireExtension(files, "soulfire.v1.sdk_param");
  const behaviorExtension = yield* requireExtension(files, "google.api.field_behavior");
  const collected: Task[] = [];
  for (const fileName of fileNames) {
    for (const message of files.getFile(fileName)?.messages ?? []) {
      for (const options of yield* decodeTaskOptions(getOption(message, taskExtension))) {
        const result = files.getMessage(`${message.file.proto.package}.${options.result}`);
        if (result === undefined) {
          return yield* SdkCodegenError.make({
            message: `${message.typeName}: unknown result ${options.result}`,
          });
        }
        const params: Param[] = [];
        for (const field of message.fields) {
          if (options.omit.includes(field.name)) {
            continue;
          }
          const paramOptions = yield* decodeParamOptions(getOption(field, paramExtension));
          const behaviors = yield* decodeFieldBehaviors(getOption(field, behaviorExtension));
          const fieldParam = yield* toParam(
            paramOptions,
            field,
            behaviors.includes(FIELD_BEHAVIOR_REQUIRED),
          );
          params.push(fieldParam);
          for (const argument of paramOptions.adapterArgs) {
            const extra = options.extraParams.find((candidate) => candidate.name === argument);
            if (extra !== undefined && !params.some((param) => param.snakeName === argument)) {
              const extraParam = yield* toParam(extra, undefined, false);
              params.push(extraParam);
            }
          }
        }
        const fixed: Task["fixed"] = [];
        for (const { field: name, value } of options.fixed) {
          const field = message.fields.find((candidate) => candidate.name === name);
          const fixedValue = valueOf(value);
          if (field === undefined || fixedValue === undefined) {
            return yield* SdkCodegenError.make({
              message: `${message.typeName}: bad fixed value for ${name}`,
            });
          }
          fixed.push({ field, value: fixedValue });
        }
        const task: Task = {
          message,
          result,
          method: options.method,
          doc: options.doc,
          params: params.filter(
            (param) => !fixed.some(({ field }) => field.name === param.field?.name),
          ),
          fixed,
          validator: options.validator,
          tsOptions:
            options.tsOptions === ""
              ? `${pascalCase(options.method)}TaskOptions`
              : options.tsOptions,
        };
        for (const param of task.params) {
          for (const name of [...param.adapterArgs, param.minParam, param.maxParam]) {
            if (name !== "") {
              yield* findParam(task, name);
            }
          }
        }
        collected.push(task);
      }
    }
  }
  return collected;
});

function runMethodName(task: Task, language: Language): string {
  return language === "ts" ? `run${pascalCase(task.method)}` : `run_${task.method}`;
}

function startMethodName(task: Task, language: Language): string {
  return language === "ts" ? camelCase(task.method) : task.method;
}

const tsDefaultDoc = Effect.fn("tsDefaultDoc")(function* (
  param: Param,
  tasks: readonly Task[],
  imports: TsImports,
) {
  if (param.startDefault === undefined || param.runDefault === undefined) {
    return "";
  }
  const startLiteral = yield* tsValue(param.startDefault, param.field, imports);
  const start = docValue(param.startDefault, startLiteral);
  const runLiteral = yield* tsValue(param.runDefault, param.field, imports);
  const run = docValue(param.runDefault, runLiteral);
  if (start === run) {
    return `Defaults to ${start}.`;
  }
  const runNames = tasks.map((task) => `\`${runMethodName(task, "ts")}\``).join(" and ");
  return `Defaults to ${start}, or ${run} for ${runNames}.`;
});

const tsOptionsInterface = Effect.fn("tsOptionsInterface")(function* (
  tasks: readonly Task[],
  imports: TsImports,
) {
  const [task] = tasks;
  if (task === undefined) {
    return [];
  }
  const names = (candidate: Task): string =>
    candidate.params
      .filter((param) => !param.tsPositional)
      .map((param) => param.tsName)
      .join(",");
  if (tasks.some((candidate) => names(candidate) !== names(task))) {
    return yield* SdkCodegenError.make({
      message: `${task.tsOptions}: methods that share it need the same options`,
    });
  }
  const members: string[] = [];
  for (const param of task.params) {
    if (!param.tsPositional) {
      const defaultDoc = yield* tsDefaultDoc(param, tasks, imports);
      const doc = yield* tsParamDoc(task, param, defaultDoc);
      const type = yield* tsType(param, imports);
      members.push(
        ...tsDoc([doc], "  "),
        `  ${param.tsName}${param.required ? "" : "?"}: ${type};`,
      );
    }
  }
  const methodNames = tasks.flatMap((candidate) => [
    `\`${startMethodName(candidate, "ts")}\``,
    `\`${runMethodName(candidate, "ts")}\``,
  ]);
  return [
    ...tsDoc([`Options for ${methodNames.join(", ")}.`, "@category Tasks"], ""),
    `export interface ${task.tsOptions} extends TaskStartOptions {`,
    ...members,
    "}",
    "",
  ];
});

const tsInputEntry = Effect.fn("tsInputEntry")(function* (
  task: Task,
  param: Param,
  imports: TsImports,
) {
  const { field } = param;
  if (field === undefined) {
    return undefined;
  }
  const key = field.localName;
  let value = param.tsName;
  if (param.adapter !== "") {
    const adapter = imports.value(imports.adapters, camelCase(param.adapter));
    const adapterArgs = yield* Effect.forEach(param.adapterArgs, (name) => findParam(task, name), {
      concurrency: 1,
    });
    const argumentNames = [param.tsName, ...adapterArgs.map((argument) => argument.tsName)];
    value = `yield* ${adapter}(${argumentNames.join(", ")})`;
  } else if (isList(param)) {
    value = `[...${param.tsName}]`;
  }
  if (field.oneof !== undefined) {
    return `${field.oneof.localName}: { case: "${key}" as const, value: ${value} },`;
  }
  const property = key === value ? key : `${key}: ${value}`;
  if (isOmittable(param) && param.adapter === "") {
    return `...(${param.tsName} === undefined ? {} : { ${property} }),`;
  }
  return `${property},`;
});

function tsBuilderName(task: Task): string {
  return `${camelCase(task.method)}TaskInput`;
}

const tsBuilder = Effect.fn("tsBuilder")(function* (task: Task, imports: TsImports) {
  const inputType = tsMessageType(task.message, imports);
  const members = yield* Effect.forEach(
    task.params,
    (param) =>
      tsType(param, imports).pipe(
        Effect.map(
          (type) => `  ${param.tsName}: ${isOmittable(param) ? `${type} | undefined` : type};`,
        ),
      ),
    { concurrency: 1 },
  );
  const entries = yield* Effect.forEach(
    task.params,
    (param) => tsInputEntry(task, param, imports),
    {
      concurrency: 1,
    },
  );
  const fixedEntries = yield* Effect.forEach(
    task.fixed,
    ({ field, value }) =>
      tsValue(value, field, imports).pipe(
        Effect.map((literal) => `${field.localName}: ${literal},`),
      ),
    { concurrency: 1 },
  );
  const input = [...entries, ...fixedEntries].filter((entry) => entry !== undefined);
  const lengthChecks: string[] = [];
  for (const param of task.params) {
    const requirement = lengthRequirement(param);
    const { field } = param;
    if (requirement === undefined || field === undefined) {
      continue;
    }
    const length = `taskInput.${field.localName}.length`;
    let minimumFailure = `${length} < ${tsNumber(param.minLength ?? 0)}`;
    if (param.minLength === 1) {
      minimumFailure = `${length} === 0`;
    }
    const failures = [
      ...(param.minLength === undefined ? [] : [minimumFailure]),
      ...(param.maxLength === undefined ? [] : [`${length} > ${tsNumber(param.maxLength)}`]),
    ];
    lengthChecks.push(...(yield* tsCheck(failures.join(" || "), `${param.tsName} ${requirement}`)));
  }
  const validator =
    task.validator === ""
      ? []
      : [`  yield* ${imports.value(imports.adapters, camelCase(task.validator))}(taskInput);`];
  const checks = yield* Effect.forEach(task.params, (param) => tsChecks(task, param, imports), {
    concurrency: 1,
  });
  return [
    `function ${tsBuilderName(task)}(params: {`,
    ...members,
    `}): Effect.Effect<${inputType}, TaskInputError> {`,
    checks.flat().length > 0 ||
    lengthChecks.length > 0 ||
    validator.length > 0 ||
    input.some((entry) => entry.includes("yield*"))
      ? "  return Effect.gen(function* () {"
      : "  return Effect.sync(() => {",
    `  const { ${task.params.map((param) => param.tsName).join(", ")} } = params;`,
    ...checks.flat(),
    "  const taskInput = {",
    ...input.map((line) => `    ${line}`),
    "  };",
    ...lengthChecks,
    ...validator,
    "  return taskInput;",
    "  });",
    "}",
    "",
  ];
});

const tsMethod = Effect.fn("tsMethod")(function* (
  task: Task,
  kind: MethodKind,
  imports: TsImports,
) {
  const methodName = kind === "start" ? startMethodName(task, "ts") : runMethodName(task, "ts");
  const inputSchema = tsSchema(task.message, imports, true);
  const resultSchema = tsSchema(task.result, imports, true);
  const positional = task.params.filter((param) => param.tsPositional);

  const positionalSignature = yield* Effect.forEach(
    positional,
    (param) =>
      Effect.gen(function* () {
        const value = defaultOf(param, kind);
        const type = yield* tsType(param, imports);
        if (value !== undefined) {
          const literal = yield* tsValue(value, param.field, imports);
          return TS_BUILT_IN_TYPES.has(type)
            ? `${param.tsName} = ${literal}`
            : `${param.tsName}: ${type} = ${literal}`;
        }
        if (hasEmptyListDefault(param)) {
          return `${param.tsName}: ${type} = []`;
        }
        if (isOmittable(param)) {
          return yield* SdkCodegenError.make({
            message: `${param.tsName}: a positional parameter needs a default`,
          });
        }
        return `${param.tsName}: ${type}`;
      }),
    { concurrency: 1 },
  );
  const signature = [...positionalSignature, `options: ${task.tsOptions} = {}`];
  const destructured = yield* Effect.forEach(
    task.params.filter((param) => !param.tsPositional),
    (param) => {
      const value = defaultOf(param, kind);
      if (value !== undefined) {
        return tsValue(value, param.field, imports).pipe(
          Effect.map((literal) => `${param.tsName} = ${literal}`),
        );
      }
      return Effect.succeed(hasEmptyListDefault(param) ? `${param.tsName} = []` : param.tsName);
    },
    { concurrency: 1 },
  );
  const destructure =
    destructured.length === 0
      ? "const taskOptions = options;"
      : `const { ${[...destructured, "...taskOptions"].join(", ")} } = options;`;
  const buildInput = [
    `${tsBuilderName(task)}({ ${task.params.map((param) => param.tsName).join(", ")} }).pipe(`,
    `  Effect.mapError((cause) => operationError("SoulFireTasks.${methodName}", cause)),`,
    ")",
  ];
  const positionalDocs = yield* Effect.forEach(
    positional,
    (param) =>
      Effect.gen(function* () {
        const value = defaultOf(param, kind);
        const rendered =
          value === undefined ? undefined : yield* tsValue(value, param.field, imports);
        const defaultDoc =
          value === undefined || rendered === undefined
            ? ""
            : `Defaults to ${docValue(value, rendered)}.`;
        return `@param ${param.tsName} - ${yield* tsParamDoc(task, param, defaultDoc)}`;
      }),
    { concurrency: 1 },
  );
  const docLines = [
    task.doc,
    kind === "start"
      ? "Returns a handle once the server accepts the task."
      : "Streams the task's events. Closing the stream cancels the task, unless `disconnectPolicy` says otherwise.",
    ...positionalDocs,
    "@param options - Task settings, scheduling, and request options.",
  ];

  if (kind === "start") {
    return [
      ...tsDoc(docLines, "  "),
      `  public ${methodName}(${signature.join(", ")}): Effect.Effect<SoulFireTask<typeof ${resultSchema}>, SoulFireOperationError> {`,
      "    return Effect.suspend(() => {",
      `      ${destructure}`,
      "      return Effect.flatMap(",
      ...buildInput.map((line) => `        ${line}`),
      "        ,",
      `        (taskInput) => this.start(${inputSchema}, taskInput, ${resultSchema}, taskOptions),`,
      "      );",
      "    });",
      "  }",
      "",
    ];
  }
  return [
    ...tsDoc(docLines, "  "),
    `  public ${methodName}(${signature.join(", ")}): Stream.Stream<BotTaskEvent, SoulFireOperationError> {`,
    "    return Stream.unwrap(",
    "      Effect.suspend(() => {",
    `        ${destructure}`,
    `        return Effect.mapBoth(${tsBuilderName(task)}({ ${task.params.map((param) => param.tsName).join(", ")} }), {`,
    `          onFailure: (cause) => operationError("SoulFireTasks.${methodName}", cause),`,
    `          onSuccess: (taskInput) => this.run(${inputSchema}, taskInput, taskOptions),`,
    "        });",
    "      }),",
    "    );",
    "  }",
    "",
  ];
});

export const emitTypeScript = Effect.fn("emitTypeScript")(function* (taskList: readonly Task[]) {
  const imports = new TsImports("./task-adapters.js");
  imports.value("effect", "Effect");
  imports.value("effect", "Stream");
  imports.value("./errors.js", "operationError");
  imports.value("./errors.js", "TaskInputError");
  imports.type("@bufbuild/protobuf", "DescMessage");
  imports.type("@bufbuild/protobuf", "MessageInitShape");
  imports.type("./errors.js", "SoulFireOperationError");
  imports.type("./tasks.js", "SoulFireTask");
  imports.type("./tasks.js", "TaskStartOptions");
  imports.type("./generated/soulfire/task_pb.js", "BotTaskEvent");

  const groups = new Map<string, Task[]>();
  for (const task of taskList) {
    groups.set(task.tsOptions, [...(groups.get(task.tsOptions) ?? []), task]);
  }
  const interfaces = (yield* Effect.forEach(
    groups.values(),
    (tasks) => tsOptionsInterface(tasks, imports),
    { concurrency: 1 },
  )).flat();
  const methods: string[] = [];
  for (const task of taskList) {
    methods.push(
      ...(yield* tsMethod(task, "start", imports)),
      ...(yield* tsMethod(task, "run", imports)),
    );
  }
  const builders = (yield* Effect.forEach(taskList, (task) => tsBuilder(task, imports), {
    concurrency: 1,
  })).flat();

  return [
    `// ${HEADER}`,
    "",
    imports.print(),
    "",
    ...interfaces,
    ...tsDoc(
      [
        "Task methods generated from the `sdk_task` options in the Protobuf schema.",
        "Use them through {@link SoulFireTasks}.",
        "@category Tasks",
      ],
      "",
    ),
    "export abstract class GeneratedSoulFireTasks {",
    "  public abstract start<Input extends DescMessage, Result extends DescMessage | undefined = undefined>(",
    "    inputSchema: Input,",
    "    input: MessageInitShape<Input>,",
    "    resultSchema?: Result,",
    "    options?: TaskStartOptions,",
    "  ): Effect.Effect<SoulFireTask<Result>, SoulFireOperationError>;",
    "",
    "  public abstract run<Input extends DescMessage>(",
    "    inputSchema: Input,",
    "    input: MessageInitShape<Input>,",
    "    options?: TaskStartOptions,",
    "  ): Stream.Stream<BotTaskEvent, SoulFireOperationError>;",
    "",
    ...methods,
    "}",
    "",
    ...builders,
  ].join("\n");
});

// Python

const PY_START_OPTIONS = [
  ["conflict_policy", "BotTaskConflictPolicy", "BOT_TASK_CONFLICT_POLICY_UNSPECIFIED"],
  ["reconnect_policy", "BotTaskReconnectPolicy", "BOT_TASK_RECONNECT_POLICY_UNSPECIFIED"],
  ["priority", "BotTaskPriority", "BOT_TASK_PRIORITY_UNSPECIFIED"],
  ["deadline", "datetime | None", "None"],
  ["idempotency_key", "str | None", "None"],
  ["headers", "dict[str, str] | None", "None"],
  ["timeout_ms", "int | None", "None"],
] as const;

type PyOption = (typeof PY_START_OPTIONS)[number];

const PY_RUN_OPTIONS: readonly PyOption[] = PY_START_OPTIONS.filter(
  ([name]) => name !== "conflict_policy" && name !== "priority",
);

const pyMethod = Effect.fn("pyMethod")(function* (
  task: Task,
  kind: MethodKind,
  imports: PyImports,
) {
  const positional = task.params.filter((param) => param.pyPositional);
  const keywords = task.params.filter((param) => !param.pyPositional);
  const extraOptions = kind === "start" ? PY_START_OPTIONS : PY_RUN_OPTIONS;
  const resultType = pyDescType(task.result, imports);
  const positionalSignature = yield* Effect.forEach(
    positional,
    (param) => pyParamSignature(param, defaultOf(param, kind), imports),
    { concurrency: 1 },
  );
  const keywordSignature = yield* Effect.forEach(
    keywords,
    (param) => pyParamSignature(param, defaultOf(param, kind), imports),
    { concurrency: 1 },
  );
  const signature = [
    "self",
    ...positionalSignature,
    "*",
    ...keywordSignature,
    ...extraOptions.map(([name, type, value]) => `${name}: ${type} = ${value}`),
  ];
  const forwarded = extraOptions.map(([name]) => `${name}=${name}`);
  const argumentDocs = yield* Effect.forEach(
    task.params,
    (param) =>
      Effect.gen(function* () {
        const value = defaultOf(param, kind);
        const rendered =
          value === undefined ? undefined : yield* pyValue(value, param.field, imports);
        const bounds = yield* boundsOf(task, param, "py");
        const text = joinDoc(
          pyDocText(param.doc),
          value === undefined || rendered === undefined
            ? ""
            : `Defaults to ${docValue(value, rendered)}.`,
          boundsDoc(bounds, "py"),
        );
        return wrapPyDoc(`${param.pyName}: ${text}`, "            ", "                ");
      }),
    { concurrency: 1 },
  );
  const docLines = [
    ...wrapPyDoc(`"""${pyDocText(task.doc)}`, "        ", "        "),
    "",
    ...(kind === "start"
      ? ["        Returns a handle once the server accepts the task."]
      : [
          "        Streams the task's events. Closing the stream cancels the task, unless",
          "        ``disconnect_policy`` says otherwise.",
        ]),
    "        Scheduling and request options have the same meaning as for ``start``.",
    "",
    "        Args:",
    ...argumentDocs.flat(),
    '        """',
  ];
  const header = [
    `    def ${kind === "start" ? task.method : `run_${task.method}`}(`,
    ...signature.map((part) => `        ${part},`),
  ];
  const buildInput = [
    "validate(",
    `            lambda: _${task.method}_task(`,
    ...task.params.map((param) => `                ${param.pyName}=${param.pyName},`),
    "            )",
    "        )",
  ];
  if (kind === "run") {
    return [
      ...header,
      "    ) -> Stream[BotTaskEvent, SoulFireOperationError]:",
      ...docLines,
      `        task_input = ${buildInput[0] ?? ""}`,
      ...buildInput.slice(1),
      "        return Stream.unwrap(",
      "            task_input.map(",
      "                lambda value: self.run(",
      "                    value,",
      ...forwarded.map((argument) => `                    ${argument},`),
      "                )",
      "            )",
      "        )",
      "",
    ];
  }
  return [
    `    @fn("SoulFireTasks.${task.method}")`,
    ...header,
    `    ) -> EffectGen[SoulFireTask[${resultType}], SoulFireOperationError]:`,
    ...docLines,
    `        task_input = yield from ${buildInput[0] ?? ""}`,
    ...buildInput.slice(1),
    "        return (",
    "            yield from self.start(",
    "                task_input,",
    `                ${resultType},`,
    ...forwarded.map((argument) => `                ${argument},`),
    "            )",
    "        )",
    "",
  ];
});

const pyBuilder = Effect.fn("pyBuilder")(function* (task: Task, imports: PyImports) {
  const inputType = pyDescType(task.message, imports);
  const signature = yield* Effect.forEach(
    task.params,
    (param) =>
      pyType(param, imports).pipe(
        Effect.map((type) =>
          isOmittable(param) ? `${param.pyName}: ${type} | None` : `${param.pyName}: ${type}`,
        ),
      ),
    { concurrency: 1 },
  );
  const checks = (yield* Effect.forEach(
    task.params,
    (param) => pyRangeCheck(task, param, imports),
    { concurrency: 1 },
  )).flat();
  const constructorArguments: string[] = [];
  const after: string[] = [];
  for (const param of task.params) {
    const { field } = param;
    if (field === undefined) {
      continue;
    }
    if (param.adapter !== "") {
      const adapter = imports.add(imports.adapters, param.adapter);
      const adapterArgs = yield* Effect.forEach(
        param.adapterArgs,
        (name) => findParam(task, name),
        { concurrency: 1 },
      );
      const argumentNames = [param.pyName, ...adapterArgs.map((argument) => argument.pyName)];
      constructorArguments.push(`${field.name}=${adapter}(${argumentNames.join(", ")})`);
    } else if (isList(param)) {
      constructorArguments.push(`${field.name}=tuple(${param.pyName})`);
    } else if (isOmittable(param)) {
      after.push(
        `    if ${param.pyName} is not None:`,
        field.fieldKind === "message"
          ? `        task.${field.name}.CopyFrom(${param.pyName})`
          : `        task.${field.name} = ${param.pyName}`,
      );
    } else {
      constructorArguments.push(`${field.name}=${param.pyName}`);
    }
  }
  for (const { field, value } of task.fixed) {
    constructorArguments.push(`${field.name}=${yield* pyValue(value, field, imports)}`);
  }
  const lengthChecks: string[] = [];
  for (const param of task.params) {
    const requirement = lengthRequirement(param);
    const { field } = param;
    if (requirement === undefined || field === undefined) {
      continue;
    }
    const length = `len(task.${field.name})`;
    const { minLength, maxLength } = param;
    let failure = `${length} < ${minLength ?? 0}`;
    if (minLength !== undefined && maxLength !== undefined) {
      failure = `not ${minLength} <= ${length} <= ${maxLength}`;
    } else if (minLength === undefined) {
      failure = `${length} > ${maxLength ?? 0}`;
    }
    lengthChecks.push(...(yield* pyRaiseIf([failure], `${param.pyName} ${requirement}`, "    ")));
  }
  const validator =
    task.validator === "" ? [] : [`    ${imports.add(imports.adapters, task.validator)}(task)`];
  return [
    "",
    "",
    `def _${task.method}_task(`,
    "    *,",
    ...signature.map((part) => `    ${part},`),
    `) -> ${inputType}:`,
    ...checks,
    `    task = ${inputType}(`,
    ...constructorArguments.map((argument) => `        ${argument},`),
    "    )",
    ...after,
    ...lengthChecks,
    ...validator,
    "    return task",
  ];
});

function pyOptionLines(options: readonly PyOption[]): string[] {
  return options.map(([name, type, value]) => `        ${name}: ${type} = ${value},`);
}

export const emitPython = Effect.fn("emitPython")(function* (taskList: readonly Task[]) {
  const imports = new PyImports("._task_adapters");
  imports.add("typing", "TYPE_CHECKING");
  imports.add("datetime", "datetime");
  imports.add("effect_py", "Effect");
  imports.add("effect_py", "EffectGen");
  imports.add("effect_py", "fn");
  imports.add("google.protobuf.message", "Message");
  imports.add(".errors", "SoulFireOperationError");
  imports.add(".streams", "Stream");
  imports.add(".transport", "validate");
  imports.add(".task_pb2", "BotTaskEvent");
  for (const [, type, value] of PY_START_OPTIONS) {
    if (type.startsWith("BotTask")) {
      imports.add(".task_pb2", type);
      imports.add(".task_pb2", value);
    }
  }

  const methods: string[] = [];
  for (const task of taskList) {
    methods.push(
      ...(yield* pyMethod(task, "run", imports)),
      ...(yield* pyMethod(task, "start", imports)),
    );
  }
  const builders = (yield* Effect.forEach(taskList, (task) => pyBuilder(task, imports), {
    concurrency: 1,
  })).flat();

  return [
    `# ${HEADER}`,
    "",
    "from __future__ import annotations",
    "",
    imports.print(),
    "",
    "if TYPE_CHECKING:",
    "    from .tasks import SoulFireTask",
    "",
    "",
    "class GeneratedSoulFireTasks:",
    '    """Task methods generated from the ``sdk_task`` options in the Protobuf schema.',
    "",
    "    Use them through :class:`soulfire.tasks.SoulFireTasks`.",
    '    """',
    "",
    "    def start[ResultT: Message](",
    "        self,",
    "        task_input: Message,",
    "        result_type: type[ResultT],",
    "        *,",
    ...pyOptionLines(PY_START_OPTIONS),
    "    ) -> Effect[SoulFireTask[ResultT], SoulFireOperationError]:",
    "        raise NotImplementedError",
    "",
    "    def run(",
    "        self,",
    "        task_input: Message,",
    "        *,",
    ...pyOptionLines(PY_RUN_OPTIONS),
    "    ) -> Stream[BotTaskEvent, SoulFireOperationError]:",
    "        raise NotImplementedError",
    "",
    ...methods.slice(0, -1),
    ...builders,
    "",
  ].join("\n");
});
