import type { DescMessage, MessageInitShape } from "@bufbuild/protobuf";
import type { CallOptions, Client } from "@connectrpc/connect";
import { Effect, type Scope } from "effect";
import { GeneratedSoulFireInventory } from "./inventory.generated.js";
import { operationError, ResponseError, type SoulFireOperationError } from "./errors.js";
import { rpc, withSignal } from "./transport.js";
import { itemSelector } from "./selectors.js";

import type { BlockPositionSchema } from "./generated/soulfire/common_pb.js";
import {
  InventoryArea,
  InventoryRecommendationKind,
  type InventoryService,
  type ContainerSnapshot,
  type CountItemsRequestSchema,
  type InventoryItemRecommendation,
  type InventoryMutationResponse,
  type RankInventoryItemsRequestSchema,
  type RankInventoryItemsResponse,
  type TransferItemsRequestSchema,
} from "./generated/soulfire/inventory_pb.js";

type InventoryRequest<T extends DescMessage> = Omit<MessageInitShape<T>, "$typeName" | "scope">;

export interface ContainerMutationOptions {
  call?: CallOptions;
  idempotencyKey?: string;
}

export type InventoryRankOptions = Omit<
  InventoryRequest<typeof RankInventoryItemsRequestSchema>,
  "kind"
>;

export type InventoryRankingOptions = Omit<InventoryRankOptions, "equipmentSlot" | "targetBlock">;

/**
 * A block container opened with `inventory.open`. `await using` closes it.
 */
export class SoulFireContainer {
  private readonly scope: { instanceId: string; botId: string };
  private readonly client: Client<typeof InventoryService>;
  private readonly actionOptions: (options?: CallOptions) => CallOptions | undefined;
  private current: ContainerSnapshot;

  #closed = false;

  public constructor(
    scope: { instanceId: string; botId: string },
    client: Client<typeof InventoryService>,
    actionOptions: (options?: CallOptions) => CallOptions | undefined,
    current: ContainerSnapshot,
  ) {
    this.scope = scope;
    this.client = client;
    this.actionOptions = actionOptions;
    this.current = current;
  }

  public get snapshot(): Readonly<ContainerSnapshot> {
    return this.current;
  }

  public get closed(): boolean {
    return this.#closed;
  }

  /**
   * Throws `SoulFireContainerClosedError` if the container was closed in the
   * meantime.
   */

  public refresh(options?: CallOptions): Effect.Effect<ContainerSnapshot, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      yield* this.requireOpen("SoulFireContainer.refresh");
      const response = yield* rpc("SoulFireContainer.refresh", (signal) =>
        this.client.getContainerSnapshot({ scope: this.scope }, withSignal(options, signal)),
      );
      if (
        response.container === undefined ||
        response.container.containerId !== this.current.containerId ||
        response.container.menuId !== this.current.menuId
      ) {
        this.#closed = true;
        return yield* Effect.fail(
          operationError(
            "SoulFireContainer.refresh",
            new SoulFireContainerClosedError(this.current.containerId),
          ),
        );
      }
      this.current = response.container;
      return this.current;
    });
  }

  /**
   * Moves `count` items matching `selector` from the player's inventory into
   * the container. Fails if fewer are available, they don't fit, or another
   * menu replaced the container.
   */
  public deposit(
    selector: InventoryRequest<typeof TransferItemsRequestSchema>["selector"],
    count: number,
    options: ContainerMutationOptions = {},
  ): Effect.Effect<ContainerSnapshot, SoulFireOperationError> {
    return this.transfer(selector, count, InventoryArea.PLAYER, InventoryArea.CONTAINER, options);
  }

  /**
   * Moves `count` items matching `selector` from the container into the
   * player's inventory. Fails if fewer are available, they don't fit, or
   * another menu replaced the container.
   */
  public withdraw(
    selector: InventoryRequest<typeof TransferItemsRequestSchema>["selector"],
    count: number,
    options: ContainerMutationOptions = {},
  ): Effect.Effect<ContainerSnapshot, SoulFireOperationError> {
    return this.transfer(selector, count, InventoryArea.CONTAINER, InventoryArea.PLAYER, options);
  }

  public close(
    options: ContainerMutationOptions = {},
  ): Effect.Effect<ContainerSnapshot, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      if (this.#closed) {
        return this.current;
      }
      const response = yield* rpc("SoulFireContainer.close", (signal) =>
        this.client.closeSemanticContainer(
          {
            scope: this.scope,
            containerId: this.current.containerId,
            ...(options.idempotencyKey === undefined
              ? {}
              : { idempotencyKey: options.idempotencyKey }),
          },
          withSignal(this.actionOptions(options.call), signal),
        ),
      );
      this.#closed = true;
      this.current = yield* requireContainer("SoulFireContainer.close", response);
      return this.current;
    });
  }

  private transfer(
    selector: InventoryRequest<typeof TransferItemsRequestSchema>["selector"],
    count: number,
    from: InventoryArea,
    to: InventoryArea,
    options: ContainerMutationOptions,
  ): Effect.Effect<ContainerSnapshot, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      yield* this.requireOpen("SoulFireContainer.transfer");
      const response = yield* rpc("SoulFireContainer.transfer", (signal) =>
        this.client.transferItems(
          {
            scope: this.scope,
            selector,
            count,
            from,
            to,
            // Servers that predate menu ids (0) check the revision instead.
            ...(this.current.menuId === 0n
              ? { expectedRevision: this.current.revision }
              : { menuId: this.current.menuId }),
            ...(options.idempotencyKey === undefined
              ? {}
              : { idempotencyKey: options.idempotencyKey }),
          },
          withSignal(this.actionOptions(options.call), signal),
        ),
      );
      this.current = yield* requireContainer("SoulFireContainer.transfer", response);
      return this.current;
    });
  }

  private requireOpen(operation: string): Effect.Effect<void, SoulFireOperationError> {
    return Effect.suspend(() =>
      this.#closed
        ? Effect.fail(
            operationError(operation, new SoulFireContainerClosedError(this.current.containerId)),
          )
        : Effect.void,
    );
  }
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- SoulFireContainerClosedError is a published @soulfiremc/sdk export; changing its base class or constructor would break callers
export class SoulFireContainerClosedError extends Error {
  public readonly containerId: number;

  public constructor(containerId: number) {
    super(`Container ${containerId} is already closed`);
    this.containerId = containerId;

    this.name = "SoulFireContainerClosedError";
  }
}

/**
 * The inventory and the menu the bot has open. `move`, `transfer`, `toss`,
 * `selectHotbar`, `equip` and `unequip` take an optional `expectedRevision`:
 * when not 0, they fail with ABORTED if the menu changed since that revision.
 */
export class SoulFireInventory extends GeneratedSoulFireInventory {
  private readonly instanceId: string;
  private readonly botId: string;
  private readonly client: Client<typeof InventoryService>;
  private readonly actionOptions: (options?: CallOptions) => CallOptions | undefined;

  public constructor(
    instanceId: string,
    botId: string,
    client: Client<typeof InventoryService>,
    actionOptions: (options?: CallOptions) => CallOptions | undefined,
  ) {
    super();
    this.instanceId = instanceId;
    this.botId = botId;
    this.client = client;
    this.actionOptions = actionOptions;
  }

  protected override inventoryServiceClient(): Client<typeof InventoryService> {
    return this.client;
  }

  protected override scopeValue(source: "bot_id" | "instance_id"): string {
    return source === "bot_id" ? this.botId : this.instanceId;
  }

  protected override controlCallOptions(options: CallOptions | undefined): CallOptions | undefined {
    return this.actionOptions(options);
  }

  /**
   * The open menu (the player's inventory when no container is open), with
   * every slot.
   */
  /**
   * The open menu (the player's inventory when no container is open), with
   * every slot.
   */
  public snapshot(options?: CallOptions): Effect.Effect<ContainerSnapshot, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      const response = yield* rpc("SoulFireInventory.snapshot", (signal) =>
        this.client.getContainerSnapshot({ scope: this.scope() }, withSignal(options, signal)),
      );
      if (response.container === undefined) {
        return yield* Effect.fail(
          operationError(
            "SoulFireInventory.snapshot",
            new Error("SoulFire did not return a container snapshot"),
          ),
        );
      }
      return response.container;
    });
  }

  /**
   * Items matching `selector` in `areas`. No `areas` means container, main,
   * hotbar, armor, offhand and crafting slots.
   */
  public count(
    request: string | InventoryRequest<typeof CountItemsRequestSchema>,
    options?: CallOptions,
  ): Effect.Effect<bigint, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      const normalized =
        typeof request === "string"
          ? {
              selector: yield* Effect.fromResult(itemSelector(request)).pipe(
                Effect.mapError((cause) => operationError("SoulFireInventory.count", cause)),
              ),
            }
          : request;
      const response = yield* rpc("SoulFireInventory.count", (signal) =>
        this.client.countItems({ ...normalized, scope: this.scope() }, withSignal(options, signal)),
      );
      return response.count;
    });
  }

  /**
   * Candidates for `kind`, best first, with the factors behind each score.
   * `limit` defaults to 10 (at most 100); `areas` default to main, hotbar,
   * armor and offhand.
   */
  public rank(
    kind: InventoryRecommendationKind,
    options: InventoryRankOptions = {},
    call?: CallOptions,
  ): Effect.Effect<RankInventoryItemsResponse, SoulFireOperationError> {
    return rpc("SoulFireInventory.rank", (signal) =>
      this.client.rankInventoryItems(
        { ...options, kind, scope: this.scope() },
        withSignal(call, signal),
      ),
    );
  }

  /**
   * The best tool for breaking the block at `targetBlock`.
   */
  public bestTool(
    targetBlock: MessageInitShape<typeof BlockPositionSchema>,
    options: InventoryRankingOptions = {},
    call?: CallOptions,
  ): Effect.Effect<InventoryItemRecommendation | undefined, SoulFireOperationError> {
    return this.best(InventoryRecommendationKind.TOOL, { ...options, targetBlock }, call);
  }

  public bestWeapon(
    options: InventoryRankingOptions = {},
    call?: CallOptions,
  ): Effect.Effect<InventoryItemRecommendation | undefined, SoulFireOperationError> {
    return this.best(InventoryRecommendationKind.MELEE_WEAPON, options, call);
  }

  public bestArmor(
    equipmentSlot: "head" | "chest" | "legs" | "feet",
    options: InventoryRankingOptions = {},
    call?: CallOptions,
  ): Effect.Effect<InventoryItemRecommendation | undefined, SoulFireOperationError> {
    return this.best(InventoryRecommendationKind.ARMOR, { ...options, equipmentSlot }, call);
  }

  public bestFood(
    options: InventoryRankingOptions = {},
    call?: CallOptions,
  ): Effect.Effect<InventoryItemRecommendation | undefined, SoulFireOperationError> {
    return this.best(InventoryRecommendationKind.FOOD, options, call);
  }

  public bestScaffold(
    options: InventoryRankingOptions = {},
    call?: CallOptions,
  ): Effect.Effect<InventoryItemRecommendation | undefined, SoulFireOperationError> {
    return this.best(InventoryRecommendationKind.SCAFFOLD, options, call);
  }

  /**
   * Opens the container block at `position`. Times out after 10 s.
   */
  public open(
    position: MessageInitShape<typeof BlockPositionSchema>,
    options: ContainerMutationOptions = {},
  ): Effect.Effect<SoulFireContainer, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      const scope = this.scope();
      const response = yield* rpc("SoulFireInventory.open", (signal) =>
        this.client.openBlockContainer(
          {
            scope,
            position,
            ...(options.idempotencyKey === undefined
              ? {}
              : { idempotencyKey: options.idempotencyKey }),
          },
          withSignal(this.actionOptions(options.call), signal),
        ),
      );
      const result = yield* requireContainer("SoulFireInventory.open", response);
      return new SoulFireContainer(scope, this.client, this.actionOptions, result);
    });
  }

  private best(
    kind: InventoryRecommendationKind,
    options: Omit<InventoryRequest<typeof RankInventoryItemsRequestSchema>, "kind">,
    call?: CallOptions,
  ): Effect.Effect<InventoryItemRecommendation | undefined, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      const response = yield* rpc("SoulFireInventory.best", (signal) =>
        this.client.rankInventoryItems(
          {
            ...options,
            kind,
            limit: 1,
            scope: this.scope(),
          },
          withSignal(call, signal),
        ),
      );
      return response.recommendations[0];
    });
  }

  private scope(): { instanceId: string; botId: string } {
    return { instanceId: this.instanceId, botId: this.botId };
  }
  public openScoped(
    ...args: Parameters<SoulFireInventory["open"]>
  ): Effect.Effect<SoulFireContainer, SoulFireOperationError, Scope.Scope> {
    return Effect.acquireRelease(this.open(...args), (container) =>
      container
        .close()
        .pipe(
          Effect.catch((cause) =>
            Effect.logError("Failed to close the inventory container").pipe(
              Effect.andThen(Effect.die(cause)),
            ),
          ),
        ),
    );
  }
}

function requireContainer(
  operation: string,
  response: InventoryMutationResponse,
): Effect.Effect<ContainerSnapshot, SoulFireOperationError> {
  return response.container === undefined
    ? Effect.fail(
        operationError(
          operation,
          new ResponseError({ message: "SoulFire did not return a container snapshot" }),
        ),
      )
    : Effect.succeed(response.container);
}
