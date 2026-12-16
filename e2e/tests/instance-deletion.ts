import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import { Code } from "@connectrpc/connect";
import { rpcStream, type SoulFireClient, type SoulFireInstance } from "@soulfiremc/sdk";
import { ScriptService } from "@soulfiremc/sdk/generated/soulfire/script_pb";
import { Cause, Effect, FileSystem, Path, Queue, Stream } from "effect";
import {
  cleanupAfterTest,
  call,
  randomUuid,
  CheckFailed,
  check,
  type E2ETest,
  eventually,
  expectRejected,
  failCheck,
  rcon,
} from "../harness.ts";

const deleteInstanceWithScripts = (client: SoulFireClient, instance: SoulFireInstance) =>
  Effect.gen(function* () {
    const scripts = client.service(ScriptService);
    const active = yield* call((signal) =>
      scripts.createScript(
        { instanceId: instance.id, name: "Active deletion fixture", paused: true },
        { signal },
      ),
    );
    const paused = yield* call((signal) =>
      scripts.createScript(
        { instanceId: instance.id, name: "Paused deletion fixture", paused: true },
        { signal },
      ),
    );
    if (!active.script || !paused.script) {
      return yield* failCheck("Deletion scripts were not created");
    }
    const activeId = active.script.id;
    const events = yield* rpcStream("script.activateScript", (signal) =>
      scripts.activateScript(
        { instanceId: instance.id, scriptId: activeId },
        { signal, timeoutMs: 10_000 },
      ),
    ).pipe(Stream.toQueue({ capacity: 1 }));
    // A finished stream yields `undefined`.
    const next = Queue.take(events).pipe(Effect.catchIf(Cause.isDone, () => Effect.undefined));
    const started = yield* next;
    yield* check(started?.event.case === "scriptStarted", "The deletion script did not start");
    yield* instance.delete();
    const stopped = yield* next;
    yield* check(
      stopped?.event.case === "scriptCompleted" && !stopped.event.value.success,
      "Instance deletion did not cancel its script",
    );
    yield* check((yield* next) === undefined, "The deleted script's stream did not close");
    for (const scriptId of [activeId, paused.script.id]) {
      yield* expectRejected(
        Code.NotFound,
        (signal) => scripts.getScript({ instanceId: instance.id, scriptId }, { signal }),
        "Instance deletion left a script record behind",
      );
    }
    return undefined;
  }).pipe(
    Effect.scoped,
    Effect.mapError((error) =>
      CheckFailed.make({ message: `Script cleanup failed: ${error.message}` }),
    ),
  );

export default {
  name: "instance-deletion",
  run: ({ bot, client }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const exists = (storage: string) =>
        fs.exists(storage).pipe(Effect.orElseSucceed(() => false));
      const directory = client.localServer?.runDirectory;
      if (!directory)
        return yield* CheckFailed.make({
          message: "Deletion test requires the local SoulFire runtime",
        });
      const settings = (yield* client.instance(bot.instanceId).info()).config?.settings;
      if (!settings)
        return yield* CheckFailed.make({ message: "The source instance has no settings" });
      for (let attempt = 0; attempt < 3; attempt++) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const suffix = randomUuid().slice(0, 8);
            const name = `Delete_${suffix}`;
            const instance = yield* Effect.acquireRelease(
              client.getOrCreateInstance(`e2e-delete-${suffix}`),
              (created) => created.delete().pipe(cleanupAfterTest),
            );
            for (const namespace of settings) {
              for (const entry of namespace.entries) {
                yield* instance.setConfigEntry({
                  namespace: namespace.namespace,
                  key: entry.key,
                  value: entry.value,
                });
              }
            }
            const target = yield* instance.getOrCreateBot(name, { start: false });
            yield* target.start();
            yield* target.connect({ readyTimeoutMs: 30_000 });
            const directories = ["client-data", "object-storage"].map((root) =>
              path.join(directory, root, `instance-${instance.id}`),
            );
            const createdStorage = yield* Effect.forEach(directories, exists, { concurrency: 1 });
            yield* check(
              createdStorage.every(Boolean),
              "The connected instance did not create its storage",
            );
            // Exercise deletion after the one-second settings cache can expire.
            yield* Effect.sleep("1500 millis");
            yield* deleteInstanceWithScripts(client, instance);
            yield* check(
              !(yield* client.instances()).some((entry) => entry.id === instance.id),
              "Deleted profile remains in the database",
            );
            const remainingStorage = yield* Effect.forEach(directories, exists, { concurrency: 1 });
            yield* check(
              !remainingStorage.some(Boolean),
              "Instance deletion left native client or object storage behind",
            );
            yield* eventually(
              rcon("list").pipe(
                Effect.flatMap((players) =>
                  check(!players.includes(name), "Deleted bot remains connected to vanilla"),
                ),
              ),
              "5 seconds",
            );
            yield* check(
              (yield* bot.info()).liveState !== undefined,
              "Deleting another instance disconnected the original bot",
            );
          }),
        );
      }
      return undefined;
    }).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer])),
} satisfies E2ETest;
