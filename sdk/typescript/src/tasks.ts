import {
  create,
  type DescMessage,
  type MessageInitShape,
  type MessageShape,
} from "@bufbuild/protobuf";
import { anyPack, anyUnpack, timestampFromDate } from "@bufbuild/protobuf/wkt";
import type { CallOptions, Client } from "@connectrpc/connect";
import { Effect, Stream } from "effect";
import { operationError, SoulFireTaskError, type SoulFireOperationError } from "./errors.js";
import { rpc, rpcStream, withSignal, withWatchSignal } from "./transport.js";
import type { LoadoutRequirementSpec } from "./task-adapters.js";
import { GeneratedSoulFireTasks, type MaintainLoadoutTaskOptions } from "./tasks.generated.js";

import type { BlockPositionSchema } from "./generated/soulfire/common_pb.js";
import type {
  BrewTaskResult,
  CraftTaskResult,
  SmeltTaskResult,
  VillagerTradeTaskResult,
} from "./generated/soulfire/recipe_pb.js";
import {
  BotTaskConflictPolicy,
  BotTaskDisconnectPolicy,
  BotTaskPriority,
  BotTaskReconnectPolicy,
  type BotTaskService,
  BotTaskStatus,
  type MaintainLoadoutTaskResultSchema,
  type AttackEntityTaskResult,
  type AttackNearestTaskResult,
  type AutoArmorTaskResult,
  type AutoEatTaskResult,
  type AutoRespawnTaskResult,
  type AutoTotemTaskResult,
  type BotTask,
  type BotTaskEvent,
  type BreedTaskResult,
  type BuildTaskResult,
  type CollectBlocksTaskResult,
  type ContainerTransferTaskResult,
  type ExcavateTaskResult,
  type ExploreTaskResult,
  type FarmTaskResult,
  type FishTaskResult,
  type FleeTaskResult,
  type FollowEntityTaskResult,
  type GoToTaskResult,
  type GuardTaskResult,
  type ListBotTasksRequestSchema,
  type MaintainLoadoutTaskResult,
  type RangedAttackTaskResult,
  type SleepTaskResult,
  type StartBotTaskRequestSchema,
} from "./generated/soulfire/task_pb.js";

export type {
  AttackEntityTaskResult,
  AttackNearestTaskResult,
  AutoArmorTaskResult,
  AutoEatTaskResult,
  AutoRespawnTaskResult,
  AutoTotemTaskResult,
  BreedTaskResult,
  BrewTaskResult,
  BuildTaskResult,
  CollectBlocksTaskResult,
  ContainerTransferTaskResult,
  CraftTaskResult,
  ExcavateTaskResult,
  ExploreTaskResult,
  FarmTaskResult,
  FishTaskResult,
  FleeTaskResult,
  FollowEntityTaskResult,
  GuardTaskResult,
  MaintainLoadoutTaskResult,
  RangedAttackTaskResult,
  SleepTaskResult,
  SmeltTaskResult,
  VillagerTradeTaskResult,
};

export type {
  AttackEntityTarget,
  ContainerTransferSpec,
  FollowEntityTarget,
  LoadoutRequirementSpec,
  SchematicBlock,
} from "./task-adapters.js";
export type {
  AttackEntityTaskOptions,
  AttackNearestTaskOptions,
  AutoArmorTaskOptions,
  AutoEatTaskOptions,
  AutoRespawnTaskOptions,
  AutoTotemTaskOptions,
  BreedTaskOptions,
  BrewTaskOptions,
  BuildTaskOptions,
  CollectBlocksTaskOptions,
  ContainerTransferTaskOptions,
  CraftTaskOptions,
  ExcavateTaskOptions,
  ExploreTaskOptions,
  FarmTaskOptions,
  FishTaskOptions,
  FleeTaskOptions,
  FollowEntityTaskOptions,
  GoToTaskOptions,
  GuardTaskOptions,
  MaintainLoadoutTaskOptions,
  RangedAttackTaskOptions,
  SleepTaskOptions,
  SmeltTaskOptions,
  VillagerTradeTaskOptions,
} from "./tasks.generated.js";

type ScopedTaskStartRequest = Omit<
  MessageInitShape<typeof StartBotTaskRequestSchema>,
  "$typeName" | "botId" | "deadline" | "input" | "instanceId"
>;

type ScopedTaskListRequest = Omit<
  MessageInitShape<typeof ListBotTasksRequestSchema>,
  "$typeName" | "botId" | "instanceId"
>;

/**
 * Scheduling, ownership, and request options for a durable bot task.
 *
 * Unspecified policies use server defaults. RPC timeouts and task deadlines
 * control different stages. Reuse an idempotency key when retrying a submission.
 * @category Tasks
 */
export interface TaskStartOptions extends ScopedTaskStartRequest {
  call?: CallOptions;
  /**
   * The task ends as TIMED_OUT at this time. Must be in the future.
   */
  deadline?: Date;
}

export interface TaskListOptions extends ScopedTaskListRequest {
  call?: CallOptions;
}

/**
 * Task failure payload retained by `SoulFireTaskFailed` in the Effect error channel.
 */
export { SoulFireTaskError } from "./errors.js";

/**
 * A handle for a server task with a typed result.
 *
 * Starting a task waits for acceptance, not completion. Server lifecycle policies
 * control execution after acceptance. Use {@link wait} to inspect terminal status,
 * or {@link result} to require successful completion and decode the result.
 *
 * @remarks
 * Observing this handle does not take ownership of the job. Interrupting an
 * observer or result wait does not itself cancel it. Call {@link cancel}, use a
 * `run*` stream, or use {@link SoulFireBot.collect} for cancellation ownership.
 * @category Tasks
 */
export class SoulFireTask<Result extends DescMessage | undefined = undefined> {
  private readonly client: Client<typeof BotTaskService>;
  private readonly resultSchema: Result | undefined;
  private readonly callOptions: (options?: CallOptions) => CallOptions | undefined;

  #snapshot: BotTask;

  public constructor(
    client: Client<typeof BotTaskService>,
    snapshot: BotTask,
    resultSchema: Result | undefined,
    callOptions: (options?: CallOptions) => CallOptions | undefined,
  ) {
    this.client = client;
    this.resultSchema = resultSchema;
    this.callOptions = callOptions;

    this.#snapshot = snapshot;
  }

  /**
   * Stable task identifier for later lookup, observation, or cancellation.
   */
  public get id(): string {
    return this.#snapshot.taskId;
  }

  /**
   * Last fetched task state, without a network request.
   *
   * {@link refresh}, {@link wait}, and {@link cancel} update it. Direct consumption
   * of {@link events} does not update this snapshot.
   */
  public get snapshot(): Readonly<BotTask> {
    return this.#snapshot;
  }

  /**
   * Whether the cached status is completed, cancelled, failed, or timed out.
   *
   * This property does not fetch current state. Use {@link refresh} for a new snapshot.
   */
  public get terminal(): boolean {
    return isTerminalTaskStatus(this.#snapshot.status);
  }

  /**
   * Fetch current server state and update {@link snapshot}.
   *
   * @param options - RPC call options.
   * @returns An Effect that produces the latest task snapshot.
   */
  public refresh(options?: CallOptions): Effect.Effect<BotTask, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      this.#snapshot = yield* rpc("SoulFireTask.refresh", (signal) =>
        this.client.getBotTask({ taskId: this.id }, withSignal(options, signal)),
      );
      return this.#snapshot;
    });
  }

  /**
   * Observe task revisions until the task ends.
   *
   * @param options - Revision to resume after and RPC call options. The revision
   *  defaults to the cached snapshot's revision when the stream opens.
   * @returns A lazy Stream of task events.
   * @remarks
   * Direct consumption does not update {@link snapshot}. Closing this observer
   * does not cancel the server task.
   */
  public events(options?: {
    afterRevision?: bigint;
    call?: CallOptions;
  }): Stream.Stream<BotTaskEvent, SoulFireOperationError> {
    return Stream.unwrap(
      Effect.sync(() =>
        rpcStream("SoulFireTask.events", (signal) =>
          this.client.watchBotTask(
            {
              taskId: this.id,
              afterRevision: options?.afterRevision ?? this.#snapshot.revision,
              follow: true,
            },
            withWatchSignal(options?.call, signal),
          ),
        ),
      ),
    );
  }

  /**
   * Wait for a terminal state and update {@link snapshot}.
   *
   * @returns An Effect that produces a snapshot for any terminal status, including
   *  failure and cancellation. Use {@link result} to require success.
   * @remarks
   * Returns immediately if the cached state is terminal. Otherwise, consumes
   * updates and fetches state if the event stream ends before a terminal update.
   * Interrupting this wait does not itself cancel the server task.
   */
  public wait(options?: { call?: CallOptions }): Effect.Effect<BotTask, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      if (isTerminalTaskStatus(this.#snapshot.status)) return this.#snapshot;
      yield* this.events(options).pipe(
        Stream.runForEach((event) =>
          Effect.sync(() => {
            if (event.task !== undefined) this.#snapshot = event.task;
          }),
        ),
      );
      // The event stream above updates the snapshot, so read its status again.
      if (!isTerminalTaskStatus(this.#snapshot.status)) yield* this.refresh(options?.call);
      return this.#snapshot;
    });
  }

  /**
   * Request task cancellation and update the cached snapshot.
   *
   * @param reason - Explanation recorded with the cancellation request.
   * @param options - RPC call options; the SDK includes any active control token.
   * @returns An Effect that produces the server's updated task snapshot.
   * @remarks
   * Inspect status when completion can race with cancellation.
   */
  public cancel(
    reason = "",
    options?: CallOptions,
  ): Effect.Effect<BotTask, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      this.#snapshot = yield* rpc("SoulFireTask.cancel", (signal) =>
        this.client.cancelBotTask(
          { taskId: this.id, reason },
          withSignal(this.callOptions(options), signal),
        ),
      );
      return this.#snapshot;
    });
  }

  /**
   * Wait for successful completion and decode the typed task result.
   *
   * @returns An Effect that produces the result selected by the start method.
   *  Without a result schema, it produces the completed task snapshot.
   * @remarks
   * Failure, cancellation, timeout, or a missing or incompatible result fails
   * with `SoulFireTaskFailed` in the Effect error channel. The error retains the
   * server task snapshot. Interrupting this wait does not itself cancel the task.
   * @see {@link wait} to inspect unsuccessful terminal states.
   */
  public result(options?: {
    call?: CallOptions;
  }): Effect.Effect<
    Result extends DescMessage ? MessageShape<Result> : BotTask,
    SoulFireOperationError
  > {
    return Effect.gen({ self: this }, function* () {
      const task = yield* this.wait(options);
      if (task.status !== BotTaskStatus.COMPLETED) {
        return yield* Effect.fail(
          operationError("SoulFireTask.result", new SoulFireTaskError(task)),
        );
      }
      if (this.resultSchema === undefined) {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- without a result schema, Result is undefined and the conditional type resolves to BotTask
        return task as Result extends DescMessage ? MessageShape<Result> : BotTask;
      }
      if (task.result === undefined) {
        return yield* Effect.fail(
          operationError(
            "SoulFireTask.result",
            new SoulFireTaskError({
              ...task,
              failure: {
                $typeName: "soulfire.v1.BotTaskFailure",
                code: "missing_result",
                message: "Completed task did not return a result",
                retryable: false,
              },
            }),
          ),
        );
      }
      const payload = task.result;
      const schema = this.resultSchema;
      const result = yield* Effect.try({
        try: () => anyUnpack(payload, schema),
        catch: (cause) => operationError("SoulFireTask.result", cause),
      });
      if (result === undefined) {
        return yield* Effect.fail(
          operationError(
            "SoulFireTask.result",
            new SoulFireTaskError({
              ...task,
              failure: {
                $typeName: "soulfire.v1.BotTaskFailure",
                code: "result_type_mismatch",
                message: `Task returned ${task.result.typeUrl}, expected ${this.resultSchema.typeName}`,
                retryable: false,
              },
            }),
          ),
        );
      }
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- anyUnpack decoded the payload with resultSchema, so it is MessageShape<Result>; TypeScript cannot resolve the conditional type for a generic Result
      return result as Result extends DescMessage ? MessageShape<Result> : BotTask;
    });
  }
}

/**
 * Start and observe durable server jobs for one bot.
 *
 * Access this API through {@link SoulFireBot.tasks}. Named start methods return
 * {@link SoulFireTask} after acceptance. Use `yield* task.result()` for successful
 * completion. `run*` methods instead stream events with cancellation tied to RPC
 * ownership by default.
 *
 * @remarks
 * A call timeout limits transport work. A task deadline limits server execution.
 * For submission retries, reuse an idempotency key to avoid duplicate work.
 * @category Tasks
 */
export class SoulFireTasks extends GeneratedSoulFireTasks {
  private readonly instanceId: string;
  private readonly botId: string;
  private readonly client: Client<typeof BotTaskService>;
  private readonly callOptions: (options?: CallOptions) => CallOptions | undefined;

  public constructor(
    instanceId: string,
    botId: string,
    client: Client<typeof BotTaskService>,
    callOptions: (options?: CallOptions) => CallOptions | undefined,
  ) {
    super();
    this.instanceId = instanceId;
    this.botId = botId;
    this.client = client;
    this.callOptions = callOptions;
  }

  /**
   * Submit a protobuf task input and return a handle after acceptance.
   *
   * @param inputSchema - Protobuf schema for the task input.
   * @param input - Task configuration, before protobuf serialization.
   * @param resultSchema - Matching protobuf schema used to decode `task.result()`.
   * @param options - Scheduling, lifecycle, deadline, and request configuration.
   * @returns An Effect that produces a typed task handle.
   * @remarks
   * This operation does not wait for completion or register a cancellation
   * finalizer. Use {@link run} for stream ownership or cancel the handle explicitly.
   */
  public override start<
    Input extends DescMessage,
    Result extends DescMessage | undefined = undefined,
  >(
    inputSchema: Input,
    input: MessageInitShape<Input>,
    resultSchema?: Result,
    options: TaskStartOptions = {},
  ): Effect.Effect<SoulFireTask<Result>, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      const { call, deadline, ...taskOptions } = options;
      const request = create(inputSchema, input);
      const task = yield* rpc("SoulFireTasks.start", (signal) =>
        this.client.startBotTask(
          {
            ...taskOptions,
            instanceId: this.instanceId,
            botId: this.botId,
            input: anyPack(inputSchema, request),
            ...(deadline === undefined ? {} : { deadline: timestampFromDate(deadline) }),
          },
          withSignal(this.callOptions(call), signal),
        ),
      );
      return new SoulFireTask(this.client, task, resultSchema, this.callOptions);
    });
  }

  /**
   * Submit a task and stream progress with RPC ownership.
   *
   * @param inputSchema - Protobuf schema for the task input.
   * @param input - Task configuration.
   * @param options - Scheduling and request options. `disconnectPolicy` defaults
   *  to `CANCEL_WITH_CALL`, rather than the server's unspecified policy.
   * @returns A lazy Stream of task events. Consumption starts the job.
   * @remarks
   * Closing or interrupting the stream cancels unfinished work by default. An
   * explicit disconnect policy can select different behavior. Task failures also
   * appear in event snapshots; inspect their status.
   */
  public override run<Input extends DescMessage>(
    inputSchema: Input,
    input: MessageInitShape<Input>,
    options: TaskStartOptions = {},
  ): Stream.Stream<BotTaskEvent, SoulFireOperationError> {
    return Stream.unwrap(
      Effect.sync(() => {
        const { call, deadline, ...taskOptions } = options;
        const request = create(inputSchema, input);
        return rpcStream("SoulFireTasks.run", (signal) =>
          this.client.runBotTask(
            {
              ...taskOptions,
              instanceId: this.instanceId,
              botId: this.botId,
              input: anyPack(inputSchema, request),
              disconnectPolicy:
                taskOptions.disconnectPolicy ?? BotTaskDisconnectPolicy.CANCEL_WITH_CALL,
              ...(deadline === undefined ? {} : { deadline: timestampFromDate(deadline) }),
            },
            withSignal(this.callOptions(call), signal),
          ),
        );
      }),
    );
  }

  /**
   * `maintainLoadout` once: a single rebalance, done when satisfied.
   */
  public balanceLoadout(
    container: MessageInitShape<typeof BlockPositionSchema>,
    requirements: readonly LoadoutRequirementSpec[],
    options: Omit<MaintainLoadoutTaskOptions, "completeWhenSatisfied" | "maximumRebalances"> = {},
  ): Effect.Effect<SoulFireTask<typeof MaintainLoadoutTaskResultSchema>, SoulFireOperationError> {
    return this.maintainLoadout(container, requirements, {
      ...options,
      maximumRebalances: 1,
      completeWhenSatisfied: true,
    });
  }

  /**
   * One of this bot's tasks, by id.
   */
  public get<Result extends DescMessage | undefined = undefined>(
    taskId: string,
    resultSchema?: Result,
    options?: CallOptions,
  ): Effect.Effect<SoulFireTask<Result>, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      const task = yield* rpc("SoulFireTasks.get", (signal) =>
        this.client.getBotTask({ taskId }, withSignal(options, signal)),
      );
      if (task.instanceId !== this.instanceId || task.botId !== this.botId) {
        return yield* Effect.fail(
          operationError(
            "SoulFireTasks.get",
            new Error(`Task ${taskId} does not belong to bot ${this.botId}`),
          ),
        );
      }
      return new SoulFireTask(this.client, task, resultSchema, this.callOptions);
    });
  }

  /**
   * This bot's tasks, all pages. Ended tasks only with `includeTerminal`.
   */
  public list(options: TaskListOptions = {}): Effect.Effect<BotTask[], SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      const { call, ...request } = options;
      const tasks: BotTask[] = [];
      let pageToken = request.pageToken ?? "";
      do {
        const pageRequest = {
          ...request,
          instanceId: this.instanceId,
          botId: this.botId,
          pageToken,
        };
        const response = yield* rpc("SoulFireTasks.list", (signal) =>
          this.client.listBotTasks(pageRequest, withSignal(call, signal)),
        );
        tasks.push(...response.tasks);
        pageToken = response.nextPageToken;
      } while (pageToken.length > 0);
      return tasks;
    });
  }

  /**
   * Events of this bot's tasks, starting with a snapshot of them unless
   * `includeSnapshot` is false.
   */
  public watch(options?: {
    afterSequence?: bigint;
    includeSnapshot?: boolean;
    statuses?: readonly BotTaskStatus[];
    call?: CallOptions;
  }): Stream.Stream<BotTaskEvent, SoulFireOperationError> {
    return Stream.unwrap(
      Effect.sync(() =>
        rpcStream("SoulFireTasks.watch", (signal) =>
          this.client.watchBotTasks(
            {
              instanceId: this.instanceId,
              botId: this.botId,
              ...(options?.afterSequence === undefined
                ? {}
                : { afterSequence: options.afterSequence }),
              includeSnapshot: options?.includeSnapshot ?? true,
              statuses: options?.statuses === undefined ? [] : [...options.statuses],
            },
            withWatchSignal(options?.call, signal),
          ),
        ),
      ),
    );
  }
}

export function isTerminalTaskStatus(status: BotTaskStatus): boolean {
  return (
    status === BotTaskStatus.COMPLETED ||
    status === BotTaskStatus.CANCELLED ||
    status === BotTaskStatus.FAILED ||
    status === BotTaskStatus.TIMED_OUT
  );
}

export {
  BotTaskConflictPolicy,
  BotTaskDisconnectPolicy,
  BotTaskPriority,
  BotTaskReconnectPolicy,
  BotTaskStatus,
};
export type { BotTask, BotTaskEvent, GoToTaskResult };
