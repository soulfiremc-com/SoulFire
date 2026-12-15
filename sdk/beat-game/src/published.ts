// Published synchronous @soulfiremc/beat-game APIs, such as `requirementsForPhase`, strategy
// options and the JSON checkpoint store constructor, report invalid input by throwing. That is
// part of their public contract. Effect code uses typed failures instead; this helper is the
// one place the published synchronous API throws.

export function throwPublished(error: Error): never {
  // oxlint-disable-next-line effect-native/no-throw -- published synchronous beat-game APIs signal invalid input by throwing; their signatures are public API
  throw error;
}
