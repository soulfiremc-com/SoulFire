import { rpcStream } from "@soulfiremc/sdk";
import { BotService, GameMode } from "@soulfiremc/sdk/generated/soulfire/bot_pb";
import { PovService, PovInputEvent_Kind as Kind } from "@soulfiremc/sdk/generated/soulfire/pov_pb";
import { Effect, Stream } from "effect";
import {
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

const key = (code: number) => [
  { kind: Kind.KEY, code, action: 1 },
  { kind: Kind.KEY, code, action: 0 },
];
const move = (x: number) => ({ kind: Kind.MOVE, x: x / 427, y: 172 / 240 });

export default {
  name: "pov-inventory-hotkeys",
  run: ({ bot, client }) =>
    Effect.gen(function* () {
      yield* rcon("forceload add 1920 -16 1952 16");
      yield* rcon("fill 1926 63 -2 1930 63 2 stone");
      yield* rcon("fill 1926 64 -2 1930 67 2 air");
      yield* placeBot(bot, { x: 1928.5, y: 64, z: 0.5 });
      yield* rcon(`gamemode creative ${BOT_NAME}`);
      yield* rcon(`item replace entity ${BOT_NAME} hotbar.0 with minecraft:oak_planks 12`);
      yield* rcon(`item replace entity ${BOT_NAME} hotbar.1 with minecraft:nether_star 3`);
      yield* rcon(`item replace entity ${BOT_NAME} hotbar.2 with minecraft:bow`);
      yield* eventually(
        bot
          .info()
          .pipe(
            Effect.flatMap((info) =>
              check(info.liveState?.gameMode === GameMode.CREATIVE, "Creative mode did not arrive"),
            ),
          ),
        "3 seconds",
      );
      yield* bot.openInventory();
      const tab = (yield* bot.inventoryState()).layout?.buttons.find(
        (button) => button.iconItemId === "minecraft:chest",
      );
      if (!tab)
        return yield* CheckFailed.make({ message: "The creative Inventory tab is missing" });
      yield* bot.clickContainerButton(tab.buttonId);

      yield* Effect.gen(function* () {
        const pov = client.service(PovService);
        const inventory = client.service(BotService);
        const scope = { instanceId: bot.instanceId, botId: bot.id };
        const sessionId = randomUuid();
        let sequence = 0n;
        const nextSequence = () => ++sequence;
        let phase = 0;
        let beforeHover = 0n;
        let closed = false;
        const expect = (slot: number, item: string, count: number, label: string) =>
          eventually(
            call((signal) => inventory.getInventoryState(scope, { signal })).pipe(
              Effect.flatMap((state) =>
                check(
                  state.slots.some(
                    (value) =>
                      value.slot === slot && value.itemId === item && value.count === count,
                  ),
                  label,
                ),
              ),
            ),
            "3 seconds",
            "50 millis",
          );
        yield* rpcStream("pov.watch", (signal) =>
          pov.watch(
            { ...scope, sessionId, width: 1280, height: 720, maxFps: 15 },
            { signal, timeoutMs: 15_000 },
          ),
        ).pipe(
          Stream.runForEachWhile((frame) =>
            Effect.gen(function* () {
              if (!frame.screenOpen) {
                if (phase === 4) {
                  closed = true;
                  return false;
                }
                return true;
              }
              const input = (
                events: NonNullable<Parameters<typeof pov.input>[0]["events"]>,
                requestKeyFrame = false,
                escape = false,
              ) =>
                call((signal) =>
                  pov.input(
                    {
                      sessionId,
                      inputToken: frame.inputToken,
                      sequence: nextSequence(),
                      captured: true,
                      width: 1280,
                      height: 720,
                      events,
                      requestKeyFrame,
                      escape,
                    },
                    { signal },
                  ),
                );
              if (phase === 0) {
                yield* expect(36, "minecraft:oak_planks", 12, "The test planks did not arrive");
              } else {
                if (!frame.keyFrame || frame.sequence <= beforeHover) return true;
                // Render the first slot, then move and press a hotkey in one input batch.
                // No video frame can refresh the native hovered slot between those events.
                if (phase === 1) {
                  yield* input([move(151), ...key(70)]);
                  yield* expect(
                    45,
                    "minecraft:nether_star",
                    3,
                    "F targeted the previously rendered slot",
                  );
                } else if (phase === 2) {
                  yield* input([move(169), ...key(50)]);
                  yield* expect(
                    37,
                    "minecraft:bow",
                    1,
                    "The number key targeted the previously rendered slot",
                  );
                } else {
                  yield* input([move(151), ...key(81)]);
                  yield* expect(
                    36,
                    "minecraft:oak_planks",
                    12,
                    "Q dropped from the previously rendered slot",
                  );
                  const state = yield* call((signal) =>
                    inventory.getInventoryState(scope, { signal }),
                  );
                  yield* check(
                    !state.slots.some((slot) => slot.itemId === "minecraft:bow"),
                    "Q did not drop the newly hovered bow",
                  );
                  yield* input([], false, true);
                  phase = 4;
                  return true;
                }
              }
              beforeHover = frame.sequence;
              yield* input([move(133)], true);
              phase++;
              return true;
            }),
          ),
        );
        yield* check(closed, "The inventory hotkey screen did not close");
      }).pipe(
        Effect.mapError((error) =>
          CheckFailed.make({ message: `Native inventory hotkeys failed: ${error.message}` }),
        ),
      );
      yield* eventually(
        Effect.gen(function* () {
          const inventory = yield* rcon(`data get entity ${BOT_NAME} Inventory`);
          const offhand = yield* rcon(`data get entity ${BOT_NAME} equipment.offhand`);
          yield* check(
            inventory.includes("count: 12") &&
              inventory.includes('"minecraft:oak_planks"') &&
              !inventory.includes('"minecraft:bow"'),
            "Vanilla inventory disagrees with the hotkey results",
          );
          yield* check(
            offhand.includes("count: 3") && offhand.includes('"minecraft:nether_star"'),
            "Vanilla did not retain the newly hovered offhand item",
          );
        }),
        "3 seconds",
      );
      return undefined;
    }).pipe(
      Effect.ensuring(bot.closeContainer().pipe(cleanupAfterTest)),
      Effect.ensuring(rcon(`gamemode survival ${BOT_NAME}`).pipe(cleanupAfterTest)),
      Effect.ensuring(
        rcon("kill @e[type=item,x=1928,y=64,z=0,distance=..8]").pipe(cleanupAfterTest),
      ),
    ),
} satisfies E2ETest;
