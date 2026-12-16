import { rpcStream, type SoulFireRpcError } from "@soulfiremc/sdk";
import { InventoryArea } from "@soulfiremc/sdk/generated/soulfire/inventory_pb";
import { GameMode } from "@soulfiremc/sdk/generated/soulfire/bot_pb";
import {
  BotProtocolService,
  PacketDirection,
  type RawPacketEvent,
} from "@soulfiremc/sdk/generated/soulfire/protocol_pb";
import { Clock, Effect, Result, Stream } from "effect";
import {
  cleanupAfterTest,
  BOT_NAME,
  CheckFailed,
  check,
  type E2ETest,
  eventually,
  placeBot,
  present,
  rcon,
  failCheck,
} from "../harness.ts";

const cases = [
  { source: 64, destination: 0, count: 64, packets: 2 },
  { source: 64, destination: 48, count: 16, packets: 3 },
  { source: 64, destination: 0, count: 32, packets: 2 },
  { source: 64, destination: 0, count: 1, packets: 3 },
  { source: 16, destination: 0, count: 16, packets: 2 },
  { source: 64, destination: 0, count: 63, packets: 3 },
  { source: 64, destination: 0, count: 31, packets: 3 },
  { source: 64, destination: 0, count: 17, packets: 17 },
  { source: 5, destination: 0, count: 3, packets: 2 },
  { source: 5, destination: 0, count: 2, packets: 3 },
];

const incomplete = () => CheckFailed.make({ message: "The click packet header is incomplete" });

const clickedSlot = (event: RawPacketEvent): Effect.Effect<number, CheckFailed> =>
  Effect.gen(function* () {
    const bytes = event.encodedPacket;
    let offset = 0;
    // Native packet ID, container ID and state ID precede the short slot index.
    for (let field = 0; field < 3; field++) {
      let byte: number | undefined;
      do {
        byte = bytes[offset++];
        if (byte === undefined) return yield* incomplete();
      } while (byte & 0x80);
    }
    const high = bytes[offset];
    const low = bytes[offset + 1];
    if (event.encodedPacketTruncated || high === undefined || low === undefined) {
      return yield* incomplete();
    }
    return (high << 8) | low;
  });

export default {
  name: "inventory-move-packets",
  run: ({ bot, client }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const forced = (yield* rcon("forceload query 4256 0", { check: false })).includes(
          "not marked",
        );
        yield* rcon("forceload add 4256 0");
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* bot.closeContainer();
            yield* rcon("data merge block 4263 64 8 {Items:[]}", { check: false });
            yield* rcon("setblock 4263 64 8 air", { check: false });
            yield* rcon(`gamemode creative ${BOT_NAME}`);
            yield* placeBot(bot, { x: 0.5, y: 64, z: 0.5 });
            yield* rcon("fill 4260 63 4 4268 63 12 air");
            if (forced) yield* rcon("forceload remove 4256 0");
          }).pipe(cleanupAfterTest),
        );
        yield* rcon("fill 4260 63 4 4268 63 12 stone");
        yield* placeBot(bot, { x: 4264.5, y: 64, z: 8.5 });
        yield* rcon(`gamemode survival ${BOT_NAME}`);
        yield* Effect.gen(function* () {
          const events: RawPacketEvent[] = [];
          let streamError: SoulFireRpcError | undefined;
          let markerSlot = 44;
          yield* rpcStream("botProtocol.watchPackets", (signal) =>
            client.service(BotProtocolService).watchPackets(
              {
                instanceId: bot.instanceId,
                botId: bot.id,
                directions: [PacketDirection.SERVERBOUND],
                names: ["minecraft:container_click"],
                includeEncodedPacket: true,
              },
              { signal },
            ),
          ).pipe(
            Stream.runForEach((event) => Effect.sync(() => events.push(event))),
            Effect.catch((error) =>
              Effect.sync(() => {
                streamError = error;
              }),
            ),
            Effect.forkScoped,
          );
          const marker = Effect.gen(function* () {
            const start = events.length;
            const slot = markerSlot;
            yield* bot.clickInventory(slot);
            const until = (yield* Clock.currentTimeMillis) + 3000;
            while ((yield* Clock.currentTimeMillis) < until) {
              if (streamError) return yield* streamError;
              for (const entry of events.slice(start)) {
                if ((yield* clickedSlot(entry)) === slot) return entry.sequence;
              }
              yield* Effect.sleep(20);
            }
            return yield* failCheck("The click stream did not deliver the empty-slot marker");
          });
          const measure = <E>(action: Effect.Effect<unknown, E>, limit: number) =>
            Effect.gen(function* () {
              const first = yield* marker;
              yield* action;
              yield* check(
                !(yield* bot.inventoryState()).carriedItem,
                "Moving items left a carried stack",
              );
              yield* Effect.sleep(200);
              const last = yield* marker;
              const delivered = events.filter(
                (event) => event.sequence > first && event.sequence <= last,
              );
              const accounted = delivered.reduce(
                (total, event) => total + 1n + event.droppedBefore,
                0n,
              );
              yield* check(
                accounted === last - first,
                "Packet loss accounting did not cover the measured move",
              );
              yield* check(
                last - first - 1n <= BigInt(limit),
                "Moving items sent too many inventory clicks",
              );
            });
          yield* Effect.sleep(200);
          yield* marker;
          for (const spec of cases) {
            yield* rcon(`clear ${BOT_NAME}`, { check: false });
            yield* rcon(`item replace entity ${BOT_NAME} inventory.0 with diamond ${spec.source}`);
            if (spec.destination)
              yield* rcon(
                `item replace entity ${BOT_NAME} inventory.1 with diamond ${spec.destination}`,
              );
            yield* eventually(
              bot
                .inventoryState()
                .pipe(
                  Effect.tap((state) =>
                    check(
                      state.slots.some((slot) => slot.slot === 9 && slot.count === spec.source) &&
                        (state.slots.find((slot) => slot.slot === 10)?.count ?? 0) ===
                          spec.destination,
                      "The move fixture did not arrive",
                    ),
                  ),
                ),
              "5 seconds",
            );
            yield* measure(
              bot.inventory.move({ sourceSlot: 9, destinationSlot: 10, count: spec.count }),
              spec.packets,
            );
            for (const [slot, count] of [
              [9, spec.source - spec.count],
              [10, spec.destination + spec.count],
            ]) {
              const data = yield* rcon(
                `data get entity ${BOT_NAME} Inventory[{Slot:${slot}b}].count`,
                {
                  check: false,
                },
              );
              yield* check(
                count === 0 ? data.includes("Found no elements") : data.endsWith(` ${count}`),
                "Vanilla retained the wrong item count after moving",
              );
            }
          }
          yield* rcon(`clear ${BOT_NAME}`, { check: false });
          yield* rcon(`item replace entity ${BOT_NAME} inventory.0 with iron_ingot 48`);
          yield* rcon(
            'setblock 4263 64 8 furnace{Items:[{Slot:2b,id:"minecraft:iron_ingot",count:64}]}',
          );
          yield* bot.inventory.open({ x: 4263, y: 64, z: 8 });
          yield* eventually(
            bot
              .inventoryState()
              .pipe(
                Effect.tap((state) =>
                  check(
                    state.layout?.containerType === "furnace" &&
                      state.slots.some((slot) => slot.slot === 2 && slot.count === 64),
                    "The output fixture did not arrive",
                  ),
                ),
              ),
            "5 seconds",
          );
          markerSlot = 38;
          yield* measure(
            Effect.gen(function* () {
              const result = yield* bot.inventory
                .move({ sourceSlot: 2, destinationSlot: 4, count: 32 })
                .pipe(Effect.result);
              yield* check(Result.isFailure(result), "A partial output move was accepted");
            }),
            0,
          );
          yield* measure(
            bot.inventory.transfer({
              selector: { itemIds: ["minecraft:iron_ingot"] },
              count: 64,
              from: InventoryArea.CONTAINER,
              to: InventoryArea.PLAYER,
            }),
            4, // Three placement clicks and one authoritative menu resync.
          );
          const furnace = yield* rcon("data get block 4263 64 8 Items");
          const total = yield* rcon(`clear ${BOT_NAME} iron_ingot 0`);
          yield* check(
            furnace.endsWith("[]") && total.includes("Found 112 "),
            "Splitting an output changed vanilla item totals",
          );
          yield* bot.closeContainer();
          yield* rcon(`gamemode creative ${BOT_NAME}`);
          yield* eventually(
            bot
              .info()
              .pipe(
                Effect.tap((info) =>
                  check(
                    info.liveState?.gameMode === GameMode.CREATIVE,
                    "The creative game mode did not arrive",
                  ),
                ),
              ),
            "5 seconds",
          );
          yield* bot.openInventory();
          const creative = yield* eventually(
            bot
              .inventoryState()
              .pipe(
                Effect.tap((state) =>
                  check(
                    state.layout?.containerType === "creative",
                    "The creative inventory did not open",
                  ),
                ),
              ),
            "5 seconds",
          );
          const inventoryTab = yield* present(
            creative.layout?.buttons.find((button) => button.iconItemId === "minecraft:chest"),
            "The creative inventory tab is missing",
          );
          yield* bot.clickContainerButton(inventoryTab.buttonId);
          for (const count of [64, 32, 63]) {
            yield* rcon(`clear ${BOT_NAME}`, { check: false });
            yield* rcon(`item replace entity ${BOT_NAME} inventory.0 with diamond 64`);
            yield* eventually(
              bot.inventoryState().pipe(
                Effect.tap((state) =>
                  check(
                    state.slots.some(
                      (slot) =>
                        slot.slot === 9 && slot.itemId === "minecraft:diamond" && slot.count === 64,
                    ),
                    "The creative move fixture did not arrive",
                  ),
                ),
              ),
              "5 seconds",
            );
            yield* bot.inventory.move({ sourceSlot: 9, destinationSlot: 10, count });
            yield* check(
              !(yield* bot.inventoryState()).carriedItem,
              "Creative movement left an item on the cursor",
            );
            yield* eventually(
              rcon(`data get entity ${BOT_NAME} Inventory[{Slot:10b}].count`).pipe(
                Effect.tap((data) =>
                  check(data.endsWith(` ${count}`), "The creative move did not reach vanilla"),
                ),
              ),
              "5 seconds",
            );
            const remaining = yield* rcon(
              `data get entity ${BOT_NAME} Inventory[{Slot:9b}].count`,
              { check: false },
            );
            yield* check(
              count === 64
                ? remaining.includes("Found no elements")
                : remaining.endsWith(` ${64 - count}`),
              "The creative move changed the source count",
            );
          }
        }).pipe(
          Effect.scoped,
          Effect.mapError((error) => CheckFailed.make({ message: error.message })),
        );
      }),
    ),
} satisfies E2ETest;
