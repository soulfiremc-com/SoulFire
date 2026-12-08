import type { MessageInitShape } from "@bufbuild/protobuf";
import type { Client } from "@connectrpc/connect";
import { Effect, Stream } from "effect";
import { GeneratedSoulFireRecipes } from "./recipes.generated.js";
import type { SoulFireOperationError } from "./errors.js";

import type { ItemSelectorSchema } from "./generated/soulfire/inventory_pb.js";
import type {
  BrewTaskResultSchema,
  CraftTaskResultSchema,
  SmeltTaskResultSchema,
  VillagerTradeTaskResultSchema,
  RecipeService,
} from "./generated/soulfire/recipe_pb.js";
import type { BotTaskEvent } from "./generated/soulfire/task_pb.js";
import type {
  BrewTaskOptions,
  CraftTaskOptions,
  SmeltTaskOptions,
  SoulFireTask,
  SoulFireTasks,
  VillagerTradeTaskOptions,
} from "./tasks.js";

export class SoulFireRecipes extends GeneratedSoulFireRecipes {
  private readonly instanceId: string;
  private readonly botId: string;
  private readonly client: Client<typeof RecipeService>;
  private readonly tasks: SoulFireTasks;

  public constructor(
    instanceId: string,
    botId: string,
    client: Client<typeof RecipeService>,
    tasks: SoulFireTasks,
  ) {
    super();
    this.instanceId = instanceId;
    this.botId = botId;
    this.client = client;
    this.tasks = tasks;
  }

  protected override recipeServiceClient(): Client<typeof RecipeService> {
    return this.client;
  }

  protected override scopeValue(source: "bot_id" | "instance_id"): string {
    return source === "bot_id" ? this.botId : this.instanceId;
  }

  /**
   * Same as `tasks.craft`: `count` is recipe operations, not output items, and
   * defaults to 1.
   */
  public craft(
    recipeId: string,
    count = 1,
    options: CraftTaskOptions = {},
  ): Effect.Effect<SoulFireTask<typeof CraftTaskResultSchema>, SoulFireOperationError> {
    return this.tasks.craft(recipeId, count, options);
  }

  /**
   * Same as `tasks.runCraft`: `count` is recipe operations, not output items,
   * and defaults to 1.
   */
  public runCraft(
    recipeId: string,
    count = 1,
    options: CraftTaskOptions = {},
  ): Stream.Stream<BotTaskEvent, SoulFireOperationError> {
    return Stream.unwrap(Effect.sync(() => this.tasks.runCraft(recipeId, count, options)));
  }

  /**
   * Same as `tasks.smelt`: `count` is input items to cook, and defaults to 1.
   */
  public smelt(
    input: MessageInitShape<typeof ItemSelectorSchema>,
    count = 1,
    options: SmeltTaskOptions = {},
  ): Effect.Effect<SoulFireTask<typeof SmeltTaskResultSchema>, SoulFireOperationError> {
    return this.tasks.smelt(input, count, options);
  }

  /**
   * Same as `tasks.runSmelt`: `count` is input items to cook, and defaults to
   * 1.
   */
  public runSmelt(
    input: MessageInitShape<typeof ItemSelectorSchema>,
    count = 1,
    options: SmeltTaskOptions = {},
  ): Stream.Stream<BotTaskEvent, SoulFireOperationError> {
    return Stream.unwrap(Effect.sync(() => this.tasks.runSmelt(input, count, options)));
  }

  /**
   * Same as `tasks.brew`: `count` is bottles to brew, and defaults to 1.
   */
  public brew(
    input: MessageInitShape<typeof ItemSelectorSchema>,
    ingredient: MessageInitShape<typeof ItemSelectorSchema>,
    count = 1,
    options: BrewTaskOptions = {},
  ): Effect.Effect<SoulFireTask<typeof BrewTaskResultSchema>, SoulFireOperationError> {
    return this.tasks.brew(input, ingredient, count, options);
  }

  /**
   * Same as `tasks.runBrew`: `count` is bottles to brew, and defaults to 1.
   */
  public runBrew(
    input: MessageInitShape<typeof ItemSelectorSchema>,
    ingredient: MessageInitShape<typeof ItemSelectorSchema>,
    count = 1,
    options: BrewTaskOptions = {},
  ): Stream.Stream<BotTaskEvent, SoulFireOperationError> {
    return Stream.unwrap(Effect.sync(() => this.tasks.runBrew(input, ingredient, count, options)));
  }

  /**
   * Same as `tasks.villagerTrade`: `offerIndex` is the zero-based index from
   * `listVillagerTrades`, and `count` defaults to 1.
   */
  public villagerTrade(
    offerIndex: number,
    count = 1,
    options: VillagerTradeTaskOptions = {},
  ): Effect.Effect<SoulFireTask<typeof VillagerTradeTaskResultSchema>, SoulFireOperationError> {
    return this.tasks.villagerTrade(offerIndex, count, options);
  }

  /**
   * Same as `tasks.runVillagerTrade`: `offerIndex` is the zero-based index from
   * `listVillagerTrades`, and `count` defaults to 1.
   */
  public runVillagerTrade(
    offerIndex: number,
    count = 1,
    options: VillagerTradeTaskOptions = {},
  ): Stream.Stream<BotTaskEvent, SoulFireOperationError> {
    return Stream.unwrap(
      Effect.sync(() => this.tasks.runVillagerTrade(offerIndex, count, options)),
    );
  }
}
