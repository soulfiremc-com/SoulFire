// Generates the task methods of SoulFireTasks from `sdk_task` options.

import { getOption, type DescField, type DescMessage, type FileRegistry } from "@bufbuild/protobuf";
import { Schema } from "effect";

import {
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

const decodeTaskOptions = Schema.decodeUnknownSync(Schema.Array(TaskOptions));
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

export function collectTasks(files: FileRegistry, fileNames: readonly string[]): Task[] {
  const taskExtension = requireExtension(files, "soulfire.v1.sdk_task");
  const paramExtension = requireExtension(files, "soulfire.v1.sdk_param");
  const behaviorExtension = requireExtension(files, "google.api.field_behavior");
  const collected: Task[] = [];
  for (const fileName of fileNames) {
    for (const message of files.getFile(fileName)?.messages ?? []) {
      for (const options of decodeTaskOptions(getOption(message, taskExtension))) {
        const result = files.getMessage(`${message.file.proto.package}.${options.result}`);
        if (result === undefined) {
          throw new Error(`${message.typeName}: unknown result ${options.result}`);
        }
        const params: Param[] = [];
        for (const field of message.fields) {
          if (options.omit.includes(field.name)) {
            continue;
          }
          const paramOptions = decodeParamOptions(getOption(field, paramExtension));
          const behaviors = decodeFieldBehaviors(getOption(field, behaviorExtension));
          params.push(toParam(paramOptions, field, behaviors.includes(FIELD_BEHAVIOR_REQUIRED)));
          for (const argument of paramOptions.adapterArgs) {
            const extra = options.extraParams.find((candidate) => candidate.name === argument);
            if (extra !== undefined && !params.some((param) => param.snakeName === argument)) {
              params.push(toParam(extra, undefined, false));
            }
          }
        }
        const fixed = options.fixed.map(({ field: name, value }) => {
          const field = message.fields.find((candidate) => candidate.name === name);
          const fixedValue = valueOf(value);
          if (field === undefined || fixedValue === undefined) {
            throw new Error(`${message.typeName}: bad fixed value for ${name}`);
          }
          return { field, value: fixedValue };
        });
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
              findParam(task, name);
            }
          }
        }
        collected.push(task);
      }
    }
  }
  return collected;
}

function runMethodName(task: Task, language: Language): string {
  return language === "ts" ? `run${pascalCase(task.method)}` : `run_${task.method}`;
}

function startMethodName(task: Task, language: Language): string {
  return language === "ts" ? camelCase(task.method) : task.method;
}

function tsDefaultDoc(param: Param, tasks: readonly Task[], imports: TsImports): string {
  if (param.startDefault === undefined || param.runDefault === undefined) {
    return "";
  }
  const start = docValue(param.startDefault, tsValue(param.startDefault, param.field, imports));
  const run = docValue(param.runDefault, tsValue(param.runDefault, param.field, imports));
  if (start === run) {
    return `Defaults to ${start}.`;
  }
  const runNames = tasks.map((task) => `\`${runMethodName(task, "ts")}\``).join(" and ");
  return `Defaults to ${start}, or ${run} for ${runNames}.`;
}

function tsOptionsInterface(tasks: readonly Task[], imports: TsImports): string[] {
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
    throw new Error(`${task.tsOptions}: methods that share it need the same options`);
  }
  const members = task.params.flatMap((param) =>
    param.tsPositional
      ? []
      : [
          ...tsDoc([tsParamDoc(task, param, tsDefaultDoc(param, tasks, imports))], "  "),
          `  ${param.tsName}${param.required ? "" : "?"}: ${tsType(param, imports)};`,
        ],
  );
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
}

function tsInputEntry(task: Task, param: Param, imports: TsImports): string | undefined {
  const { field } = param;
  if (field === undefined) {
    return undefined;
  }
  const key = field.localName;
  let value = param.tsName;
  if (param.adapter !== "") {
    const adapter = imports.value(imports.adapters, camelCase(param.adapter));
    const argumentNames = [
      param.tsName,
      ...param.adapterArgs.map((name) => findParam(task, name).tsName),
    ];
    value = `${adapter}(${argumentNames.join(", ")})`;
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
}

function tsBuilderName(task: Task): string {
  return `${camelCase(task.method)}TaskInput`;
}

function tsBuilder(task: Task, imports: TsImports): string[] {
  const inputType = tsMessageType(task.message, imports);
  const members = task.params.map((param) => {
    const type = tsType(param, imports);
    return `  ${param.tsName}: ${isOmittable(param) ? `${type} | undefined` : type};`;
  });
  const input = [
    ...task.params.map((param) => tsInputEntry(task, param, imports)),
    ...task.fixed.map(
      ({ field, value }) => `${field.localName}: ${tsValue(value, field, imports)},`,
    ),
  ].filter((entry) => entry !== undefined);
  const lengthChecks = task.params.flatMap((param) => {
    const requirement = lengthRequirement(param);
    const { field } = param;
    if (requirement === undefined || field === undefined) {
      return [];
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
    return tsCheck(failures.join(" || "), `${param.tsName} ${requirement}`);
  });
  const validator =
    task.validator === ""
      ? []
      : [`  ${imports.value(imports.adapters, camelCase(task.validator))}(taskInput);`];
  return [
    `function ${tsBuilderName(task)}(params: {`,
    ...members,
    `}): ${inputType} {`,
    `  const { ${task.params.map((param) => param.tsName).join(", ")} } = params;`,
    ...task.params.flatMap((param) => tsChecks(task, param)),
    "  const taskInput = {",
    ...input.map((line) => `    ${line}`),
    "  };",
    ...lengthChecks,
    ...validator,
    "  return taskInput;",
    "}",
    "",
  ];
}

function tsMethod(task: Task, kind: MethodKind, imports: TsImports): string[] {
  const methodName = kind === "start" ? startMethodName(task, "ts") : runMethodName(task, "ts");
  const inputSchema = tsSchema(task.message, imports, true);
  const resultSchema = tsSchema(task.result, imports, true);
  const positional = task.params.filter((param) => param.tsPositional);

  const signature = [
    ...positional.map((param) => {
      const value = defaultOf(param, kind);
      const type = tsType(param, imports);
      if (value !== undefined) {
        const literal = tsValue(value, param.field, imports);
        return TS_BUILT_IN_TYPES.has(type)
          ? `${param.tsName} = ${literal}`
          : `${param.tsName}: ${type} = ${literal}`;
      }
      if (hasEmptyListDefault(param)) {
        return `${param.tsName}: ${type} = []`;
      }
      if (isOmittable(param)) {
        throw new Error(`${param.tsName}: a positional parameter needs a default`);
      }
      return `${param.tsName}: ${type}`;
    }),
    `options: ${task.tsOptions} = {}`,
  ];
  const destructured = task.params
    .filter((param) => !param.tsPositional)
    .map((param) => {
      const value = defaultOf(param, kind);
      if (value !== undefined) {
        return `${param.tsName} = ${tsValue(value, param.field, imports)}`;
      }
      return hasEmptyListDefault(param) ? `${param.tsName} = []` : param.tsName;
    });
  const destructure =
    destructured.length === 0
      ? "const taskOptions = options;"
      : `const { ${[...destructured, "...taskOptions"].join(", ")} } = options;`;
  const buildInput = [
    "Effect.try({",
    `  try: () => ${tsBuilderName(task)}({ ${task.params.map((param) => param.tsName).join(", ")} }),`,
    `  catch: (cause) => operationError("SoulFireTasks.${methodName}", cause),`,
    "})",
  ];
  const docLines = [
    task.doc,
    kind === "start"
      ? "Returns a handle once the server accepts the task."
      : "Streams the task's events. Closing the stream cancels the task, unless `disconnectPolicy` says otherwise.",
    ...positional.map((param) => {
      const value = defaultOf(param, kind);
      const defaultDoc =
        value === undefined
          ? ""
          : `Defaults to ${docValue(value, tsValue(value, param.field, imports))}.`;
      return `@param ${param.tsName} - ${tsParamDoc(task, param, defaultDoc)}`;
    }),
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
    "        return Effect.map(",
    ...buildInput.map((line) => `          ${line}`),
    "          ,",
    `          (taskInput) => this.run(${inputSchema}, taskInput, taskOptions),`,
    "        );",
    "      }),",
    "    );",
    "  }",
    "",
  ];
}

export function emitTypeScript(taskList: readonly Task[]): string {
  const imports = new TsImports("./task-adapters.js");
  imports.value("effect", "Effect");
  imports.value("effect", "Stream");
  imports.value("./errors.js", "operationError");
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
  const interfaces = [...groups.values()].flatMap((tasks) => tsOptionsInterface(tasks, imports));
  const methods = taskList.flatMap((task) => [
    ...tsMethod(task, "start", imports),
    ...tsMethod(task, "run", imports),
  ]);
  const builders = taskList.flatMap((task) => tsBuilder(task, imports));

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
}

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

function pyMethod(task: Task, kind: MethodKind, imports: PyImports): string[] {
  const positional = task.params.filter((param) => param.pyPositional);
  const keywords = task.params.filter((param) => !param.pyPositional);
  const extraOptions = kind === "start" ? PY_START_OPTIONS : PY_RUN_OPTIONS;
  const resultType = pyDescType(task.result, imports);
  const signature = [
    "self",
    ...positional.map((param) => pyParamSignature(param, defaultOf(param, kind), imports)),
    "*",
    ...keywords.map((param) => pyParamSignature(param, defaultOf(param, kind), imports)),
    ...extraOptions.map(([name, type, value]) => `${name}: ${type} = ${value}`),
  ];
  const forwarded = extraOptions.map(([name]) => `${name}=${name}`);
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
    ...task.params.flatMap((param) => {
      const value = defaultOf(param, kind);
      const text = joinDoc(
        pyDocText(param.doc),
        value === undefined
          ? ""
          : `Defaults to ${docValue(value, pyValue(value, param.field, imports))}.`,
        boundsDoc(boundsOf(task, param, "py"), "py"),
      );
      return wrapPyDoc(`${param.pyName}: ${text}`, "            ", "                ");
    }),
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
}

function pyBuilder(task: Task, imports: PyImports): string[] {
  const inputType = pyDescType(task.message, imports);
  const signature = task.params.map((param) => {
    const type = pyType(param, imports);
    return isOmittable(param) ? `${param.pyName}: ${type} | None` : `${param.pyName}: ${type}`;
  });
  const checks = task.params.flatMap((param) => pyRangeCheck(task, param, imports));
  const constructorArguments: string[] = [];
  const after: string[] = [];
  for (const param of task.params) {
    const { field } = param;
    if (field === undefined) {
      continue;
    }
    if (param.adapter !== "") {
      const adapter = imports.add(imports.adapters, param.adapter);
      const argumentNames = [
        param.pyName,
        ...param.adapterArgs.map((name) => findParam(task, name).pyName),
      ];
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
    constructorArguments.push(`${field.name}=${pyValue(value, field, imports)}`);
  }
  const lengthChecks = task.params.flatMap((param) => {
    const requirement = lengthRequirement(param);
    const { field } = param;
    if (requirement === undefined || field === undefined) {
      return [];
    }
    const length = `len(task.${field.name})`;
    const { minLength, maxLength } = param;
    let failure = `${length} < ${minLength ?? 0}`;
    if (minLength !== undefined && maxLength !== undefined) {
      failure = `not ${minLength} <= ${length} <= ${maxLength}`;
    } else if (minLength === undefined) {
      failure = `${length} > ${maxLength ?? 0}`;
    }
    return pyRaiseIf([failure], `${param.pyName} ${requirement}`, "    ");
  });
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
}

function pyOptionLines(options: readonly PyOption[]): string[] {
  return options.map(([name, type, value]) => `        ${name}: ${type} = ${value},`);
}

export function emitPython(taskList: readonly Task[]): string {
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

  const methods = taskList.flatMap((task) => [
    ...pyMethod(task, "run", imports),
    ...pyMethod(task, "start", imports),
  ]);
  const builders = taskList.flatMap((task) => pyBuilder(task, imports));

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
}
