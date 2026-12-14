import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import { Effect, Layer, type Scope } from "effect";

import type { SoulFireOptions } from "./client.js";
import {
  type SoulFireService,
  SoulFire as UniversalSoulFire,
  type SoulFireClient,
  type SoulFireConnectionError,
} from "./index.js";

// oxlint-disable-next-line import/export -- The explicit platform export shadows the star export.
export * from "./index.js";

function connect(
  options: SoulFireOptions,
): Effect.Effect<SoulFireClient, SoulFireConnectionError, Scope.Scope> {
  return UniversalSoulFire.connectWithHttpClient(options).pipe(
    // oxlint-disable-next-line effecttsgo/strict-effect-provide, effecttsgo/unstable-api-usage -- the published platform entry point binds the stateless fetch HttpClient layer behind connectWithHttpClient
    Effect.provide(FetchHttpClient.layer),
  );
}

function layer(options: SoulFireOptions): Layer.Layer<SoulFireService, SoulFireConnectionError> {
  // oxlint-disable-next-line effecttsgo/unstable-api-usage -- the published platform entry point binds the fetch HttpClient layer behind connectWithHttpClient
  return UniversalSoulFire.layerWithHttpClient(options).pipe(Layer.provide(FetchHttpClient.layer));
}

/**
 * Browser entry point backed by Effect Platform's fetch client.
 */
export const SoulFire: {
  readonly unauthenticated: typeof SoulFireClient.unauthenticated;
  readonly connectManaged: typeof SoulFireClient.connectManaged;
  readonly connectWithHttpClient: (
    options: SoulFireOptions,
    // oxlint-disable-next-line effecttsgo/unstable-api-usage -- SoulFire.connectWithHttpClient and layerWithHttpClient are published API that require a caller-provided Effect HttpClient
  ) => Effect.Effect<SoulFireClient, SoulFireConnectionError, Scope.Scope | HttpClient.HttpClient>;
  readonly layerWithHttpClient: (
    options: SoulFireOptions,
    // oxlint-disable-next-line effecttsgo/unstable-api-usage -- SoulFire.connectWithHttpClient and layerWithHttpClient are published API that require a caller-provided Effect HttpClient
  ) => Layer.Layer<SoulFireService, SoulFireConnectionError, HttpClient.HttpClient>;
  readonly connect: (
    options: SoulFireOptions,
  ) => Effect.Effect<SoulFireClient, SoulFireConnectionError, Scope.Scope>;
  readonly layer: (
    options: SoulFireOptions,
  ) => Layer.Layer<SoulFireService, SoulFireConnectionError>;
} = {
  ...UniversalSoulFire,
  connect,
  layer,
} as const;
