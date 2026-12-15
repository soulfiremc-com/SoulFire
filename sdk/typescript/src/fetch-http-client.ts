import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import { Effect, Layer, type Scope } from "effect";

import type { SoulFireOptions } from "./client.js";
import {
  type ConnectedSoulFireClient,
  type SoulFireConnectionError,
  type SoulFireService,
  SoulFire as UniversalSoulFire,
} from "./index.js";

/**
 * Provides Effect's stateless fetch HttpClient. The browser and Node.js entry points share this
 * binding behind `connect`, `layer` and `install`.
 */
export function provideFetchHttpClient<A, E>(
  // oxlint-disable-next-line effecttsgo/unstable-api-usage -- the published browser and Node.js entry points bind Effect's fetch HttpClient for callers that do not provide one
  effect: Effect.Effect<A, E, Scope.Scope | HttpClient.HttpClient>,
): Effect.Effect<A, E, Scope.Scope> {
  // oxlint-disable-next-line effecttsgo/strict-effect-provide, effecttsgo/unstable-api-usage -- the published browser and Node.js entry points bind Effect's stateless fetch HttpClient for callers that do not provide one
  return Effect.provide(effect, FetchHttpClient.layer);
}

/** `SoulFire.connect` for entry points that send requests with fetch. */
export function connectWithFetch(
  options: SoulFireOptions,
): Effect.Effect<ConnectedSoulFireClient, SoulFireConnectionError, Scope.Scope> {
  return provideFetchHttpClient(UniversalSoulFire.connectWithHttpClient(options));
}

/** `SoulFire.layer` for entry points that send requests with fetch. */
export function layerWithFetch(
  options: SoulFireOptions,
): Layer.Layer<SoulFireService, SoulFireConnectionError> {
  // oxlint-disable-next-line effecttsgo/unstable-api-usage -- the published browser and Node.js entry points bind Effect's fetch HttpClient for callers that do not provide one
  return UniversalSoulFire.layerWithHttpClient(options).pipe(Layer.provide(FetchHttpClient.layer));
}
