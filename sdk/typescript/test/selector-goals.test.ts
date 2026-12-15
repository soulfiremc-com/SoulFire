import { describe, expect, test } from "bun:test";
import { Result } from "effect";
import { goals } from "../src/pathfinding.js";
import { itemSelector } from "../src/selectors.js";

describe("checked SDK inputs", () => {
  test("normalizes selectors and rejects malformed resource IDs", () => {
    expect(itemSelector("apple")).toEqual(Result.succeed({ itemIds: ["minecraft:apple"] }));
    expect(itemSelector("#custom:logs")).toEqual(Result.succeed({ tags: ["custom:logs"] }));
    expect(itemSelector("#Bad Tag")).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "TaskInputError" },
    });
  });

  test("rejects empty composite goals and preserves the order of alternatives", () => {
    expect(goals.any([])).toMatchObject({ _tag: "Failure", failure: { _tag: "TaskInputError" } });
    const alternatives = [goals.y(25), goals.y(50)];
    expect(goals.any(alternatives)).toMatchObject({
      _tag: "Success",
      success: { goal: { case: "any", value: { goals: alternatives } } },
    });
  });
});
