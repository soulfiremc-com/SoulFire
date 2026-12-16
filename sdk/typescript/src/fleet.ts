import type { DescMessage, MessageInitShape, MessageShape } from "@bufbuild/protobuf";
import type { Value } from "@bufbuild/protobuf/wkt";
import type { CallOptions } from "@connectrpc/connect";
import { Effect, Random, Record as EffectRecord, Result, Stream } from "effect";
import { operationError, SoulFireStateError, type SoulFireOperationError } from "./errors.js";

import type { SoulFireInstance } from "./client.js";
import type { CapabilitySet } from "./connection.js";
import type {
  BotConnectionPhase,
  BotDesiredState,
  BotListEntry,
  BotRuntimeState,
  BotStatus,
} from "./generated/soulfire/bot_pb.js";
import type {
  MinecraftAccountProto,
  MinecraftAccountProto_AccountTypeProto,
} from "./generated/soulfire/common_pb.js";
import type { BotTask, BotTaskEvent } from "./generated/soulfire/task_pb.js";
import type { SoulFireTask, TaskStartOptions } from "./tasks.js";

export interface FleetPoint {
  x: number;
  y: number;
  z: number;
  dimension?: string;
}

export interface FleetMetadataSelector {
  namespace: string;
  key: string;
  exists?: boolean;
  equals?: unknown;
}

export interface FleetSelector {
  botIds?: readonly string[];
  accountNames?: readonly string[];
  accountTypes?: readonly MinecraftAccountProto_AccountTypeProto[];
  online?: boolean;
  desiredStates?: readonly BotDesiredState[];
  runtimeStates?: readonly BotRuntimeState[];
  connectionPhases?: readonly BotConnectionPhase[];
  dimensions?: readonly string[];
  minimumHealth?: number;
  maximumHealth?: number;
  minimumFoodLevel?: number;
  maximumPingMs?: number;
  near?: FleetPoint & { radius: number };
  metadata?: readonly FleetMetadataSelector[];
  requiredCapabilities?: readonly string[];
  predicate?: (bot: FleetBot) => boolean | Effect.Effect<boolean, SoulFireOperationError>;
  orderBy?:
    | "configured"
    | "name"
    | "health"
    | "distance"
    | "random"
    | ((left: FleetBot, right: FleetBot) => number);
  limit?: number;
}

export interface FleetBot {
  readonly id: string;
  readonly entry: Readonly<BotListEntry>;
  readonly account?: Readonly<MinecraftAccountProto>;
  readonly metadata: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
}

export interface FleetDistributionOptions {
  strategy?: "round-robin" | "contiguous";
  maximumItemsPerBot?: number;
  requireAll?: boolean;
  call?: CallOptions;
}

export interface FleetAssignment<Item> {
  readonly bot: FleetBot;
  readonly items: readonly Item[];
}

export interface FleetTaskStartFailure {
  readonly bot: FleetBot;
  readonly error: unknown;
}

export interface FleetTaskMember<Result extends DescMessage | undefined = undefined> {
  readonly bot: FleetBot;
  readonly task: SoulFireTask<Result>;
}

export interface FleetTaskEvent {
  readonly bot: FleetBot;
  readonly event: BotTaskEvent;
}

export type FleetTaskResultValue<Result extends DescMessage | undefined> =
  Result extends DescMessage ? MessageShape<Result> : BotTask;

export type FleetTaskOutcome<Result extends DescMessage | undefined> =
  | {
      readonly status: "fulfilled";
      readonly bot: FleetBot;
      readonly value: FleetTaskResultValue<Result>;
    }
  | {
      readonly status: "rejected";
      readonly bot: FleetBot;
      readonly error: unknown;
    };

export interface FleetTaskReport<Result extends DescMessage | undefined> {
  readonly outcomes: readonly FleetTaskOutcome<Result>[];
  readonly fulfilled: readonly Extract<FleetTaskOutcome<Result>, { status: "fulfilled" }>[];
  readonly rejected: readonly Extract<FleetTaskOutcome<Result>, { status: "rejected" }>[];
}

export interface FleetTaskStartOptions extends TaskStartOptions {
  concurrency?: number;
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- FleetTaskGroupError is a published @soulfiremc/sdk export; changing its base class or constructor would break callers
export class FleetTaskGroupError<Result extends DescMessage | undefined> extends Error {
  public readonly report: FleetTaskReport<Result>;

  public constructor(report: FleetTaskReport<Result>) {
    super(`${report.rejected.length} of ${report.outcomes.length} fleet tasks failed`);
    this.report = report;

    this.name = "FleetTaskGroupError";
  }
}

export class SoulFireFleetTaskGroup<Result extends DescMessage | undefined = undefined> {
  private readonly members: readonly FleetTaskMember<Result>[];
  public readonly startFailures: readonly FleetTaskStartFailure[];

  public constructor(
    members: readonly FleetTaskMember<Result>[],
    startFailures: readonly FleetTaskStartFailure[],
  ) {
    this.members = members;
    this.startFailures = startFailures;
  }

  public get size(): number {
    return this.members.length + this.startFailures.length;
  }
  public get botIds(): readonly string[] {
    return this.members.map(({ bot }) => bot.id);
  }
  public get taskIds(): readonly string[] {
    return this.members.map(({ task }) => task.id);
  }
  public task(botId: string): SoulFireTask<Result> | undefined {
    return this.members.find(({ bot }) => bot.id === botId)?.task;
  }

  public events(options?: {
    afterRevision?: bigint;
    call?: CallOptions;
  }): Stream.Stream<FleetTaskEvent, SoulFireOperationError> {
    return Stream.mergeAll(
      this.members.map(({ bot, task }) =>
        task.events(options).pipe(Stream.map((event) => ({ bot, event }))),
      ),
      { concurrency: "unbounded", bufferSize: 1 },
    );
  }

  public results(options?: { call?: CallOptions }): Effect.Effect<FleetTaskReport<Result>> {
    return Effect.forEach(
      this.members,
      ({ bot, task }) =>
        task.result(options).pipe(
          Effect.match({
            onSuccess: (value): FleetTaskOutcome<Result> => ({
              status: "fulfilled",
              bot,
              value,
            }),
            onFailure: (error): FleetTaskOutcome<Result> => ({
              status: "rejected",
              bot,
              error,
            }),
          }),
        ),
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map((outcomes) =>
        taskReport([
          ...this.startFailures.map(({ bot, error }): FleetTaskOutcome<Result> => ({
            status: "rejected",
            bot,
            error,
          })),
          ...outcomes,
        ]),
      ),
    );
  }

  public requireResults(options?: {
    call?: CallOptions;
  }): Effect.Effect<
    readonly Extract<FleetTaskOutcome<Result>, { status: "fulfilled" }>[],
    FleetTaskGroupError<Result>
  > {
    return this.results(options).pipe(
      Effect.flatMap((report) =>
        report.rejected.length > 0
          ? Effect.fail(new FleetTaskGroupError(report))
          : Effect.succeed(report.fulfilled),
      ),
    );
  }

  public cancel(
    reason = "",
    options?: { call?: CallOptions; concurrency?: number },
  ): Effect.Effect<FleetTaskReport<undefined>, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      const requested = yield* normalizeNonNegativeInteger(
        "fleet.cancel",
        options?.concurrency ?? 8,
        "concurrency",
      );
      const concurrency = Math.max(1, requested);
      const outcomes = yield* Effect.forEach(
        this.members,
        ({ bot, task }) =>
          task.cancel(reason, options?.call).pipe(
            Effect.match({
              onSuccess: (value): FleetTaskOutcome<undefined> => ({
                status: "fulfilled",
                bot,
                value,
              }),
              onFailure: (error): FleetTaskOutcome<undefined> => ({
                status: "rejected",
                bot,
                error,
              }),
            }),
          ),
        { concurrency },
      );
      return taskReport(outcomes);
    });
  }
}

export class SoulFireFleet {
  private readonly instance: SoulFireInstance;
  private readonly capabilities?: CapabilitySet | undefined;

  public constructor(instance: SoulFireInstance, capabilities?: CapabilitySet) {
    this.instance = instance;
    this.capabilities = capabilities;
  }

  public select(
    selector: FleetSelector = {},
    options?: CallOptions,
  ): Effect.Effect<readonly FleetBot[], SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      for (const capability of selector.requiredCapabilities ?? []) {
        if (this.capabilities === undefined) {
          return yield* new SoulFireStateError({
            operation: "fleet.select",
            message: "Fleet capability selection requires a negotiated SoulFire connection",
          });
        }
        yield* this.capabilities
          .require(capability)
          .pipe(Effect.mapError((cause) => operationError("fleet.select", cause)));
      }
      const [entries, info] = yield* Effect.all(
        [this.instance.bots(options), this.instance.info(options)],
        { concurrency: 2 },
      );
      const accounts = new Map(
        (info.config?.accounts ?? []).map((account) => [account.profileId, account]),
      );
      let bots = entries
        // oxlint-disable-next-line oxc/no-map-spread -- the spread only adds account when it is defined
        .map((entry): FleetBot => {
          const account = accounts.get(entry.profileId);
          return {
            id: entry.profileId,
            entry,
            ...(account === undefined ? {} : { account }),
            metadata: metadataRecord(account?.persistentMetadata ?? []),
          };
        })
        .filter((bot) => matchesSelector(bot, selector));
      if (selector.predicate !== undefined) {
        const predicate = selector.predicate;
        bots = yield* Effect.filter(
          bots,
          (bot) => {
            const decision = predicate(bot);
            return Effect.isEffect(decision) ? decision : Effect.succeed(decision);
          },
          { concurrency: "unbounded" },
        );
      }
      if (selector.orderBy === "random") {
        bots = yield* Random.shuffle(bots);
      }
      if (selector.orderBy === "distance" && selector.near === undefined) {
        return yield* Effect.fail(
          operationError(
            "fleet.select",
            new TypeError("orderBy distance requires a near selector"),
          ),
        );
      }
      orderBots(bots, selector);
      if (selector.limit === undefined) return bots;
      const limit = yield* normalizeNonNegativeInteger("fleet.select", selector.limit, "limit");
      return bots.slice(0, limit);
    });
  }

  public start(
    selector: FleetSelector = {},
    options?: CallOptions,
  ): Effect.Effect<BotStatus[], SoulFireOperationError> {
    return this.select(selector, options).pipe(
      Effect.flatMap((bots) => this.instance.start({ botIds: bots.map(({ id }) => id) }, options)),
    );
  }
  public stop(
    selector: FleetSelector = {},
    options?: CallOptions,
  ): Effect.Effect<BotStatus[], SoulFireOperationError> {
    return this.select(selector, options).pipe(
      Effect.flatMap((bots) => this.instance.stop({ botIds: bots.map(({ id }) => id) }, options)),
    );
  }
  public restart(
    selector: FleetSelector = {},
    options?: CallOptions,
  ): Effect.Effect<BotStatus[], SoulFireOperationError> {
    return this.select(selector, options).pipe(
      Effect.flatMap((bots) =>
        this.instance.restart({ botIds: bots.map(({ id }) => id) }, options),
      ),
    );
  }

  public startTasks<Input extends DescMessage, Result extends DescMessage | undefined = undefined>(
    selector: FleetSelector,
    inputSchema: Input,
    input:
      | MessageInitShape<Input>
      | ((
          bot: FleetBot,
          index: number,
          total: number,
        ) =>
          | MessageInitShape<Input>
          | Effect.Effect<MessageInitShape<Input>, SoulFireOperationError>),
    resultSchema?: Result,
    options: FleetTaskStartOptions = {},
  ): Effect.Effect<SoulFireFleetTaskGroup<Result>, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      const { concurrency: requestedConcurrency = 8, ...taskOptions } = options;
      const requested = yield* normalizeNonNegativeInteger(
        "fleet.startTasks",
        requestedConcurrency,
        "concurrency",
      );
      const concurrency = Math.max(1, requested);
      const bots = yield* this.select(selector, taskOptions.call);
      const started: FleetTaskMember<Result>[] = [];
      const outcomes = yield* Effect.forEach(
        bots,
        (bot, index) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen({ self: this }, function* () {
              const value = typeof input === "function" ? input(bot, index, bots.length) : input;
              const taskInput = Effect.isEffect(value) ? yield* restore(value) : value;
              const task = yield* this.instance
                .bot(bot.id)
                .tasks.start(inputSchema, taskInput, resultSchema, taskOptions);
              const member = { bot, task };
              started.push(member);
              return member;
            }),
          ).pipe(
            Effect.mapError((error): FleetTaskStartFailure => ({ bot, error })),
            Effect.result,
          ),
        { concurrency },
      ).pipe(
        Effect.onError(() =>
          Effect.forEach(
            started,
            ({ task }) =>
              task.cancel("fleet task start aborted").pipe(
                Effect.asVoid,
                Effect.catch(() => Effect.logDebug("Could not cancel fleet task during rollback")),
              ),
            { concurrency, discard: true },
          ),
        ),
      );
      const members: FleetTaskMember<Result>[] = [];
      const failures: FleetTaskStartFailure[] = [];
      for (const outcome of outcomes) {
        if (Result.isSuccess(outcome)) members.push(outcome.success);
        else failures.push(outcome.failure);
      }
      return new SoulFireFleetTaskGroup(members, failures);
    });
  }
  public distribute<Item>(
    items: readonly Item[],
    selector: FleetSelector = {},
    options: FleetDistributionOptions = {},
  ): Effect.Effect<readonly FleetAssignment<Item>[], SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      const bots = yield* this.select(selector, options.call);
      if (items.length > 0 && bots.length === 0) {
        return yield* new SoulFireStateError({
          operation: "fleet.distribute",
          message: "No bots matched the fleet selector",
        });
      }
      const maximumItems =
        options.maximumItemsPerBot === undefined
          ? Number.POSITIVE_INFINITY
          : yield* normalizeNonNegativeInteger(
              "fleet.distribute",
              options.maximumItemsPerBot,
              "maximumItemsPerBot",
            );
      const buckets = bots.map(() => [] as Item[]);

      if ((options.strategy ?? "round-robin") === "contiguous") {
        let offset = 0;
        for (const [index, bucket] of buckets.entries()) {
          const remainingBots = buckets.length - index;
          const remainingItems = items.length - offset;
          const size = Math.min(maximumItems, Math.ceil(remainingItems / remainingBots));
          bucket.push(...items.slice(offset, offset + size));
          offset += size;
        }
      } else {
        let botIndex = 0;
        for (const item of items) {
          let bucket = buckets[botIndex];
          while (bucket !== undefined && bucket.length >= maximumItems) {
            botIndex++;
            bucket = buckets[botIndex];
          }
          if (bucket === undefined) {
            break;
          }
          bucket.push(item);
          botIndex = (botIndex + 1) % buckets.length;
        }
      }

      const assigned = buckets.reduce((total, bucket) => total + bucket.length, 0);
      if ((options.requireAll ?? true) && assigned !== items.length) {
        return yield* Effect.fail(
          operationError(
            "fleet.distribute",
            new RangeError(`Fleet capacity ${assigned} is smaller than ${items.length} items`),
          ),
        );
      }
      return bots.map((bot, index) => ({
        bot,
        items: buckets[index] ?? [],
      }));
    });
  }
}

function matchesSelector(bot: FleetBot, selector: FleetSelector): boolean {
  const { entry, account } = bot;
  const live = entry.liveState;
  if (!includes(selector.botIds, bot.id)) {
    return false;
  }
  if (
    selector.accountNames !== undefined &&
    !selector.accountNames.some(
      (name) =>
        name.localeCompare(entry.accountName ?? account?.lastKnownName ?? "", undefined, {
          sensitivity: "accent",
        }) === 0,
    )
  ) {
    return false;
  }
  if (
    selector.accountTypes !== undefined &&
    (account === undefined || !selector.accountTypes.includes(account.type))
  ) {
    return false;
  }
  if (selector.online !== undefined && entry.isOnline !== selector.online) {
    return false;
  }
  if (!includes(selector.desiredStates, entry.status?.desiredState)) {
    return false;
  }
  if (!includes(selector.runtimeStates, entry.status?.runtimeState)) {
    return false;
  }
  if (!includes(selector.connectionPhases, entry.connectionPhase)) {
    return false;
  }
  if (!includes(selector.dimensions, live?.dimension)) {
    return false;
  }
  if (
    selector.minimumHealth !== undefined &&
    (live === undefined || live.health < selector.minimumHealth)
  ) {
    return false;
  }
  if (
    selector.maximumHealth !== undefined &&
    (live === undefined || live.health > selector.maximumHealth)
  ) {
    return false;
  }
  if (
    selector.minimumFoodLevel !== undefined &&
    (live === undefined || live.foodLevel < selector.minimumFoodLevel)
  ) {
    return false;
  }
  if (
    selector.maximumPingMs !== undefined &&
    (entry.pingMs === undefined || entry.pingMs > selector.maximumPingMs)
  ) {
    return false;
  }
  if (
    selector.near !== undefined &&
    (live === undefined ||
      (selector.near.dimension !== undefined && live.dimension !== selector.near.dimension) ||
      distanceSquared(live, selector.near) > selector.near.radius * selector.near.radius)
  ) {
    return false;
  }
  return (selector.metadata ?? []).every((condition) => matchesMetadata(bot, condition));
}

function matchesMetadata(bot: FleetBot, condition: FleetMetadataSelector): boolean {
  const namespace = bot.metadata[condition.namespace];
  const present = namespace !== undefined && EffectRecord.has(namespace, condition.key);
  if (condition.exists !== undefined && present !== condition.exists) {
    return false;
  }
  if ("equals" in condition) {
    return present && deepEqual(namespace[condition.key], condition.equals);
  }
  return condition.exists === false || present;
}

function orderBots(bots: FleetBot[], selector: FleetSelector): void {
  const order = selector.orderBy ?? "configured";
  // Random order is applied before this with the Effect Random service.
  if (order === "configured" || order === "random") {
    return;
  }
  if (typeof order === "function") {
    bots.sort(order);
    return;
  }
  bots.sort((left, right) => {
    switch (order) {
      case "name": {
        return (left.entry.accountName ?? left.account?.lastKnownName ?? "").localeCompare(
          right.entry.accountName ?? right.account?.lastKnownName ?? "",
        );
      }
      case "health": {
        return (
          (right.entry.liveState?.health ?? Number.NEGATIVE_INFINITY) -
          (left.entry.liveState?.health ?? Number.NEGATIVE_INFINITY)
        );
      }
      case "distance": {
        // select fails before ordering when near is missing.
        const near = selector.near ?? { x: 0, y: 0, z: 0 };
        return (
          distanceSquared(left.entry.liveState, near) - distanceSquared(right.entry.liveState, near)
        );
      }
    }
    return 0;
  });
}

function metadataRecord(
  namespaces: readonly MinecraftAccountProto["persistentMetadata"][number][],
): Readonly<Record<string, Readonly<Record<string, unknown>>>> {
  return EffectRecord.fromEntries(
    namespaces.map((namespace) => [
      namespace.namespace,
      EffectRecord.fromEntries(
        namespace.entries.map((entry) => [entry.key, valueToUnknown(entry.value)]),
      ),
    ]),
  );
}

function valueToUnknown(value: Value | undefined): unknown {
  if (value === undefined) {
    return undefined;
  }
  switch (value.kind.case) {
    case "nullValue": {
      return null;
    }
    case "numberValue":
    case "stringValue":
    case "boolValue": {
      return value.kind.value;
    }
    case "structValue": {
      return EffectRecord.fromEntries(
        EffectRecord.toEntries(value.kind.value.fields).map(([key, child]) => [
          key,
          valueToUnknown(child),
        ]),
      );
    }
    case "listValue": {
      return value.kind.value.values.map(valueToUnknown);
    }
    case undefined: {
      return undefined;
    }
    default: {
      return value.kind satisfies never;
    }
  }
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    return (
      left.length === right.length && left.every((value, index) => deepEqual(value, right[index]))
    );
  }
  if (isRecord(left) && isRecord(right)) {
    const leftEntries = EffectRecord.toEntries(left);
    const rightRecord = right;
    return (
      leftEntries.length === EffectRecord.keys(rightRecord).length &&
      leftEntries.every(
        ([key, value]) => EffectRecord.has(rightRecord, key) && deepEqual(value, rightRecord[key]),
      )
    );
  }
  return false;
}

function includes<T>(values: readonly T[] | undefined, value: T | undefined): boolean {
  return values === undefined || (value !== undefined && values.includes(value));
}

function distanceSquared(
  point: { x: number; y: number; z: number } | undefined,
  target: FleetPoint,
): number {
  if (point === undefined) {
    return Number.POSITIVE_INFINITY;
  }
  const dx = point.x - target.x;
  const dy = point.y - target.y;
  const dz = point.z - target.z;
  return dx * dx + dy * dy + dz * dz;
}

function normalizeNonNegativeInteger(
  operation: string,
  value: number,
  name: string,
): Effect.Effect<number, SoulFireOperationError> {
  return !Number.isFinite(value) || value < 0
    ? Effect.fail(
        operationError(operation, new RangeError(`${name} must be a non-negative finite number`)),
      )
    : Effect.succeed(Math.floor(value));
}

function taskReport<Result extends DescMessage | undefined>(
  outcomes: readonly FleetTaskOutcome<Result>[],
): FleetTaskReport<Result> {
  return {
    outcomes,
    fulfilled: outcomes.filter(
      (outcome): outcome is Extract<FleetTaskOutcome<Result>, { status: "fulfilled" }> =>
        outcome.status === "fulfilled",
    ),
    rejected: outcomes.filter(
      (outcome): outcome is Extract<FleetTaskOutcome<Result>, { status: "rejected" }> =>
        outcome.status === "rejected",
    ),
  };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
