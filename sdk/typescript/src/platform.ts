import type * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpMethod from "effect/http/HttpMethod";
import { Effect, Record as EffectRecord, Stream } from "effect";

/**
 * Adapts an Effect Platform HTTP client to the Fetch contract used by
 * ConnectRPC. This keeps SoulFire transports portable across any runtime with
 * an `HttpClient` layer.
 */
// oxlint-disable-next-line effecttsgo/unstable-api-usage -- makeEffectHttpClientFetch is the published @soulfiremc/sdk/platform adapter from an Effect HttpClient to Fetch; its parameter type is public API
export function makeEffectHttpClientFetch(client: HttpClient.HttpClient): typeof globalThis.fetch {
  // oxlint-disable-next-line effecttsgo/async-function -- ConnectRPC calls this Fetch implementation and needs a Promise-returning function
  return async (input, init) => {
    const webRequest = new Request(input, init);
    const method = webRequest.method;
    // oxlint-disable-next-line effecttsgo/unstable-api-usage -- makeEffectHttpClientFetch is the published @soulfiremc/sdk/platform adapter from an Effect HttpClient to Fetch; it builds HttpClient requests
    if (!HttpMethod.isHttpMethod(method)) {
      throw new TypeError(`Unsupported HTTP method: ${method}`);
    }
    // oxlint-disable-next-line effecttsgo/unstable-api-usage -- makeEffectHttpClientFetch is the published @soulfiremc/sdk/platform adapter from an Effect HttpClient to Fetch; it builds HttpClient requests
    let request = HttpClientRequest.make(method)(webRequest.url);
    if (webRequest.method !== "GET" && webRequest.method !== "HEAD") {
      // oxlint-disable-next-line effecttsgo/unstable-api-usage -- makeEffectHttpClientFetch is the published @soulfiremc/sdk/platform adapter from an Effect HttpClient to Fetch; it builds HttpClient requests
      request = HttpClientRequest.bodyUint8Array(
        request,
        new Uint8Array(await webRequest.arrayBuffer()),
      );
    }
    // oxlint-disable-next-line effecttsgo/unstable-api-usage -- makeEffectHttpClientFetch is the published @soulfiremc/sdk/platform adapter from an Effect HttpClient to Fetch; it builds HttpClient requests
    request = HttpClientRequest.setHeaders(request, webRequest.headers.entries());
    const httpRequest = request;
    // oxlint-disable-next-line effecttsgo/new-promise -- Fetch resolves with the headers while the Effect keeps streaming the body.
    return new Promise<Response>((resolve, reject) => {
      const effectController = new AbortController();
      const abort = () => {
        effectController.abort(webRequest.signal.reason);
      };
      if (webRequest.signal.aborted) {
        abort();
      } else {
        webRequest.signal.addEventListener("abort", abort, { once: true });
      }

      let responseResolved = false;
      let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
      const transfer = Effect.gen(function* () {
        const response = yield* client.execute(httpRequest);
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            bodyController = controller;
          },
          cancel(reason) {
            effectController.abort(reason);
          },
        });
        responseResolved = true;
        resolve(
          new Response(body, {
            headers: EffectRecord.toEntries<string, string>(response.headers),
            status: response.status,
          }),
        );
        yield* Stream.runForEach(response.stream, (chunk) =>
          Effect.sync(() => bodyController?.enqueue(chunk)),
        );
        bodyController?.close();
      });

      // oxlint-disable-next-line eslint/no-restricted-properties -- Fetch boundary: the Promise resolves with the headers while this Effect keeps streaming the body
      void Effect.runPromise(transfer, {
        signal: effectController.signal,
      })
        .catch((cause: unknown) => {
          if (!responseResolved) {
            reject(cause instanceof Error ? cause : new Error(String(cause)));
            return;
          }
          try {
            bodyController?.error(cause);
          } catch {
            // The Fetch consumer already cancelled or closed the body.
          }
        })
        .finally(() => {
          webRequest.signal.removeEventListener("abort", abort);
        });
    });
  };
}
