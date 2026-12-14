import { expect } from "bun:test";

// Bun types its asymmetric matchers as `AsymmetricMatcher` or `any`. The typed
// assertions reject the first inside expected values. These wrappers return `never`,
// which fits any expected value without letting `any` leak into it.
// oxlint-disable typescript/no-unsafe-type-assertion -- A matcher stands in for any expected value.

export const arrayContaining = (expected: unknown[]): never =>
  expect.arrayContaining(expected) as never;

export const closeTo = (expected: number, precision?: number): never =>
  expect.closeTo(expected, precision) as never;

export const objectContaining = (expected: object): never =>
  expect.objectContaining(expected) as never;

export const stringContaining = (expected: string): never =>
  expect.stringContaining(expected) as never;

export const stringMatching = (expected: string | RegExp): never =>
  expect.stringMatching(expected) as never;

export const anyInstanceOf = (type: new (...args: never[]) => unknown): never =>
  expect.any(type) as never;
