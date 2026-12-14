import { Config, Effect, Option, Schema } from "effect";

/// A smoke setting is present but invalid.
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
export class SmokeSettingError extends Schema.TaggedError<
  SmokeSettingError,
  { readonly brand: unique symbol }
>()("SmokeSettingError", { message: Schema.String }) {}

/// Reads a setting from the current ConfigProvider, which is the process
/// environment by default. Surrounding whitespace is removed, and an empty value
/// counts as unset.
export const optionalSetting = Effect.fn("optionalSetting")(function* (name: string) {
  const configured = yield* Config.option(Config.String(name));
  const value = Option.getOrUndefined(configured)?.trim();
  return value === undefined || value.length === 0 ? undefined : value;
});

export const textSetting = Effect.fn("textSetting")(function* (name: string, fallback: string) {
  return (yield* optionalSetting(name)) ?? fallback;
});

export const requiredSetting = Effect.fn("requiredSetting")(function* (name: string) {
  const value = yield* optionalSetting(name);
  if (value === undefined) {
    return yield* SmokeSettingError.make({ message: `${name} is required` });
  }
  return value;
});

export const booleanSetting = Effect.fn("booleanSetting")(function* (
  name: string,
  fallback: boolean,
) {
  const value = (yield* optionalSetting(name))?.toLowerCase();
  if (value === undefined) {
    return fallback;
  }
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  return yield* SmokeSettingError.make({ message: `${name} must be true or false` });
});

export const optionalPositiveIntegerSetting = Effect.fn("optionalPositiveIntegerSetting")(
  function* (name: string) {
    const value = yield* optionalSetting(name);
    if (value === undefined) {
      return undefined;
    }
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number < 1) {
      return yield* SmokeSettingError.make({ message: `${name} must be a positive integer` });
    }
    return number;
  },
);

export const positiveIntegerSetting = Effect.fn("positiveIntegerSetting")(function* (
  name: string,
  fallback: number,
) {
  return (yield* optionalPositiveIntegerSetting(name)) ?? fallback;
});

// A kept world must outlive a Docker daemon restart. Two live probes lost
// their servers when the daemon restarted and --rm deleted the containers.
export function minecraftContainerLifecycleArguments(keepContainer: boolean): readonly string[] {
  return keepContainer ? ["--restart", "unless-stopped"] : ["--rm"];
}
