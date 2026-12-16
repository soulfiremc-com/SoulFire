import { Config, DateTime, Effect, Option, Stream } from "effect";
import { SoulFire } from "../src/node.js";

// Use the SoulFire gRPC-Web address here, not the Minecraft address.
// #region collectWithClient
export const collectWithClient = SoulFire.scoped(
  Effect.gen(function* () {
    const token = yield* Config.option(Config.String("SOULFIRE_TOKEN"));
    const client = yield* SoulFire.connect({
      baseUrl: "http://localhost:38765",
      token: () => Option.getOrUndefined(token),
    });
    const instance = yield* client.getOrCreateInstance("reference-example", {
      server: "localhost:25565",
    });
    const bot = yield* instance.getOrCreateBot("Builder", {
      username: "Builder",
      readyTimeoutMs: 30_000,
    });
    const result = yield* bot.collect("#minecraft:logs", { count: 16 });
    yield* Effect.logInfo(result);
  }),
);
// #endregion collectWithClient

// #region collectWithTaskHandle
export const collectWithTaskHandle = SoulFire.scoped(
  Effect.gen(function* () {
    const bot = yield* SoulFire.createBot({
      server: "localhost:25565",
      username: "Builder",
    });
    const now = yield* DateTime.now;
    const task = yield* bot.tasks.collectBlocks([], {
      tags: ["minecraft:logs"],
      count: 16,
      deadline: now.pipe(DateTime.add({ minutes: 2 }), DateTime.toDateUtc),
    });
    yield* Effect.logInfo(`Accepted task ${task.id}`);
    const result = yield* task.result();
    yield* Effect.logInfo(result);
  }),
);
// #endregion collectWithTaskHandle

// #region collectWithProgress
export const collectWithProgress = SoulFire.scoped(
  Effect.gen(function* () {
    const bot = yield* SoulFire.createBot({
      server: "localhost:25565",
      username: "Builder",
    });
    yield* bot.tasks
      .runCollectBlocks([], {
        tags: ["minecraft:logs"],
        count: 16,
      })
      .pipe(Stream.runForEach((event) => Effect.logInfo(event.task?.summary ?? "Task update")));
  }),
);
// #endregion collectWithProgress

// Choose one workflow and run it at your application's boundary:
// await Effect.runPromise(collectWithClient);
