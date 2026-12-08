import type { DescMessage, MessageInitShape } from "@bufbuild/protobuf";
import type { CallOptions, Client } from "@connectrpc/connect";
import { Effect } from "effect";
import { GeneratedSoulFireWorld } from "./world.generated.js";
import { operationError, type SoulFireOperationError } from "./errors.js";
import { rpc, withSignal } from "./transport.js";

import type {
  BlockSnapshot,
  EntitySnapshot,
  PlayerSnapshot,
} from "./generated/soulfire/domain_pb.js";
import type {
  WorldService,
  RaycastRequestSchema,
  RaycastResponse,
} from "./generated/soulfire/world_pb.js";

type BotScoped<T extends DescMessage> = Omit<
  MessageInitShape<T>,
  "$typeName" | "botId" | "instanceId"
>;

type PlayerRaycastRequest = Omit<BotScoped<typeof RaycastRequestSchema>, "direction" | "origin">;

export class SoulFireWorld extends GeneratedSoulFireWorld {
  private readonly instanceId: string;
  private readonly botId: string;
  private readonly client: Client<typeof WorldService>;

  public constructor(instanceId: string, botId: string, client: Client<typeof WorldService>) {
    super();
    this.instanceId = instanceId;
    this.botId = botId;
    this.client = client;
  }

  protected override worldServiceClient(): Client<typeof WorldService> {
    return this.client;
  }

  protected override scopeValue(source: "bot_id" | "instance_id"): string {
    return source === "bot_id" ? this.botId : this.instanceId;
  }

  public player(options?: CallOptions): Effect.Effect<PlayerSnapshot, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      const response = yield* rpc("SoulFireWorld.player", (signal) =>
        this.client.getPlayerSnapshot(this.scope(), withSignal(options, signal)),
      );
      if (response.player === undefined) {
        return yield* Effect.fail(
          operationError(
            "SoulFireWorld.player",
            new Error("SoulFire did not return a player snapshot"),
          ),
        );
      }
      return response.player;
    });
  }

  /**
   * `raycast` from the bot's eyes, along where it looks.
   */
  public raycastFromPlayer(
    request: PlayerRaycastRequest = {},
    options?: CallOptions,
  ): Effect.Effect<RaycastResponse, SoulFireOperationError> {
    return rpc("SoulFireWorld.raycastFromPlayer", (signal) =>
      this.client.raycast({ ...request, ...this.scope() }, withSignal(options, signal)),
    );
  }

  /**
   * The block the bot looks at, or undefined if none is within
   * `maximumDistance`. `maximumDistance` defaults to 256, which is also the
   * most.
   */
  public blockAtCursor(
    maximumDistance = 256,
    options?: CallOptions,
  ): Effect.Effect<BlockSnapshot | undefined, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      const response = yield* this.raycastFromPlayer(
        { maximumDistance, includeEntities: false },
        options,
      );
      return response.block;
    });
  }

  /**
   * The entity the bot looks at, or undefined if none is within
   * `maximumDistance` or a block is in the way. `maximumDistance` defaults to
   * 3.5.
   */
  public entityAtCursor(
    maximumDistance = 3.5,
    options?: CallOptions,
  ): Effect.Effect<EntitySnapshot | undefined, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      const response = yield* this.raycastFromPlayer(
        { maximumDistance, includeEntities: true },
        options,
      );
      return response.entity;
    });
  }

  private scope(): { instanceId: string; botId: string } {
    return { instanceId: this.instanceId, botId: this.botId };
  }
}
