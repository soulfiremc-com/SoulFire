import type { DescMessage, MessageInitShape } from "@bufbuild/protobuf";
import type { CallOptions, Client } from "@connectrpc/connect";
import { Effect, Stream } from "effect";
import { GeneratedSoulFireProtocol } from "./protocol.generated.js";
import type { SoulFireOperationError } from "./errors.js";
import { rpc, rpcStream, withSignal } from "./transport.js";

import type {
  BotProtocolService,
  RawPacketEvent,
  WatchPacketsRequestSchema,
} from "./generated/soulfire/protocol_pb.js";

type BotScoped<T extends DescMessage> = Omit<
  MessageInitShape<T>,
  "$typeName" | "botId" | "instanceId"
>;

export type WatchPacketsOptions = BotScoped<typeof WatchPacketsRequestSchema> & {
  call?: CallOptions;
};

export interface SendRawPacketOptions {
  call?: CallOptions;
  expectedName?: string;
}

/**
 * Advanced access to SoulFire's native Minecraft packet codec.
 *
 * Encoded bytes use the native protocol reported by {@link info}, not the
 * remote server protocol. SoulFire applies ViaVersion translation afterward.
 */
export class SoulFireProtocol extends GeneratedSoulFireProtocol {
  private readonly instanceId: string;
  private readonly botId: string;
  private readonly client: Client<typeof BotProtocolService>;

  public constructor(instanceId: string, botId: string, client: Client<typeof BotProtocolService>) {
    super();
    this.instanceId = instanceId;
    this.botId = botId;
    this.client = client;
  }

  protected override botProtocolServiceClient(): Client<typeof BotProtocolService> {
    return this.client;
  }

  protected override scopeValue(source: "bot_id" | "instance_id"): string {
    return source === "bot_id" ? this.botId : this.instanceId;
  }

  public packets(
    options: WatchPacketsOptions = {},
  ): Stream.Stream<RawPacketEvent, SoulFireOperationError> {
    return Stream.unwrap(
      Effect.sync(() => {
        const { call, ...request } = options;
        return rpcStream("SoulFireProtocol.packets", (signal) =>
          this.client.watchPackets({ ...request, ...this.scope() }, withSignal(call, signal)),
        );
      }),
    );
  }

  public send(
    encodedPacket: Uint8Array,
    options: SendRawPacketOptions = {},
  ): Effect.Effect<
    {
      name: string;
      encodedBytes: number;
    },
    SoulFireOperationError
  > {
    return Effect.gen({ self: this }, function* () {
      const response = yield* rpc("SoulFireProtocol.send", (signal) =>
        this.client.sendRawPacket(
          {
            ...this.scope(),
            encodedPacket,
            ...(options.expectedName === undefined ? {} : { expectedName: options.expectedName }),
          },
          withSignal(options.call, signal),
        ),
      );
      return {
        name: response.name,
        encodedBytes: response.encodedBytes,
      };
    });
  }

  private scope(): { instanceId: string; botId: string } {
    return { instanceId: this.instanceId, botId: this.botId };
  }
}
