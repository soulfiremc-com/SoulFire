import { Record as EffectRecord, Result } from "effect";
import {
  BeatGamePhase,
  BeatGameRiskProfile,
  PortalStrategy,
  type BeatGameInventory,
  type BeatGameItemRequirement,
  type BeatGameStrategy,
} from "./model.js";

export interface BeatGameRequirementDefinition {
  readonly key: string;
  readonly itemIds?: readonly string[];
  readonly tags?: readonly string[];
  readonly target: (strategy: BeatGameStrategy) => number;
  readonly priority: number;
}

export interface BeatGameRequirementContext {
  readonly reusablePortalAvailable?: boolean;
  /// True once the bot searched long enough for sheep without finding enough wool for a bed.
  readonly bedUnavailable?: boolean;
  /// True while the bot is deep under the Overworld surface, where no animals live.
  readonly underground?: boolean;
  /// Eyes the known End portal still needs, when the bot has seen its frames.
  readonly portalEyesNeeded?: number | undefined;
  /// True while the known End portal room is still a long walk away.
  readonly portalRoomDistant?: boolean;
}

export const BED_COLORS = [
  "white",
  "orange",
  "magenta",
  "light_blue",
  "yellow",
  "lime",
  "pink",
  "gray",
  "light_gray",
  "cyan",
  "purple",
  "blue",
  "brown",
  "green",
  "red",
  "black",
] as const;

export const BED_ITEM_IDS = BED_COLORS.map((color) => `minecraft:${color}_bed`);

export const WOOL_ITEM_IDS = BED_COLORS.map((color) => `minecraft:${color}_wool`);

/// Exploration legs spent looking for sheep before the run gives up on a bed.
export const BED_SHEEP_SEARCH_LEGS = 6;

/// Exploration purpose for the sheep search, which keys its saved progress.
export const BED_SHEEP_SEARCH_PURPOSE = "find-sheep";

/// Moving this far from where a search left off reaches new terrain, so an
/// exhausted search there no longer says anything about the new area.
export const EXPLORATION_REGION_RESET_DISTANCE = 128;

export const COOKED_FOOD_ITEM_IDS = [
  "minecraft:cooked_beef",
  "minecraft:cooked_porkchop",
  "minecraft:cooked_mutton",
  "minecraft:cooked_chicken",
  "minecraft:cooked_rabbit",
  "minecraft:cooked_cod",
  "minecraft:cooked_salmon",
  "minecraft:bread",
  "minecraft:baked_potato",
] as const;

export const RAW_FOOD_TO_COOKED = {
  "minecraft:beef": "minecraft:cooked_beef",
  "minecraft:porkchop": "minecraft:cooked_porkchop",
  "minecraft:mutton": "minecraft:cooked_mutton",
  "minecraft:chicken": "minecraft:cooked_chicken",
  "minecraft:rabbit": "minecraft:cooked_rabbit",
  "minecraft:cod": "minecraft:cooked_cod",
  "minecraft:salmon": "minecraft:cooked_salmon",
  "minecraft:potato": "minecraft:baked_potato",
} as const;

export const EDIBLE_FOOD_ITEM_IDS: string[] = [
  ...COOKED_FOOD_ITEM_IDS,
  ...EffectRecord.keys(RAW_FOOD_TO_COOKED),
  "minecraft:carrot",
  "minecraft:apple",
  "minecraft:beetroot",
  "minecraft:beetroot_soup",
  "minecraft:cookie",
  "minecraft:dried_kelp",
  "minecraft:glow_berries",
  "minecraft:golden_apple",
  "minecraft:golden_carrot",
  "minecraft:honey_bottle",
  "minecraft:melon_slice",
  "minecraft:mushroom_stew",
  "minecraft:pumpkin_pie",
  "minecraft:rabbit_stew",
  "minecraft:sweet_berries",
  "minecraft:tropical_fish",
] as const;

export const EMERGENCY_FOOD_ITEM_IDS = ["minecraft:rotten_flesh"] as const;

export const CRITICAL_HUNGER_FOOD_LEVEL = 6;
export const URGENT_HUNGER_FOOD_LEVEL = 10;
const PORTAL_LOG_RESERVE = 4;
const PORTAL_PICKAXE_PRIORITY = 105;
const FAST_BED_PRIORITY = 114;
// Below iron (103) and the shield (102).
const FAST_COOKED_FOOD_PRIORITY = 101;
// Above the small food supply (112).
// Provisions gathered at the portal room, not on the long walk back to it.
const PORTAL_ROOM_PROVISION_KEYS: ReadonlySet<string> = new Set([
  "food",
  "shield",
  "chestplate",
  "helmet",
]);
const FAST_READY_SHIELD_PRIORITY = 113;
// Right after cobblestone (110): a live fast run kept dying in fights
// before it reached armor at the end of preparation.
const FAST_CHESTPLATE_PRIORITY = 109;
const FAST_HELMET_PRIORITY = 108;
// The crystals go first, so the dragon cannot heal between trips and
// perches after most circles. A live bot holding three beds hunted sheep
// 470 blocks from the portal for an hour for the wool of a fourth.
const DRAGON_BED_COUNT = 3;

export const CHESTPLATE_ITEM_IDS = [
  "minecraft:iron_chestplate",
  "minecraft:diamond_chestplate",
  "minecraft:netherite_chestplate",
];
export const HELMET_ITEM_IDS = [
  "minecraft:iron_helmet",
  "minecraft:diamond_helmet",
  "minecraft:netherite_helmet",
];

export const BOOTS_ITEM_IDS = ["minecraft:golden_boots"];

export const LOG_ITEM_IDS = [
  "minecraft:oak_log",
  "minecraft:spruce_log",
  "minecraft:birch_log",
  "minecraft:jungle_log",
  "minecraft:acacia_log",
  "minecraft:dark_oak_log",
  "minecraft:mangrove_log",
  "minecraft:cherry_log",
  "minecraft:pale_oak_log",
  "minecraft:crimson_stem",
  "minecraft:warped_stem",
] as const;

export const PLANK_ITEM_IDS = [
  "minecraft:oak_planks",
  "minecraft:spruce_planks",
  "minecraft:birch_planks",
  "minecraft:jungle_planks",
  "minecraft:acacia_planks",
  "minecraft:dark_oak_planks",
  "minecraft:mangrove_planks",
  "minecraft:cherry_planks",
  "minecraft:pale_oak_planks",
  "minecraft:crimson_planks",
  "minecraft:warped_planks",
] as const;

// Pearl hunts wear a sword out. A live bot broke its stone sword in the
// Nether, never replaced it, and ran from every angry enderman it met.
const MELEE_WEAPON_REQUIREMENT = itemRequirement(
  "melee-weapon",
  [
    "minecraft:netherite_sword",
    "minecraft:diamond_sword",
    "minecraft:iron_sword",
    "minecraft:stone_sword",
  ],
  () => 1,
  105,
);

const REQUIREMENTS: Readonly<Record<BeatGamePhase, readonly BeatGameRequirementDefinition[]>> = {
  [BeatGamePhase.PREPARE_OVERWORLD]: [
    itemRequirement("logs", LOG_ITEM_IDS, ({ targetLogCount }) => targetLogCount, 120),
    itemRequirement(
      "basic-melee-weapon",
      [
        "minecraft:netherite_sword",
        "minecraft:diamond_sword",
        "minecraft:iron_sword",
        "minecraft:stone_sword",
        "minecraft:wooden_sword",
      ],
      () => 1,
      115,
    ),
    itemRequirement(
      "food-supply",
      EDIBLE_FOOD_ITEM_IDS,
      ({ targetFoodCount }) => Math.min(targetFoodCount, 4),
      112,
    ),
    itemRequirement(
      "cobblestone",
      ["minecraft:cobblestone"],
      ({ targetCobblestoneCount }) => targetCobblestoneCount,
      110,
    ),
    // A bed skips each night in seconds. Without one, the bot hides for 10 minutes.
    itemRequirement("bed", BED_ITEM_IDS, () => 1, 106),
    MELEE_WEAPON_REQUIREMENT,
    itemRequirement(
      "food",
      COOKED_FOOD_ITEM_IDS,
      ({ targetFoodCount }) => Math.min(targetFoodCount, 8),
      104,
    ),
    itemRequirement(
      "iron",
      ["minecraft:iron_ingot"],
      ({ targetIronCount }) => targetIronCount,
      103,
    ),
    itemRequirement("shield", ["minecraft:shield"], () => 1, 102),
    // The bot lost most fights against zombies and skeletons with no armor
    // at all. A chestplate and helmet take a third off every hit for 13 iron.
    // They come last, once everything else for the Nether is ready.
    itemRequirement("chestplate", CHESTPLATE_ITEM_IDS, () => 1, 55),
    itemRequirement("helmet", HELMET_ITEM_IDS, () => 1, 54),
    itemRequirement("pickaxe", ["minecraft:iron_pickaxe", "minecraft:stone_pickaxe"], () => 1, 68),
    itemRequirement("water-bucket", ["minecraft:water_bucket"], () => 1, 65),
    itemRequirement(
      "ignition",
      ["minecraft:flint_and_steel", "minecraft:fire_charge"],
      () => 1,
      60,
    ),
  ],
  [BeatGamePhase.ENTER_NETHER]: [
    itemRequirement(
      "obsidian",
      ["minecraft:obsidian"],
      ({ targetObsidianCount }) => targetObsidianCount,
      100,
    ),
    itemRequirement(
      "ignition",
      ["minecraft:flint_and_steel", "minecraft:fire_charge"],
      () => 1,
      90,
    ),
  ],
  [BeatGamePhase.COLLECT_NETHER_RESOURCES]: [
    // Worn gold keeps piglins from attacking. Boots take the free armor slot.
    itemRequirement("gold-boots", BOOTS_ITEM_IDS, () => 1, 110),
    MELEE_WEAPON_REQUIREMENT,
    itemRequirement(
      "blaze-rods",
      ["minecraft:blaze_rod"],
      ({ targetBlazeRodCount }) => targetBlazeRodCount,
      100,
    ),
    itemRequirement(
      "ender-pearls",
      ["minecraft:ender_pearl"],
      ({ targetEnderPearlCount }) => targetEnderPearlCount,
      90,
    ),
  ],
  [BeatGamePhase.RETURN_TO_OVERWORLD]: [],
  [BeatGamePhase.LOCATE_STRONGHOLD]: [
    MELEE_WEAPON_REQUIREMENT,
    // The way down to the stronghold is dug. A live bot wore out its last
    // pickaxe on the staircase and the run ended with no tool to dig on.
    itemRequirement("pickaxe", ["minecraft:iron_pickaxe", "minecraft:stone_pickaxe"], () => 1, 104),
    // The search takes long enough to eat through a pack. A live bot dug
    // down with one raw porkchop and could not heal between zombie fights.
    itemRequirement(
      "food-supply",
      EDIBLE_FOOD_ITEM_IDS,
      ({ targetFoodCount }) => Math.min(targetFoodCount, 4),
      103,
    ),
    // A live bot placed its water to break one ravine fall, then died to
    // the next fall with an empty bucket.
    itemRequirement("water-bucket", ["minecraft:water_bucket"], () => 1, 102),
    // Skeletons guard the caves around the stronghold. A live bot without a
    // shield was shot seven times while it fled from one.
    itemRequirement("shield", ["minecraft:shield"], () => 1, 101),
    itemRequirement(
      "eyes-of-ender",
      ["minecraft:ender_eye"],
      ({ targetEyeCount }) => targetEyeCount,
      100,
    ),
  ],
  [BeatGamePhase.ACTIVATE_END_PORTAL]: [
    // A live bot came back for the portal after a death with no tools left,
    // and tunnelled toward the stronghold by hand.
    MELEE_WEAPON_REQUIREMENT,
    // Water at its feet drives off an enderman, and the End is full of them.
    // A live bot without water died to them three times there.
    itemRequirement("water-bucket", ["minecraft:water_bucket"], () => 1, 102),
    itemRequirement("pickaxe", ["minecraft:iron_pickaxe", "minecraft:stone_pickaxe"], () => 1, 104),
    itemRequirement(
      "eyes-of-ender",
      ["minecraft:ender_eye"],
      ({ targetEyeCount }) => targetEyeCount,
      100,
    ),
    // Nothing in the End feeds the bot. A live bot went through without
    // food, could not heal after a fall, and died to an enderman.
    itemRequirement("food", COOKED_FOOD_ITEM_IDS, ({ targetFoodCount }) => targetFoodCount, 90),
    // Armor and a shield wear out over many deaths, and nothing replaced
    // them. A live bot came back to the End with neither, and endermen hit
    // it for 4.5 a blow until it died, run after run.
    itemRequirement("shield", ["minecraft:shield"], () => 1, 95),
    itemRequirement("chestplate", CHESTPLATE_ITEM_IDS, () => 1, 85),
    itemRequirement("helmet", HELMET_ITEM_IDS, () => 1, 84),
  ],
  // Nothing in the End feeds the bot, so food is stocked before the portal.
  // A live bot at two health went looking for food on the End island and
  // died there.
  [BeatGamePhase.FIGHT_ENDER_DRAGON]: [
    itemRequirement("ranged-weapon", ["minecraft:bow", "minecraft:crossbow"], () => 1, 80),
    itemRequirement("arrows", ["minecraft:arrow"], () => 32, 75),
  ],
  [BeatGamePhase.EXIT_END]: [],
  [BeatGamePhase.COMPLETE]: [],
};

const END_PICKAXE_REQUIREMENT = itemRequirement(
  "pickaxe",
  ["minecraft:iron_pickaxe", "minecraft:stone_pickaxe"],
  () => 1,
  104,
);

const PICKAXE_ITEM_IDS = [
  "minecraft:wooden_pickaxe",
  "minecraft:stone_pickaxe",
  "minecraft:iron_pickaxe",
  "minecraft:golden_pickaxe",
  "minecraft:diamond_pickaxe",
  "minecraft:netherite_pickaxe",
] as const;

const PICKAXE_HEAD_ITEM_IDS = [
  "minecraft:cobblestone",
  "minecraft:cobbled_deepslate",
  "minecraft:blackstone",
] as const;

/// Whether the carried items make a stone pickaxe: three stone, two sticks
/// and a crafting table, each from planks when not carried as is.
export function canCraftStonePickaxe(inventory: BeatGameInventory): boolean {
  const count = (itemIds: readonly string[]) =>
    itemIds.reduce((total, itemId) => total + (inventory.counts[itemId] ?? 0), 0);
  if (count(PICKAXE_ITEM_IDS) > 0 || count(PICKAXE_HEAD_ITEM_IDS) < 3) {
    return false;
  }
  const planks = count(PLANK_ITEM_IDS) + 4 * count(LOG_ITEM_IDS);
  const plankForSticks = (inventory.counts["minecraft:stick"] ?? 0) >= 2 ? 0 : 2;
  const plankForTable = (inventory.counts["minecraft:crafting_table"] ?? 0) > 0 ? 0 : 4;
  return planks >= plankForSticks + plankForTable;
}

export function requirementsForPhase(
  phase: BeatGamePhase,
  inventory: BeatGameInventory,
  strategy: BeatGameStrategy,
  context: BeatGameRequirementContext = {},
): Result.Result<readonly BeatGameItemRequirement[], TypeError> {
  const definitions =
    phase === BeatGamePhase.ENTER_NETHER
      ? portalRequirements(inventory, strategy, context.reusablePortalAvailable === true)
      : phase === BeatGamePhase.PREPARE_OVERWORLD
        ? prepareOverworldRequirements(inventory, context)
        : (phase === BeatGamePhase.LOCATE_STRONGHOLD ||
              // A live bot reached the portal room without beds and fought
              // with arrows. A bot going back in after a death fetches them.
              phase === BeatGamePhase.ACTIVATE_END_PORTAL) &&
            strategy.riskProfile === BeatGameRiskProfile.FAST &&
            context.bedUnavailable !== true
          ? // Beds set off under the perched dragon kill it in about four
            // explosions, far faster than arrows. They must be carried in.
            [...REQUIREMENTS[phase], DRAGON_BEDS_REQUIREMENT]
          : phase === BeatGamePhase.FIGHT_ENDER_DRAGON && canCraftStonePickaxe(inventory)
            ? // A live bot broke its last pickaxe in the End and dug its
              // dragon shelter by hand, fifteen seconds a block, so it was
              // still climbing out when the dragon took off. The End has no
              // wood or stone, so only a pickaxe it can craft from its pack
              // is asked for.
              [...REQUIREMENTS[phase], END_PICKAXE_REQUIREMENT]
            : REQUIREMENTS[phase];
  // Animals live on the surface. A live bot broke off its search at the
  // stronghold depth to hunt for food, and skeletons in the caves shot it.
  // Food is restocked before the dig, and the search goes on below.
  // A live bot woke 1,850 blocks from the portal and hunted for an hour in
  // a bare region, eating its stock as fast as it found it. Food for the
  // End is stocked near the portal room, after the walk.
  const reachableDefinitions =
    phase === BeatGamePhase.LOCATE_STRONGHOLD && context.underground === true
      ? definitions.filter(({ key }) => key !== "food-supply")
      : phase === BeatGamePhase.ACTIVATE_END_PORTAL && context.portalRoomDistant === true
        ? definitions.filter(({ key }) => !PORTAL_ROOM_PROVISION_KEYS.has(key))
        : definitions;
  const fastPreparation =
    phase === BeatGamePhase.PREPARE_OVERWORLD && strategy.riskProfile === BeatGameRiskProfile.FAST;
  // A live bot stood in a portal room with two frames already filled and
  // eleven eyes in its pack, and left to make a twelfth it did not need.
  const portalEyesNeeded =
    phase === BeatGamePhase.ACTIVATE_END_PORTAL ? context.portalEyesNeeded : undefined;
  return Result.map(
    Result.all(
      reachableDefinitions
        // oxlint-disable-next-line oxc/no-map-spread -- copies keep the shared requirement definitions unchanged
        .map((definition) =>
          portalEyesNeeded !== undefined && definition.key === "eyes-of-ender"
            ? { ...definition, target: () => portalEyesNeeded }
            : // A fast run takes its bed right after wood and a weapon: every night
              // without one costs ten minutes in a shelter.
              fastPreparation && definition.key === "bed"
              ? { ...definition, priority: FAST_BED_PRIORITY }
              : // A live fast run spent whole days stocking cooked food at full
                // hunger before it had any iron. The small food supply still
                // comes first; the full stock waits for the iron and the shield.
                fastPreparation && definition.key === "food"
                ? { ...definition, priority: FAST_COOKED_FOOD_PRIORITY }
                : // Once the iron is in hand the shield is a few seconds of
                  // crafting, and every night without it costs a shelter. A live
                  // run held four iron for a whole day while it searched for food.
                  fastPreparation &&
                    definition.key === "shield" &&
                    (inventory.counts["minecraft:iron_ingot"] ?? 0) > 0
                  ? { ...definition, priority: FAST_READY_SHIELD_PRIORITY }
                  : fastPreparation && definition.key === "chestplate"
                    ? { ...definition, priority: FAST_CHESTPLATE_PRIORITY }
                    : fastPreparation && definition.key === "helmet"
                      ? { ...definition, priority: FAST_HELMET_PRIORITY }
                      : definition,
        )
        .map((definition) => materializeRequirement(definition, inventory, strategy)),
    ),
    (requirements) =>
      requirements.toSorted(
        (left, right) => right.priority - left.priority || left.key.localeCompare(right.key),
      ),
  );
}

function prepareOverworldRequirements(
  inventory: BeatGameInventory,
  context: BeatGameRequirementContext,
): readonly BeatGameRequirementDefinition[] {
  const definitions = REQUIREMENTS[BeatGamePhase.PREPARE_OVERWORLD].filter(
    ({ key }) => key !== "bed" || context.bedUnavailable !== true,
  );
  const logTarget = overworldLogTarget(inventory);
  const investedIron = preparedEquipmentIronInvestment(inventory);
  // oxlint-disable-next-line oxc/no-map-spread -- copies keep the shared requirement definitions unchanged
  return definitions.map((definition) => {
    if (definition.key === "logs") {
      return {
        ...definition,
        target: ({ targetLogCount }) => Math.min(targetLogCount, logTarget),
      };
    }
    if (definition.key === "iron") {
      return {
        ...definition,
        target: ({ targetIronCount }) => Math.max(0, targetIronCount - investedIron),
      };
    }
    return definition;
  });
}

function preparedEquipmentIronInvestment(inventory: BeatGameInventory): number {
  const hasShield = (inventory.counts["minecraft:shield"] ?? 0) > 0;
  const hasDurablePickaxe = [
    "minecraft:netherite_pickaxe",
    "minecraft:diamond_pickaxe",
    "minecraft:iron_pickaxe",
  ].some((itemId) => (inventory.counts[itemId] ?? 0) > 0);
  const hasLiquidContainer =
    (inventory.counts["minecraft:bucket"] ?? 0) +
      (inventory.counts["minecraft:water_bucket"] ?? 0) +
      (inventory.counts["minecraft:lava_bucket"] ?? 0) >
    0;
  const hasIgnition =
    (inventory.counts["minecraft:flint_and_steel"] ?? 0) > 0 ||
    (inventory.counts["minecraft:fire_charge"] ?? 0) > 0;
  return (
    Number(hasShield) +
    3 * Number(hasDurablePickaxe) +
    3 * Number(hasLiquidContainer) +
    Number(hasIgnition)
  );
}

function overworldLogTarget(inventory: BeatGameInventory): number {
  if ((inventory.counts["minecraft:shield"] ?? 0) > 0) {
    return 2;
  }
  if (
    (inventory.counts["minecraft:raw_iron"] ?? 0) > 0 ||
    (inventory.counts["minecraft:iron_ingot"] ?? 0) > 0
  ) {
    return 2;
  }
  const hasCookedFood = COOKED_FOOD_ITEM_IDS.some((itemId) => (inventory.counts[itemId] ?? 0) > 0);
  if (hasCookedFood) {
    return 3;
  }
  const hasMiningPickaxe = [
    "minecraft:wooden_pickaxe",
    "minecraft:stone_pickaxe",
    "minecraft:iron_pickaxe",
    "minecraft:diamond_pickaxe",
    "minecraft:netherite_pickaxe",
  ].some((itemId) => (inventory.counts[itemId] ?? 0) > 0);
  return hasMiningPickaxe ? 4 : Number.POSITIVE_INFINITY;
}

function portalRequirements(
  inventory: BeatGameInventory,
  strategy: BeatGameStrategy,
  reusablePortalAvailable: boolean,
): readonly BeatGameRequirementDefinition[] {
  const survivalRequirements = REQUIREMENTS[BeatGamePhase.PREPARE_OVERWORLD]
    .filter(
      ({ key }) =>
        key !== "iron" &&
        key !== "water-bucket" &&
        key !== "ignition" &&
        key !== "bed" &&
        // Endermen guard the pearls, and their hits come through a shield. A
        // live bot hunting them in golden boots died to three hits after
        // breaking off the fight. With every blaze rod in hand, the bot
        // returns to the Nether only in its armor.
        ((key !== "chestplate" && key !== "helmet") ||
          (inventory.counts["minecraft:blaze_rod"] ?? 0) >= strategy.targetBlazeRodCount),
    )
    // oxlint-disable-next-line oxc/no-map-spread -- copies keep the shared requirement definitions unchanged
    .map((definition) => {
      if (definition.key === "logs") {
        return {
          ...definition,
          target: ({ targetLogCount }: BeatGameStrategy) =>
            Math.min(targetLogCount, PORTAL_LOG_RESERVE),
        };
      }
      if (definition.key === "food-supply") {
        return {
          ...definition,
          target: ({ targetFoodCount }: BeatGameStrategy) => Math.min(targetFoodCount, 8),
        };
      }
      // Water, lava and iron all take digging. A live run lost its pickaxe,
      // went for water first, and dug stone by hand for ten minutes while it
      // carried what it needed for a new stone pickaxe.
      if (definition.key === "pickaxe") {
        return { ...definition, priority: PORTAL_PICKAXE_PRIORITY };
      }
      return definition;
    });
  if (reusablePortalAvailable) {
    return [
      ...survivalRequirements,
      ...((inventory.counts["minecraft:shield"] ?? 0) === 0
        ? [itemRequirement("iron", ["minecraft:iron_ingot"], () => 1, 103)]
        : []),
    ];
  }
  const hasCompleteObsidianFrame =
    (inventory.counts["minecraft:obsidian"] ?? 0) >= strategy.targetObsidianCount;
  const useObsidian =
    strategy.portalStrategy === PortalStrategy.OBSIDIAN ||
    (strategy.portalStrategy === PortalStrategy.AUTO && hasCompleteObsidianFrame);
  const missingLiquidBuckets =
    Number((inventory.counts["minecraft:water_bucket"] ?? 0) === 0) +
    Number(!useObsidian && (inventory.counts["minecraft:lava_bucket"] ?? 0) === 0);
  const missingBucketCount = Math.max(
    0,
    missingLiquidBuckets - (inventory.counts["minecraft:bucket"] ?? 0),
  );
  const portalEquipmentIronTarget =
    3 * missingBucketCount +
    Number((inventory.counts["minecraft:shield"] ?? 0) === 0) +
    Number(
      (inventory.counts["minecraft:flint_and_steel"] ?? 0) === 0 &&
        (inventory.counts["minecraft:fire_charge"] ?? 0) === 0,
    );
  return [
    ...survivalRequirements,
    ...(useObsidian &&
    !hasCompleteObsidianFrame &&
    (inventory.counts["minecraft:diamond_pickaxe"] ?? 0) === 0
      ? [itemRequirement("diamond-pickaxe", ["minecraft:diamond_pickaxe"], () => 1, 110)]
      : []),
    ...(portalEquipmentIronTarget > 0
      ? [itemRequirement("iron", ["minecraft:iron_ingot"], () => portalEquipmentIronTarget, 103)]
      : []),
    useObsidian
      ? itemRequirement(
          "obsidian",
          ["minecraft:obsidian"],
          ({ targetObsidianCount }) => targetObsidianCount,
          100,
        )
      : itemRequirement("lava-bucket", ["minecraft:lava_bucket"], () => 1, 100),
    itemRequirement("water-bucket", ["minecraft:water_bucket"], () => 1, 101),
    itemRequirement(
      "ignition",
      ["minecraft:flint_and_steel", "minecraft:fire_charge"],
      () => 1,
      90,
    ),
  ];
}

export function unsatisfiedRequirements(
  phase: BeatGamePhase,
  inventory: BeatGameInventory,
  strategy: BeatGameStrategy,
  context: BeatGameRequirementContext = {},
): Result.Result<readonly BeatGameItemRequirement[], TypeError> {
  return Result.map(requirementsForPhase(phase, inventory, strategy, context), (requirements) =>
    requirements.filter(({ satisfied }) => !satisfied),
  );
}

export function requirementCount(
  inventory: BeatGameInventory,
  definition: Pick<BeatGameRequirementDefinition, "itemIds" | "tags">,
): number {
  const direct = (definition.itemIds ?? []).reduce(
    (total, itemId) => total + (inventory.counts[itemId] ?? 0),
    0,
  );
  const tagged = (definition.tags ?? []).reduce(
    (total, tag) => total + (inventory.counts[`#${tag}`] ?? 0),
    0,
  );
  return Math.max(direct, tagged);
}

// Gold boots last 91 points, and each hit wears them. A live bot's boots
// broke in an enderman fight, and a piglin killed it twenty seconds later.
// Worn-out boots no longer count, so a new pair is made while the old pair
// still keeps piglins calm.
const GOLD_BOOTS_REPLACEMENT_DURABILITY = 30;

function hasWornOutGoldBoots(inventory: BeatGameInventory): boolean {
  const remaining = inventory.remainingDurability?.["minecraft:golden_boots"];
  return remaining !== undefined && remaining < GOLD_BOOTS_REPLACEMENT_DURABILITY;
}

// A live bot's stone sword broke two hits into a zombie fight in a tunnel,
// and the zombie beat it to death while it punched back. A nearly broken
// weapon no longer counts, so a new one is made while the old one works.
const MELEE_WEAPON_REPLACEMENT_DURABILITY = 30;

function usableMeleeWeaponCount(
  inventory: BeatGameInventory,
  definition: Pick<BeatGameRequirementDefinition, "itemIds">,
): number {
  return (definition.itemIds ?? []).filter((itemId) => {
    if ((inventory.counts[itemId] ?? 0) === 0) {
      return false;
    }
    const remaining = inventory.remainingDurability?.[itemId];
    return remaining === undefined || remaining >= MELEE_WEAPON_REPLACEMENT_DURABILITY;
  }).length;
}

/// Counts what a requirement can rely on: worn-out gold boots and weapons
/// do not count, and pearls and blaze rods already made into eyes of ender
/// still do.
export function usableRequirementCount(
  inventory: BeatGameInventory,
  definition: Pick<BeatGameRequirementDefinition, "key" | "itemIds" | "tags">,
): number {
  if (definition.key === "gold-boots" && hasWornOutGoldBoots(inventory)) {
    return 0;
  }
  if (definition.key === "melee-weapon") {
    return usableMeleeWeaponCount(inventory, definition);
  }
  // A live bot crafted eleven eyes, lost the twelfth, and went back to the
  // Nether for a pearl. It then began collecting all seven blaze rods and
  // twelve pearls again, because the eyes it carried were not counted.
  const eyes = inventory.counts["minecraft:ender_eye"] ?? 0;
  if (definition.key === "ender-pearls") {
    return requirementCount(inventory, definition) + eyes;
  }
  if (definition.key === "blaze-rods") {
    const powder = inventory.counts["minecraft:blaze_powder"] ?? 0;
    return requirementCount(inventory, definition) + Math.floor((eyes + powder) / 2);
  }
  return requirementCount(inventory, definition);
}

function materializeRequirement(
  definition: BeatGameRequirementDefinition,
  inventory: BeatGameInventory,
  strategy: BeatGameStrategy,
): Result.Result<BeatGameItemRequirement, TypeError> {
  const target = definition.target(strategy);
  if (!Number.isFinite(target) || target < 0) {
    return Result.fail(
      new TypeError(`${definition.key}.target must be a non-negative finite number`),
    );
  }
  const targetCount = Math.floor(target);
  const currentCount = usableRequirementCount(inventory, definition);
  return Result.succeed({
    key: definition.key,
    itemIds: definition.itemIds ?? [],
    tags: definition.tags ?? [],
    targetCount,
    currentCount,
    priority: definition.priority,
    satisfied: currentCount >= targetCount,
  });
}

function itemRequirement(
  key: string,
  itemIds: readonly string[],
  target: BeatGameRequirementDefinition["target"],
  priority: number,
): BeatGameRequirementDefinition {
  return { key, itemIds, target, priority };
}

const DRAGON_BEDS_REQUIREMENT = itemRequirement(
  "dragon-beds",
  BED_ITEM_IDS,
  () => DRAGON_BED_COUNT,
  60,
);
