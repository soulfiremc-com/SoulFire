import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import { Effect } from "effect";
import { describe, expect } from "bun:test";
import { provideFetchHttpClient } from "../src/fetch-http-client.js";
import { effectTest } from "./effect-test.js";

describe("provideFetchHttpClient", () => {
  effectTest("sends HttpClient requests through the Fetch implementation", () =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const fetch: typeof globalThis.fetch = (input, init) => {
        const request = new Request(input, init);
        requests.push(`${request.method} ${request.url}`);
        return Promise.resolve(new Response("ok", { status: 200 }));
      };
      const body = yield* HttpClient.get("https://soulfire.example.com/health").pipe(
        Effect.flatMap((response) => Effect.orDie(response.text)),
        provideFetchHttpClient,
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
      expect(body).toBe("ok");
      expect(requests).toStrictEqual(["GET https://soulfire.example.com/health"]);
    }),
  );
});
