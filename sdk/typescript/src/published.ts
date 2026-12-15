// Published synchronous @soulfiremc/sdk APIs, such as `client.plugins`, `bot.tasks`,
// `itemSelector` or `goals.any`, report misuse by throwing. That is part of their public
// contract, so changing it would break callers. SDK code uses Effect or Result forms
// instead; these helpers are the one place the published synchronous API throws.

export function throwPublished(error: Error): never {
  // oxlint-disable-next-line effect-native/no-throw -- published synchronous SDK APIs signal misuse by throwing; their signatures are public API
  throw error;
}

export function requirePublished<T>(value: T | undefined, message: string): T {
  return value ?? throwPublished(new Error(message));
}
