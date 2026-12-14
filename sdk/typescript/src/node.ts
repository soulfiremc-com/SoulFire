import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import { Effect, Layer, type Scope } from "effect";

import type { SoulFireOptions } from "./client.js";
import {
  type SoulFireBot,
  type SoulFireClient,
  SoulFireConnectionError,
  type SoulFireOperationError,
  SoulFireService,
  SoulFire as UniversalSoulFire,
} from "./index.js";
import type { ManagedBotOptions, SoulFireInstallOptions } from "./install-types.js";
import { installLocalServer } from "./local-server.js";
import { makeEffectHttpClientFetch } from "./platform.js";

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

function install(
  options: SoulFireInstallOptions = {},
): Effect.Effect<SoulFireClient, SoulFireConnectionError, Scope.Scope> {
  return Effect.gen(function* () {
    // oxlint-disable-next-line effecttsgo/unstable-api-usage -- install downloads through the same fetch HttpClient layer that the published node entry point binds
    const httpClient = yield* HttpClient.HttpClient;
    const fetchImplementation = options.fetch ?? makeEffectHttpClientFetch(httpClient);
    const localServer = yield* installLocalServer({
      ...options,
      fetch: fetchImplementation,
    });
    return yield* UniversalSoulFire.connectManaged(
      connectionOptions(localServer.info.baseUrl, localServer.token, {
        ...options,
        fetch: fetchImplementation,
      }),
      localServer,
    );
  }).pipe(
    Effect.mapError((cause) => new SoulFireConnectionError({ cause })),
    // oxlint-disable-next-line effecttsgo/strict-effect-provide, effecttsgo/unstable-api-usage -- the published platform entry point binds the stateless fetch HttpClient layer behind connectWithHttpClient
    Effect.provide(FetchHttpClient.layer),
  );
}

function installLayer(
  options: SoulFireInstallOptions = {},
): Layer.Layer<SoulFireService, SoulFireConnectionError> {
  return Layer.effect(SoulFireService, install(options));
}

function createBot(
  options: ManagedBotOptions,
): Effect.Effect<SoulFireBot, SoulFireConnectionError | SoulFireOperationError, Scope.Scope> {
  return Effect.gen(function* () {
    const client = yield* install(options.installation);
    return yield* client.createBot(options);
  });
}

/**
 * Node.js and Bun connection and managed installation helpers.
 *
 * `connect` checks compatibility with an existing SoulFire server. `install`
 * downloads and starts a local server, while `createBot` also provisions a ready
 * bot. These operations require `Scope`. Cleanup stops the managed process and
 * leaves downloaded files and persistent data in place.
 *
 * @remarks
 * Import this object from `@soulfiremc/sdk/node` or `@soulfiremc/sdk/bun`.
 * `createBot` uses offline authentication unless configured otherwise. Its
 * Minecraft address is separate from a remote client's gRPC-Web URL.
 * @category Connection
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
  readonly install: (
    options?: SoulFireInstallOptions,
  ) => Effect.Effect<SoulFireClient, SoulFireConnectionError, Scope.Scope>;
  readonly installLayer: (
    options?: SoulFireInstallOptions,
  ) => Layer.Layer<SoulFireService, SoulFireConnectionError>;
  readonly createBot: (
    options: ManagedBotOptions,
  ) => Effect.Effect<SoulFireBot, SoulFireConnectionError | SoulFireOperationError, Scope.Scope>;
} = {
  ...UniversalSoulFire,
  connect,
  layer,
  install,
  installLayer,
  createBot,
} as const;

function connectionOptions(
  baseUrl: string,
  token: string,
  options: SoulFireInstallOptions,
): SoulFireOptions {
  return {
    baseUrl,
    token,
    ...(options.defaultTimeoutMs === undefined
      ? {}
      : { defaultTimeoutMs: options.defaultTimeoutMs }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.interceptors === undefined ? {} : { interceptors: options.interceptors }),
  };
}
