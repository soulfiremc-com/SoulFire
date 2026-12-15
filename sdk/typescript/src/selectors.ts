import { throwPublished } from "./published.js";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { Effect, Result } from "effect";
import { TaskInputError } from "./errors.js";
import type { ItemSelectorSchema } from "./generated/soulfire/inventory_pb.js";

export type ItemSelectorInput = string | MessageInitShape<typeof ItemSelectorSchema>;

/** An item ID or a #tag, with the Minecraft namespace as the default. */
export function itemSelector(
  input: ItemSelectorInput,
): MessageInitShape<typeof ItemSelectorSchema> {
  const selector = parseItemSelector(input);
  return Result.getOrElse(selector, (error) => throwPublished(new TypeError(error.message)));
}

/** The checked form of `itemSelector` for SDK code. */
export function parseItemSelector(
  input: ItemSelectorInput,
): Result.Result<MessageInitShape<typeof ItemSelectorSchema>, TaskInputError> {
  if (typeof input !== "string") return Result.succeed(input);
  return input.startsWith("#")
    ? Result.map(resourceId(input.slice(1)), (tag) => ({ tags: [tag] }))
    : Result.map(resourceId(input), (itemId) => ({ itemIds: [itemId] }));
}

export function blockSelectors(
  input: string | readonly string[],
): Effect.Effect<{ blockIds: string[]; tags: string[] }, TaskInputError> {
  return Effect.gen(function* () {
    const blockIds: string[] = [];
    const tags: string[] = [];
    for (const value of typeof input === "string" ? [input] : input) {
      const isTag = value.startsWith("#");
      const id = yield* Effect.fromResult(resourceId(isTag ? value.slice(1) : value));
      if (isTag) tags.push(id);
      else blockIds.push(id);
    }
    return { blockIds, tags };
  });
}

function resourceId(value: string): Result.Result<string, TaskInputError> {
  const id = value.includes(":") ? value : `minecraft:${value}`;
  return /^[a-z0-9_.-]+:[a-z0-9/._-]+$/u.test(id)
    ? Result.succeed(id)
    : Result.fail(new TaskInputError({ message: `Invalid Minecraft resource ID: ${value}` }));
}
