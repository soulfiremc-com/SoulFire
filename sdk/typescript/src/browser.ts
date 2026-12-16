import type { Effect, Layer, Scope } from "effect";

import type { SoulFireOptions } from "./client.js";
import { connectWithFetch, layerWithFetch } from "./fetch-http-client.js";
import {
  type SoulFireService,
  SoulFire as UniversalSoulFire,
  type SoulFireClient,
  type ConnectedSoulFireClient,
  type SoulFireConnectionError,
} from "./index.js";

// oxlint-disable-next-line import/export -- The explicit platform export shadows the star export.
export * from "./index.js";

/**
 * Browser entry point backed by Effect Platform's fetch client.
 */
export const SoulFire: {
  readonly scoped: typeof UniversalSoulFire.scoped;
  readonly unauthenticated: typeof SoulFireClient.unauthenticated;
  readonly connectManaged: typeof SoulFireClient.connectManaged;
  readonly connectWithHttpClient: typeof UniversalSoulFire.connectWithHttpClient;
  readonly layerWithHttpClient: typeof UniversalSoulFire.layerWithHttpClient;
  readonly connect: (
    options: SoulFireOptions,
  ) => Effect.Effect<ConnectedSoulFireClient, SoulFireConnectionError, Scope.Scope>;
  readonly layer: (
    options: SoulFireOptions,
  ) => Layer.Layer<SoulFireService, SoulFireConnectionError>;
} = {
  ...UniversalSoulFire,
  connect: connectWithFetch,
  layer: layerWithFetch,
} as const;
