import { rpcStream } from "@soulfiremc/sdk";
import { PovService } from "@soulfiremc/sdk/generated/soulfire/pov_pb";
import { BotTaskService, BotTaskStatus } from "@soulfiremc/sdk/generated/soulfire/task_pb";
import { Effect, Stream } from "effect";
import {
  requireWorldReset,
  cleanupAfterTest,
  randomUuid,
  BOT_NAME,
  CheckFailed,
  check,
  type E2ETest,
  eventually,
  placeBot,
  rcon,
  call,
} from "../harness.ts";

export default {
  name: "auto-eat",
  run: ({ bot, client }) => {
    const plugin = (enabled: boolean) =>
      client.instance(bot.instanceId).setConfigEntry({
        namespace: "auto-eat",
        key: "enabled",
        value: { kind: { case: "boolValue", value: enabled } },
      });
    return Effect.gen(function* () {
      const difficultyText = yield* rcon("difficulty");
      const previousDifficulty = /difficulty is (Peaceful|Easy|Normal|Hard)/u
        .exec(difficultyText)?.[1]
        ?.toLowerCase();
      yield* check(!!previousDifficulty, "Cannot determine the difficulty to restore");
      const failures: string[] = [];
      yield* Effect.gen(function* () {
        yield* rcon("difficulty hard");
        yield* rcon("forceload add 864 0");
        yield* rcon("fill 864 63 0 868 63 4 stone");
        yield* rcon(`gamemode survival ${BOT_NAME}`);
        yield* placeBot(bot, { x: 866.5, y: 64, z: 2.5 });
        for (const [mode, item] of [
          ["sdk", "bread"],
          ["sdk", "dried_kelp"],
          ["sdk-handoff", "dried_kelp"],
          ["plugin", "bread"],
        ]) {
          yield* plugin(false);
          yield* rcon(`clear ${BOT_NAME}`, { check: false });
          yield* rcon(`effect give ${BOT_NAME} instant_health 1 100 true`);
          yield* rcon(`effect give ${BOT_NAME} saturation 1 255 true`);
          yield* Effect.sleep("1100 millis");
          yield* rcon(`effect give ${BOT_NAME} hunger 10 255 true`);
          yield* eventually(
            bot
              .info()
              .pipe(
                Effect.flatMap((info) =>
                  check(
                    !!info.liveState && info.liveState.foodLevel <= 10,
                    "The hunger fixture never took effect",
                  ),
                ),
              ),
            "10 seconds",
            "100 millis",
          );
          yield* rcon(`effect clear ${BOT_NAME} hunger`);
          const giveFood = rcon(
            `item replace entity ${BOT_NAME} hotbar.0 with minecraft:${item} 3`,
          );
          yield* bot.selectHotbar(0);
          // Start the handoff task without food so it waits while its POV initializes.
          if (mode !== "sdk-handoff") {
            yield* giveFood;
            yield* eventually(
              bot.inventoryState().pipe(
                Effect.flatMap((state) =>
                  check(
                    state.slots.some(
                      (slot) =>
                        slot.slot === 36 && slot.itemId === `minecraft:${item}` && slot.count === 3,
                    ),
                    "The food fixture never reached the bot",
                  ),
                ),
              ),
              "5 seconds",
            );
          }
          if (mode !== "plugin") {
            const task = yield* bot.tasks.autoEat([], { checkIntervalTicks: 1, maximumMeals: 1 });
            if (mode === "sdk-handoff") {
              const pov = client.service(PovService);
              const sessionId = randomUuid();
              let sequence = 0n;
              let tookControl = false;
              const input = (inputToken: string, captured: boolean) =>
                call((signal) =>
                  pov.input(
                    {
                      sessionId,
                      inputToken,
                      sequence: ++sequence,
                      width: 640,
                      height: 480,
                      captured,
                    },
                    { signal },
                  ),
                );
              // The first frame supplies the input token. Stopping after it closes the stream.
              yield* rpcStream("pov.watch", (signal) =>
                pov.watch(
                  {
                    instanceId: bot.instanceId,
                    botId: bot.id,
                    sessionId,
                    width: 640,
                    height: 480,
                    maxFps: 15,
                  },
                  { signal, timeoutMs: 10_000 },
                ),
              ).pipe(
                Stream.runForEachWhile((frame) =>
                  Effect.gen(function* () {
                    yield* giveFood;
                    yield* eventually(
                      bot.inventoryState().pipe(
                        Effect.flatMap((state) =>
                          check(
                            state.slots.some((slot) => slot.slot === 36 && slot.count === 2),
                            "The meal never completed before control takeover",
                          ),
                        ),
                      ),
                      "5 seconds",
                      "20 millis",
                    );
                    const active = yield* call((signal) =>
                      client.service(BotTaskService).getBotTask({ taskId: task.id }, { signal }),
                    );
                    yield* check(
                      active.status === BotTaskStatus.RUNNING,
                      "Control takeover missed the active meal",
                    );
                    yield* input(frame.inputToken, true);
                    tookControl = true;
                    yield* Effect.sleep(300);
                    yield* input(frame.inputToken, false);
                    return false;
                  }),
                ),
                Effect.andThen(
                  Effect.suspend(() =>
                    check(tookControl, "No frame was available for control takeover"),
                  ),
                ),
                Effect.mapError((error) =>
                  CheckFailed.make({ message: `POV control takeover failed: ${error.message}` }),
                ),
              );
            }
            const result = yield* task.result({ call: { timeoutMs: 10_000 } });
            if (result.mealsEaten !== 1)
              failures.push(`${item} task reported ${result.mealsEaten} meals`);
          } else {
            yield* plugin(true);
            yield* Effect.result(
              eventually(
                bot
                  .info()
                  .pipe(
                    Effect.flatMap((info) =>
                      check(
                        (info.liveState?.foodLevel ?? 0) > 10,
                        "The automatic plugin never ate",
                      ),
                    ),
                  ),
                "6 seconds",
              ),
            );
            yield* plugin(false);
            yield* Effect.sleep("1200 millis");
          }
          const count = yield* rcon(`data get entity ${BOT_NAME} Inventory[{Slot:0b}].count`, {
            check: false,
          });
          if (!count.endsWith(": 2"))
            failures.push(`${mode}/${item} did not consume exactly one item: ${count}`);
        }
        yield* check(failures.length === 0, failures.join("; "));
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            for (const cleanup of [
              plugin(false),
              rcon(`effect clear ${BOT_NAME}`, { check: false }),
              rcon(`clear ${BOT_NAME}`, { check: false }),
              rcon(`gamemode creative ${BOT_NAME}`),
              rcon("fill 864 63 0 868 63 4 air"),
              rcon("forceload remove 864 0"),
            ])
              yield* cleanup.pipe(cleanupAfterTest);
            yield* rcon(`difficulty ${previousDifficulty}`).pipe(requireWorldReset);
          }),
        ),
      );
    });
  },
} satisfies E2ETest;
