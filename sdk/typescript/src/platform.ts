import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpMethod from "effect/http/HttpMethod";
import { Effect, Exit, Fiber, Record as EffectRecord, Schema, Scope, Stream } from "effect";

/**
 * Adapts an Effect Platform HTTP client to the Fetch contract used by
 * ConnectRPC. This keeps SoulFire transports portable across any runtime with
 * an `HttpClient` layer.
 */
// oxlint-disable-next-line effecttsgo/unstable-api-usage -- makeEffectHttpClientFetch is the published @soulfiremc/sdk/platform adapter from an Effect HttpClient to Fetch; its parameter type is public API
export function makeEffectHttpClientFetch(client: HttpClient.HttpClient): typeof globalThis.fetch {
  const fetchResponse = Effect.fnUntraced(function* (
    input: Parameters<typeof globalThis.fetch>[0],
    init: Parameters<typeof globalThis.fetch>[1],
  ) {
    const webRequest = yield* Effect.try({
      try: () => new Request(input, init),
      catch: (cause) => FetchRejection.make({ cause }),
    });
    const aborted = abortFailure(webRequest.signal);
    const method = webRequest.method;
    // oxlint-disable-next-line effecttsgo/unstable-api-usage -- makeEffectHttpClientFetch is the published @soulfiremc/sdk/platform adapter from an Effect HttpClient to Fetch; it builds HttpClient requests
    if (!HttpMethod.isHttpMethod(method)) {
      return yield* FetchRejection.make({
        cause: new TypeError(`Unsupported HTTP method: ${method}`),
      });
    }
    // oxlint-disable-next-line effecttsgo/unstable-api-usage -- makeEffectHttpClientFetch is the published @soulfiremc/sdk/platform adapter from an Effect HttpClient to Fetch; it builds HttpClient requests
    let request = HttpClientRequest.make(method)(webRequest.url);
    if (method !== "GET" && method !== "HEAD") {
      const body = yield* Effect.tryPromise({
        try: () => webRequest.arrayBuffer(),
        catch: (cause) => FetchRejection.make({ cause }),
      });
      // oxlint-disable-next-line effecttsgo/unstable-api-usage -- makeEffectHttpClientFetch is the published @soulfiremc/sdk/platform adapter from an Effect HttpClient to Fetch; it builds HttpClient requests
      request = HttpClientRequest.bodyUint8Array(request, new Uint8Array(body));
    }
    // oxlint-disable-next-line effecttsgo/unstable-api-usage -- makeEffectHttpClientFetch is the published @soulfiremc/sdk/platform adapter from an Effect HttpClient to Fetch; it builds HttpClient requests
    request = HttpClientRequest.setHeaders(request, webRequest.headers.entries());
    // The HTTP request lives until this scope closes: when the body ends or the reader cancels
    // it, and as soon as the signal aborts. The body's own abort handling runs only while
    // something reads it, so a consumer that stops reading would otherwise keep the request open.
    const requestScope = yield* Scope.make();
    const abortWatcher = yield* aborted.pipe(
      Effect.catchTag("FetchRejection", () => Scope.close(requestScope, Exit.void)),
      Effect.forkIn(requestScope),
    );
    const endRequest = Fiber.interrupt(abortWatcher).pipe(
      Effect.andThen(Scope.close(requestScope, Exit.void)),
    );
    // oxlint-disable-next-line effecttsgo/unstable-api-usage -- makeEffectHttpClientFetch is the published @soulfiremc/sdk/platform adapter from an Effect HttpClient to Fetch; the request scope lets it abort the request
    const response = yield* HttpClient.withScope(client)
      .execute(request)
      .pipe(
        Scope.provide(requestScope),
        Effect.raceFirst(aborted),
        Effect.onError(() => endRequest),
      );
    // Fetch resolves with the headers. The body streams afterwards, until the reader cancels it
    // or the request signal aborts. A read after the abort fails with the abort reason.
    const body = Stream.toReadableStream(
      response.stream.pipe(
        Stream.interruptWhen(aborted.pipe(Effect.catchTag("FetchRejection", dieWithCause))),
        Stream.catchCause((cause) =>
          webRequest.signal.aborted
            ? Stream.die(webRequest.signal.reason)
            : Stream.failCause(cause),
        ),
        Stream.ensuring(endRequest),
      ),
    );
    return new Response(body, {
      headers: EffectRecord.toEntries<string, string>(response.headers),
      status: response.status,
    });
  });

  return (input, init) =>
    // oxlint-disable-next-line eslint/no-restricted-properties -- ConnectRPC calls this function as Fetch, which must return a Promise of the Response
    Effect.runPromise(
      fetchResponse(input, init).pipe(Effect.catchTag("FetchRejection", dieWithCause)),
    );
}

/** A value that Fetch rejects with as it is. */
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class FetchRejection extends Schema.TaggedError<
  FetchRejection,
  { readonly brand: unique symbol }
>()("FetchRejection", {
  cause: Schema.Unknown,
}) {}

/** Fetch rejects with the original value, such as a TypeError or the signal's abort reason. */
function dieWithCause(rejection: FetchRejection) {
  return Effect.die(rejection.cause);
}

/** Fails with the signal's reason once it aborts, as Fetch rejects with the abort reason. */
function abortFailure(signal: AbortSignal): Effect.Effect<never, FetchRejection> {
  return Effect.callback<never, FetchRejection>((resume) => {
    const abort = () => {
      resume(Effect.fail(FetchRejection.make({ cause: signal.reason })));
    };
    if (signal.aborted) {
      abort();
      return Effect.void;
    }
    signal.addEventListener("abort", abort, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener("abort", abort);
    });
  });
}
