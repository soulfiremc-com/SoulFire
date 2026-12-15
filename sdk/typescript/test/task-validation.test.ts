import { create } from "@bufbuild/protobuf";
import { anyUnpack } from "@bufbuild/protobuf/wkt";
import { createClient, createRouterTransport } from "@connectrpc/connect";
import { Effect, Stream } from "effect";
import { describe, expect } from "bun:test";
import { effectTest } from "./effect-test.js";
import { serveStream } from "./fake-rpc.js";

import { SoulFireBot } from "../src/client.js";
import { BotLiveService } from "../src/generated/soulfire/bot_live_pb.js";
import { BotService } from "../src/generated/soulfire/bot_pb.js";
import {
  BotTaskEventSchema,
  BotTaskSchema,
  BotTaskService,
  BotTaskStatus,
  FarmTaskSchema,
  type StartBotTaskRequest,
} from "../src/generated/soulfire/task_pb.js";
import type { SoulFireOperationError } from "../src/errors.js";
import { taskInput } from "./task-input.js";

function testBot(): { bot: SoulFireBot; requests: StartBotTaskRequest[] } {
  const requests: StartBotTaskRequest[] = [];
  const transport = createRouterTransport(({ service }) => {
    service(BotTaskService, {
      startBotTask(request) {
        requests.push(request);
        return create(BotTaskSchema, {
          taskId: "task-id",
          instanceId: request.instanceId,
          botId: request.botId,
          status: BotTaskStatus.RUNNING,
          revision: 1n,
        });
      },
      runBotTask(request) {
        requests.push(request);
        return serveStream(
          Stream.make(
            create(BotTaskEventSchema, {
              task: { taskId: "task-id", status: BotTaskStatus.COMPLETED },
            }),
          ),
        );
      },
    });
  });
  const bot = new SoulFireBot(
    "instance-id",
    "bot-id",
    createClient(BotService, transport),
    createClient(BotLiveService, transport),
    createClient(BotTaskService, transport),
  );
  return { bot, requests };
}

const item = { itemIds: ["minecraft:stone"] };
const position = { x: 0, y: 64, z: 0 };

describe("generated task validation", () => {
  const cases: [string, (bot: SoulFireBot) => Effect.Effect<unknown, SoulFireOperationError>][] = [
    ["radius must be between 1 and 48", (bot) => bot.tasks.farm({ radius: 49 })],
    ["radius must be an integer", (bot) => bot.tasks.farm({ radius: 2.5 })],
    [
      "maximumRange must be finite and greater than minimumRange and at most 64",
      (bot) => bot.tasks.rangedAttack(7, { minimumRange: 20, maximumRange: 20 }),
    ],
    [
      "returnRadius must be finite and greater than 0 and at most guardRadius",
      (bot) => bot.tasks.guard(position, {}, { guardRadius: 4, returnRadius: 5 }),
    ],
    ["target networkId must be positive", (bot) => bot.tasks.attackEntity(0)],
    ["operations must contain between 1 and 64 items", (bot) => bot.tasks.stash(position, [])],
    [
      "transfer count must be between 1 and 1,000,000",
      (bot) => bot.tasks.withdraw(position, [{ selector: item, count: 0 }]),
    ],
    ["recipeId must not be empty", (bot) => bot.tasks.craft("")],
    [
      "radius must span at most 32 waypoint intervals",
      (bot) => bot.tasks.explore({ radius: 4096, waypointSpacing: 8 }),
    ],
    ["blockIds or tags must contain at least one selector", (bot) => bot.tasks.collectBlocks([])],
    [
      "partitionIndex must be non-negative and less than partitionCount",
      (bot) =>
        bot.tasks.build(position, [{ offset: position, blockId: "minecraft:stone" }], {
          partitionIndex: 2,
          partitionCount: 2,
        }),
    ],
  ];

  effectTest.each(cases)("rejects input before sending it: %s", (message, start) =>
    Effect.gen(function* () {
      const { bot, requests } = testBot();
      const error = yield* start(bot).pipe(Effect.asVoid, Effect.flip);
      expect(error).toMatchObject({ _tag: "SoulFireValidationError", message });
      expect(requests).toHaveLength(0);
    }),
  );

  effectTest("fails the stream of a run method instead of throwing", () =>
    Effect.gen(function* () {
      const { bot, requests } = testBot();
      const stream = bot.tasks.runFarm({ radius: 49 });
      const error = yield* stream.pipe(Stream.runDrain, Effect.flip);
      expect(error).toMatchObject({
        _tag: "SoulFireValidationError",
        message: "radius must be between 1 and 48",
      });
      expect(requests).toHaveLength(0);
    }),
  );

  effectTest("uses separate defaults for start and run methods", () =>
    Effect.gen(function* () {
      const { bot, requests } = testBot();
      yield* bot.tasks.farm();
      yield* Stream.runDrain(bot.tasks.runFarm());
      const [started, streamed] = requests.map((request) =>
        anyUnpack(taskInput(request), FarmTaskSchema),
      );
      expect(started).toMatchObject({ maximumHarvests: 1, completeWhenNoMatureCrops: true });
      expect(streamed).toMatchObject({ maximumHarvests: 0, completeWhenNoMatureCrops: false });
    }),
  );
});
