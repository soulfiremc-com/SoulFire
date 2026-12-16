import { rpcStream } from "@soulfiremc/sdk";
import { BotService } from "@soulfiremc/sdk/generated/soulfire/bot_pb";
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
  required,
  call,
} from "../harness.ts";

const key = (code: number, modifiers = 0) => [
  { kind: Kind.KEY, code, modifiers, action: 1 },
  { kind: Kind.KEY, code, modifiers, action: 0 },
];
const click = (x: number, y: number) => [
  { kind: Kind.MOVE, x, y },
  { kind: Kind.BUTTON, code: 0, action: 1 },
  { kind: Kind.BUTTON, code: 0, action: 0 },
];
const text = (value: string) =>
  Array.from(value, (character) => ({
    kind: Kind.CHARACTER,
    code: required(character.codePointAt(0), "a code point"),
  }));

export default {
  name: "creative-inventory-search",
  run: ({ bot, client }) =>
    Effect.gen(function* () {
      yield* rcon("forceload add 1824 -16 1856 16");
      yield* rcon("fill 1830 63 -2 1836 63 2 stone");
      yield* rcon("fill 1830 64 -2 1836 67 2 air");
      yield* placeBot(bot, { x: 1832.5, y: 64, z: 0.5 });
      yield* rcon(`gamemode creative ${BOT_NAME}`);
      yield* bot.openInventory();
      const searchTab = (yield* bot.inventoryState()).layout?.buttons.find(
        (button) => button.iconItemId === "minecraft:compass",
      );
      if (!searchTab)
        return yield* CheckFailed.make({ message: "The creative search tab is missing" });
      yield* bot.clickContainerButton(searchTab.buttonId);
      yield* Effect.gen(function* () {
        const pov = client.service(PovService);
        const inventory = client.service(BotService);
        const scope = { instanceId: bot.instanceId, botId: bot.id };
        const sessionId = randomUuid();
        let sequence = 0n;
        const nextSequence = () => ++sequence;
        let phase = 0;
        let closed = false;
        const expectQuery = (query: string, item: string, label: string) =>
          eventually(
            call((signal) => inventory.getInventoryState(scope, { signal })).pipe(
              Effect.flatMap((state) =>
                check(
                  state.layout?.textInputs.some(
                    (field) => field.id === "search" && field.currentValue === query,
                  ) === true && state.slots.some((slot) => slot.slot === 0 && slot.itemId === item),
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
                if (phase === 3) {
                  closed = true;
                  return false;
                }
                return true;
              }
              const input = (
                events: {
                  kind: Kind;
                  code?: number;
                  modifiers?: number;
                  action?: number;
                  x?: number;
                  y?: number;
                }[],
                width = 1280,
                height = 720,
                escape = false,
              ) =>
                call((signal) =>
                  pov.input(
                    {
                      sessionId,
                      inputToken: frame.inputToken,
                      sequence: nextSequence(),
                      captured: true,
                      width,
                      height,
                      events,
                      escape,
                    },
                    { signal },
                  ),
                );
              if (phase === 0) {
                yield* input([
                  ...click(235 / 427, 62 / 240),
                  ...key(65, 2),
                  ...text("diamond sword"),
                ]);
                yield* expectQuery(
                  "diamond sword",
                  "minecraft:diamond_sword",
                  "The initial creative search failed",
                );
                // Verify that selecting backwards and replacing works before resizing.
                yield* input([...key(269), ...key(268, 1), ...text("nether star")]);
                yield* expectQuery(
                  "nether star",
                  "minecraft:nether_star",
                  "The original search selection did not replace the query",
                );
                yield* input([
                  ...key(65, 2),
                  ...text("diamond sword"),
                  ...key(269),
                  ...key(268, 1),
                ]);
                yield* expectQuery(
                  "diamond sword",
                  "minecraft:diamond_sword",
                  "The baseline query was not restored",
                );
                yield* input([], 1600, 900);
                phase = 1;
                return true;
              }
              if (frame.width !== 1600 || frame.height !== 900) return true;
              if (phase === 1) {
                yield* input(text("nether star"), 1600, 900);
                yield* expectQuery(
                  "nether star",
                  "minecraft:nether_star",
                  "Resizing lost the creative search selection or focus",
                );
                yield* input(click(186 / 534, 108 / 300), 1600, 900);
                yield* input(click(186 / 534, 202 / 300), 1600, 900);
                phase = 2;
                return true;
              }
              if (phase === 2) {
                yield* input([], 1600, 900, true);
                phase = 3;
              }
              return true;
            }),
          ),
        );
        yield* check(closed, "The resized creative screen did not close");
      }).pipe(
        Effect.mapError((error) =>
          CheckFailed.make({ message: `Native creative search failed: ${error.message}` }),
        ),
      );
      yield* eventually(
        rcon(`data get entity ${BOT_NAME} Inventory`).pipe(
          Effect.flatMap((data) =>
            check(
              data.includes('"minecraft:nether_star"') &&
                !data.includes('"minecraft:diamond_sword"'),
              "Vanilla did not retain the item selected after resizing creative search",
            ),
          ),
        ),
        "5 seconds",
      );
      return undefined;
    }).pipe(
      Effect.ensuring(bot.closeContainer().pipe(cleanupAfterTest)),
      Effect.ensuring(rcon(`gamemode survival ${BOT_NAME}`).pipe(cleanupAfterTest)),
    ),
} satisfies E2ETest;
