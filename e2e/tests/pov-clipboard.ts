import { rpcStream } from "@soulfiremc/sdk";
import { BotService } from "@soulfiremc/sdk/generated/soulfire/bot_pb";
import type { MessageInitShape } from "@bufbuild/protobuf";
import {
  PovInputEvent_Kind as Kind,
  type PovInputEventSchema,
  PovService,
} from "@soulfiremc/sdk/generated/soulfire/pov_pb";
import { Effect, Stream } from "effect";
import {
  cleanupAfterTest,
  randomUuid,
  encodeJson,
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

type PovInputEventInit = MessageInitShape<typeof PovInputEventSchema>;

const ANVIL = { x: 1741, y: 64, z: 0 };
const key = (code: number, modifiers = 0) => [
  { kind: Kind.KEY, code, modifiers, action: 1 },
  { kind: Kind.KEY, code, modifiers, action: 0 },
];
const text = (value: string) =>
  Array.from(value, (character) => ({
    kind: Kind.CHARACTER,
    code: required(character.codePointAt(0), "a code point"),
  }));

export default {
  name: "pov-clipboard",
  run: ({ bot, client }) =>
    Effect.gen(function* () {
      yield* rcon("forceload add 1728 -16 1760 16");
      yield* rcon("fill 1738 63 -2 1743 63 2 stone");
      yield* rcon("fill 1738 64 -2 1743 67 2 air");
      yield* rcon("setblock 1741 64 0 anvil");
      yield* placeBot(bot, { x: 1740.5, y: 64, z: 0.5 }, -90);
      yield* rcon(`gamemode survival ${BOT_NAME}`);
      yield* rcon(`experience set ${BOT_NAME} 10 levels`);
      yield* rcon(`give ${BOT_NAME} iron_sword`);
      yield* bot.inventory.open(ANVIL);
      const sword = (yield* bot.inventoryState()).slots.find(
        (slot) => slot.itemId === "minecraft:iron_sword",
      );
      if (!sword) return yield* CheckFailed.make({ message: "Anvil sword is missing" });
      yield* bot.clickInventory(sword.slot);
      yield* bot.clickInventory(0);
      // The native editor loop returns the first mismatch, and the Effect below formats it.
      const mismatch = yield* Effect.gen(function* () {
        const sessionId = randomUuid();
        const inventory = client.service(BotService);
        const pov = client.service(PovService);
        let sequence = 0n;
        const nextSequence = () => ++sequence;
        let edited = false;
        let found:
          | { readonly name: string; readonly expected: string; readonly actual: unknown }
          | undefined;
        const read = call((signal) =>
          inventory.getInventoryState({ instanceId: bot.instanceId, botId: bot.id }, { signal }),
        ).pipe(
          Effect.map(
            (state) =>
              state.layout?.textInputs.find((input) => input.id === "item_name")?.currentValue,
          ),
        );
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
            { signal, timeoutMs: 15_000 },
          ),
        ).pipe(
          Stream.runForEachWhile((frame) =>
            Effect.gen(function* () {
              if (!frame.screenOpen) return true;
              const send = (events: PovInputEventInit[], clipboard?: string, captured = true) =>
                call((signal) =>
                  pov.input(
                    {
                      sessionId,
                      inputToken: frame.inputToken,
                      sequence: nextSequence(),
                      width: 640,
                      height: 480,
                      captured,
                      events,
                      clipboard,
                    },
                    { signal },
                  ),
                );
              edited = true;
              for (const test of [
                {
                  name: "select all before implicit paste",
                  events: key(65, 2),
                  clipboard: "Pasted",
                  expected: "Pasted",
                },
                {
                  name: "explicit paste once",
                  events: key(86, 2),
                  clipboard: "Pasted",
                  expected: "OriginalPasted",
                },
                {
                  name: "clipboard-only paste",
                  events: [],
                  clipboard: "Pasted",
                  expected: "OriginalPasted",
                },
                {
                  name: "clear selection with empty paste",
                  events: key(65, 2),
                  clipboard: "",
                  expected: "",
                },
                {
                  name: "uncaptured clipboard update",
                  events: [],
                  clipboard: "Pasted",
                  captured: false,
                  expected: "Original",
                },
                {
                  name: "explicit paste before later typing",
                  events: [...key(86, 2), ...text("X")],
                  clipboard: "Pasted",
                  expected: "OriginalPastedX",
                },
                {
                  name: "final rename",
                  events: key(65, 2),
                  clipboard: "Ordered paste",
                  expected: "Ordered paste",
                },
              ]) {
                yield* send([...key(65, 2), ...text("Original")]);
                yield* check((yield* read) === "Original", "The native editor did not reset");
                yield* send(test.events, test.clipboard, test.captured ?? true);
                const actual = yield* read;
                if (actual !== test.expected) {
                  found = { name: test.name, expected: test.expected, actual };
                  return false;
                }
              }
              return false;
            }),
          ),
        );
        yield* check(edited, "The native anvil screen never appeared");
        return found;
      }).pipe(
        Effect.mapError((error) =>
          CheckFailed.make({ message: `POV clipboard editing failed: ${error.message}` }),
        ),
      );
      if (mismatch !== undefined) {
        return yield* CheckFailed.make({
          message: `POV clipboard editing failed: ${mismatch.name}: expected ${yield* encodeJson(mismatch.expected)}, got ${yield* encodeJson(mismatch.actual)}`,
        });
      }
      yield* eventually(bot.transferInventorySlot(2), "5 seconds");
      yield* eventually(
        rcon(`data get entity ${BOT_NAME} Inventory`).pipe(
          Effect.flatMap((inventory) =>
            check(
              inventory.includes("Ordered paste"),
              "Vanilla did not retain the pasted item name",
            ),
          ),
        ),
        "5 seconds",
      );
      return undefined;
    }).pipe(Effect.ensuring(bot.closeContainer().pipe(cleanupAfterTest))),
} satisfies E2ETest;
