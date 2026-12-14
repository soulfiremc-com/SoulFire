import { expect } from "bun:test";

// Bun types its asymmetric matchers as `AsymmetricMatcher` or `any`. The typed
// assertions reject the first inside expected values. This wrapper returns `never`,
// which fits any expected value without letting `any` leak into it.
// oxlint-disable typescript/no-unsafe-type-assertion -- A matcher stands in for any expected value.
export const objectContaining = (expected: object): never =>
  expect.objectContaining(expected) as never;
