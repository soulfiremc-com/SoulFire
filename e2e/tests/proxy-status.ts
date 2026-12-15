import net from "node:net";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- the CONNECT proxy fixture pipes node:net sockets through a stream Transform that delays the first upstream chunk
import { Transform } from "node:stream";
import { create, fromJson } from "@bufbuild/protobuf";
import { ValueSchema } from "@bufbuild/protobuf/wkt";
import { rpcStream } from "@soulfiremc/sdk";
import { ProxyProtoSchema, ProxyProto_Type } from "@soulfiremc/sdk/generated/soulfire/common_pb";
import { ProxyCheckService } from "@soulfiremc/sdk/generated/soulfire/proxy-check_pb";
import { Config, Effect, Record as EffectRecord, Stream } from "effect";
import { randomUuid, CheckFailed, check, type E2ETest } from "../harness.ts";

export default {
  name: "proxy-status",
  run: ({ bot, client }) =>
    Effect.gen(function* () {
      const result = yield* Config.String("SOULFIRE_E2E_MINECRAFT_PORT").pipe(
        Config.withDefault("25566"),
        Effect.orDie,
      );
      const targetPort = Number(result);
      const sockets = new Set<net.Socket>();
      let requests = 0;
      let rejectConnection = false;
      const proxy = net.createServer((socket) => {
        sockets.add(socket);
        let data = Buffer.alloc(0);
        const receive = (chunk: Buffer) => {
          data = Buffer.concat([data, chunk]);
          if (data.length > 4096) {
            socket.destroy();
            return;
          }
          const end = data.indexOf("\r\n\r\n");
          if (end === -1) return;
          socket.removeListener("data", receive);
          requests++;
          if (rejectConnection) {
            socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
            return;
          }
          const upstream = net.connect(targetPort, "127.0.0.1");
          sockets.add(upstream);
          let first = true;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const delayed = new Transform({
            transform(bytes: Buffer, _encoding, done) {
              if (first) {
                first = false;
                // oxlint-disable-next-line effecttsgo/global-timers -- the Transform callback runs outside Effect, and its destroy hook clears this timer
                timer = setTimeout(() => {
                  timer = undefined;
                  done(null, bytes);
                }, 250);
              } else {
                done(null, bytes);
              }
            },
            destroy(error, done) {
              if (timer) clearTimeout(timer);
              done(error);
            },
          });
          const close = () => {
            sockets.delete(socket);
            sockets.delete(upstream);
            delayed.destroy();
            socket.destroy();
            upstream.destroy();
          };
          upstream.on("error", close);
          upstream.on("close", close);
          delayed.on("error", close);
          socket.on("close", close);
          upstream.once("connect", () => {
            socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
            if (data.length > end + 4) upstream.write(data.subarray(end + 4));
            socket.pipe(upstream);
            upstream.pipe(delayed);
            delayed.pipe(socket);
          });
        };
        socket.on("data", receive);
        socket.on("error", () => {
          socket.destroy();
        });
        socket.on("close", () => {
          sockets.delete(socket);
        });
      });
      yield* Effect.acquireRelease(
        Effect.callback<undefined, CheckFailed>((resume) => {
          proxy.once("error", (cause) => {
            resume(Effect.fail(CheckFailed.make({ message: String(cause) })));
          });
          proxy.listen(0, "127.0.0.1", () => {
            resume(Effect.undefined);
          });
        }),
        () =>
          Effect.callback<undefined>((resume) => {
            for (const socket of sockets) socket.destroy();
            proxy.close(() => {
              resume(Effect.undefined);
            });
          }),
      );
      const instance = yield* Effect.acquireRelease(
        client.getOrCreateInstance(`Proxy status ${randomUuid().slice(0, 8)}`, {
          server: `127.0.0.1:${targetPort}`,
        }),
        (created) => created.delete().pipe(Effect.orDie),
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
      const address = proxy.address();
      if (address === null || typeof address === "string")
        return yield* CheckFailed.make({ message: "The test proxy did not expose a TCP port" });
      const port = address.port;
      for (let attempt = 0; attempt < 4; attempt++) {
        const expectValid = attempt !== 3;
        rejectConnection = !expectValid;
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
      yield* check(requests === 4, "Status checks did not traverse the proxy");
      yield* bot.world.player();
      return undefined;
    }).pipe(Effect.scoped),
} satisfies E2ETest;
