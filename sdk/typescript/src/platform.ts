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
    const status = response.status;
    const bodyless = method === "HEAD" || status === 204 || status === 205 || status === 304;
    // A bodyless response has no reader to own the request scope.
    if (bodyless) yield* endRequest;
    return yield* Effect.try({
      try: () => {
        const headers = EffectRecord.toEntries<string, string>(response.headers);
        if (bodyless) return new Response(null, { headers, status });
        const body = Stream.toReadableStream(
          response.stream.pipe(
            Stream.interruptWhen(aborted),
            Stream.catchCause((cause) =>
              webRequest.signal.aborted
                ? Stream.fail(fetchError(webRequest.signal.reason))
                : Stream.failCause(cause),
            ),
            Stream.ensuring(endRequest),
          ),
        );
        return new Response(body, { headers, status });
      },
      catch: (cause) => FetchRejection.make({ cause }),
    }).pipe(Effect.onError(() => endRequest));
  });

  return (input, init) =>
    // oxlint-disable-next-line eslint/no-restricted-properties -- ConnectRPC calls this function as Fetch, which must return a Promise of the Response
    Effect.runPromise(
      fetchResponse(input, init).pipe(
        Effect.mapError((failure) =>
          failure._tag === "FetchRejection" ? fetchError(failure.cause) : failure,
        ),
      ),
    );
}

/** Wrap request validation and cancellation until the Fetch boundary. */
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class FetchRejection extends Schema.TaggedError<
  FetchRejection,
  { readonly brand: unique symbol }
>()("FetchRejection", {
  cause: Schema.Unknown,
}) {}

/** Keep native Request and Abort errors intact at the Fetch boundary. */
function fetchError(cause: unknown) {
  return cause instanceof Error ? cause : FetchRejection.make({ cause });
}

/** Keep the signal reason until the request or the stream handles the abort. */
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
