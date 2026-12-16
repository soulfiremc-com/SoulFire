import { NodeSocket, NodeSocketServer } from "@effect/platform-node";
import { create, fromJson } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { rpcStream } from "@soulfiremc/sdk";
import { ProxyProtoSchema, ProxyProto_Type } from "@soulfiremc/sdk/generated/soulfire/common_pb";
import { ProxyCheckService } from "@soulfiremc/sdk/generated/soulfire/proxy-check_pb";
import { Effect, Record as EffectRecord, Stream } from "effect";
import { Socket } from "effect/socket";
import {
  minecraftPort,
  requireWorldReset,
  randomUuid,
  CheckFailed,
  check,
  type E2ETest,
} from "../harness.ts";

interface ProxyState {
  requests: number;
  rejectConnection: boolean;
}

// Answers one HTTP CONNECT request. The first upstream chunk reaches the client 250 ms late, so
// the proxy check must wait for a delayed status reply instead of treating it as a failure.
const relayConnect = Effect.fn("relayConnect")(
  function* (socket: Socket.Socket, targetPort: number, state: ProxyState) {
    const pull = yield* Socket.readerBytes(socket);
    const writer = yield* socket.writer;
    let data = Buffer.alloc(0);
    let end = -1;
    while (end === -1) {
      const chunks = yield* pull;
      data = Buffer.concat([data, ...chunks]);
      if (data.length > 4096)
        return yield* CheckFailed.make({ message: "The CONNECT request header is too long" });
      end = data.indexOf("\r\n\r\n");
    }
    state.requests++;
    if (state.rejectConnection) {
      return yield* writer.write("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
    }
    const upstream = yield* NodeSocket.makeNet({ host: "127.0.0.1", port: targetPort });
    const upstreamPull = yield* Socket.readerBytes(upstream);
    const upstreamWriter = yield* upstream.writer;
    yield* writer.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (data.length > end + 4) yield* upstreamWriter.write(data.subarray(end + 4));
    const clientToUpstream = pull.pipe(Effect.flatMap(upstreamWriter.writeAll), Effect.forever);
    const upstreamToClient = Effect.gen(function* () {
      const first = yield* upstreamPull;
      yield* Effect.sleep("250 millis");
      yield* writer.writeAll(first);
      return yield* upstreamPull.pipe(Effect.flatMap(writer.writeAll), Effect.forever);
    });
    return yield* Effect.raceFirst(clientToUpstream, upstreamToClient);
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.asVoid,
      Effect.catch((error) => Effect.logDebug("Proxy connection closed", error)),
    ),
);

// Starts a local HTTP CONNECT proxy to the Minecraft server and returns its port.
const startConnectProxy = Effect.fn("startConnectProxy")(function* (
  targetPort: number,
  state: ProxyState,
) {
  const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 0 }).pipe(
    Effect.mapError((cause) => CheckFailed.make({ message: String(cause) })),
  );
  yield* server.run((socket) => relayConnect(socket, targetPort, state)).pipe(Effect.forkScoped);
  if (server.address._tag === "UnixPathAddress")
    return yield* CheckFailed.make({ message: "The test proxy did not expose a TCP port" });
  return server.address.port;
});

export default {
  name: "proxy-status",
  run: ({ bot, client }) =>
    Effect.gen(function* () {
      const targetPort = yield* minecraftPort;
      const state: ProxyState = { requests: 0, rejectConnection: false };
      const port = yield* startConnectProxy(targetPort, state);
      const instance = yield* Effect.acquireRelease(
        client.getOrCreateInstance(`Proxy status ${randomUuid().slice(0, 8)}`, {
          server: `127.0.0.1:${targetPort}`,
        }),
        (created) => created.delete().pipe(requireWorldReset),
      );
      for (const [key, value] of EffectRecord.toEntries({
        "proxy-check-address": `127.0.0.1:${targetPort}`,
        "proxy-check-timeout": 3,
      })) {
        yield* instance.setConfigEntry({
          namespace: "proxy",
          key,
          value: fromJson(ValueSchema, value),
        });
      }
      for (let attempt = 0; attempt < 4; attempt++) {
        const expectValid = attempt !== 3;
        state.rejectConnection = !expectValid;
        const valid = yield* rpcStream("proxyCheck.check", (signal) =>
          client.service(ProxyCheckService).check(
            {
              instanceId: instance.id,
              proxy: [
                create(ProxyProtoSchema, {
                  type: ProxyProto_Type.HTTP,
                  address: `inet://127.0.0.1:${port}`,
                }),
              ],
            },
            { signal, timeoutMs: 10_000 },
          ),
        ).pipe(
          Stream.runCollect,
          Effect.mapBoth({
            onFailure: (error) => CheckFailed.make({ message: error.message }),
            onSuccess: (responses) => {
              const results = responses.flatMap((response) =>
                response.data.case === "single" ? [response.data.value.valid] : [],
              );
              return results.length === 1 && results[0] === expectValid;
            },
          }),
        );
        yield* check(
          valid,
          "Proxy checking did not distinguish delayed status replies from failed connections",
        );
      }
      yield* check(state.requests === 4, "Status checks did not traverse the proxy");
      yield* bot.world.player();
      return undefined;
    }).pipe(Effect.scoped),
} satisfies E2ETest;
