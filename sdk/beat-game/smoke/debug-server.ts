import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- NodeHttpServer.make takes a node:http server factory, and the close finalizer calls closeAllConnections on that server
import { createServer } from "node:http";
import {
  Number as EffectNumber,
  Cause,
  Effect,
  Exit,
  Option,
  Record as EffectRecord,
  Schema,
  Stream,
} from "effect";
import { Mac, SecureRandom } from "effect/crypto";
import { Base64Url } from "effect/encoding";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Unknown, {
    replacer: (_: string, value: unknown) => (typeof value === "bigint" ? value.toString() : value),
  }),
);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const DEFAULT_MAXIMUM_BODY_BYTES = 1024 * 1024;

const generateToken = SecureRandom.SecureRandom.use((random) => random.randomBytes(32)).pipe(
  Effect.map(Base64Url.encode),
);

export type SmokeDebugMethod = "GET" | "POST";

export interface SmokeDebugOperation {
  readonly method: SmokeDebugMethod;
  readonly path: `/${string}`;
  readonly description: string;
  readonly unsafe?: boolean;
  readonly execute: (input: unknown) => Effect.Effect<unknown, Error>;
}

export interface SmokeDebugServerOptions {
  readonly operations: readonly SmokeDebugOperation[];
  readonly port: number;
  readonly token?: string;
  readonly maximumBodyBytes?: number;
}

export interface SmokeDebugServer {
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly token: string;
  readonly url: string;
  readonly operations: readonly Readonly<{
    method: SmokeDebugMethod;
    path: `/${string}`;
    description: string;
    unsafe: boolean;
  }>[];
}

export interface SmokeDebugTimelineQuery {
  readonly kinds?: readonly string[];
  readonly limit?: number;
}

export class SmokeDebugTimeline {
  readonly #maximumEntries: number;
  readonly #entries: unknown[] = [];

  private constructor(maximumEntries: number) {
    this.#maximumEntries = maximumEntries;
  }

  public static make(
    maximumEntries: number,
  ): Effect.Effect<SmokeDebugTimeline, SmokeDebugServerError> {
    return !Number.isSafeInteger(maximumEntries) || maximumEntries < 1
      ? Effect.fail(
          SmokeDebugServerError.make({ message: "maximumEntries must be a positive safe integer" }),
        )
      : Effect.sync(() => new SmokeDebugTimeline(maximumEntries));
  }

  public get maximumEntries(): number {
    return this.#maximumEntries;
  }

  public append(entry: unknown): void {
    this.#entries.push(entry);
    const excess = this.#entries.length - this.#maximumEntries;
    if (excess > 0) {
      this.#entries.splice(0, excess);
    }
  }

  /// Returns the newest matching entries. The limit is clamped to 1..maximumEntries.
  public query(options: SmokeDebugTimelineQuery = {}): readonly unknown[] {
    const requestedLimit = Number.isSafeInteger(options.limit) ? (options.limit ?? 250) : 250;
    const kinds = options.kinds === undefined ? undefined : new Set(options.kinds);
    const filtered =
      kinds === undefined
        ? this.#entries
        : this.#entries.filter(
            (entry) =>
              isRecord(entry) && typeof entry["kind"] === "string" && kinds.has(entry["kind"]),
          );
    return filtered.slice(
      -EffectNumber.clamp(requestedLimit, { minimum: 1, maximum: this.#maximumEntries }),
    );
  }
}

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
export class SmokeDebugServerError extends Schema.TaggedError<
  SmokeDebugServerError,
  { readonly brand: unique symbol }
>()("SmokeDebugServerError", { message: Schema.String }) {}

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class SmokeDebugBodyReadError extends Schema.TaggedError<
  SmokeDebugBodyReadError,
  { readonly brand: unique symbol }
>()("SmokeDebugBodyReadError", {
  message: Schema.String,
  cause: Schema.Unknown,
}) {}

/// A request the debug API rejects. `status` becomes the HTTP response status.
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
export class SmokeDebugRequestError extends Schema.TaggedError<
  SmokeDebugRequestError,
  { readonly brand: unique symbol }
>()("SmokeDebugRequestError", {
  message: Schema.String,
  status: Schema.Int,
}) {}

export function smokeDebugRequestError(message: string, status = 400): SmokeDebugRequestError {
  return SmokeDebugRequestError.make({ message, status });
}

/// Serves the operations on 127.0.0.1 until the scope closes. Closing the scope
/// drops open connections and interrupts the requests that are still running.
export const startSmokeDebugServer = Effect.fn("startSmokeDebugServer")(function* (
  options: SmokeDebugServerOptions,
) {
  yield* validateOptions(options);
  const token = options.token ?? (yield* generateToken);
  const maximumBodyBytes = options.maximumBodyBytes ?? DEFAULT_MAXIMUM_BODY_BYTES;
  const operationIndex = yield* indexOperations(options.operations);
  const nodeServer = createServer();
  const server = yield* NodeHttpServer.make(() => nodeServer, {
    host: "127.0.0.1",
    port: options.port,
    disablePreemptiveShutdown: true,
  });
  yield* server.serve(
    Effect.interruptible(
      handleRequest(textEncoder.encode(token), operationIndex, maximumBodyBytes),
    ),
  );
  // Registered after the server, so it runs first on close and the server
  // does not wait for keep-alive or in-flight connections.
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      nodeServer.closeAllConnections();
    }),
  );
  if (server.address._tag === "UnixPathAddress") {
    return yield* SmokeDebugServerError.make({
      message: "Debug server did not expose a TCP address",
    });
  }
  const { port } = server.address;
  const operations = sortedOperations(options.operations);
  const started: SmokeDebugServer = {
    host: "127.0.0.1",
    port,
    token,
    url: `http://127.0.0.1:${port}`,
    operations,
  };
  return started;
});

function validateOptions(
  options: SmokeDebugServerOptions,
): Effect.Effect<void, SmokeDebugServerError> {
  if (!Number.isSafeInteger(options.port) || options.port < 0 || options.port > 65_535) {
    return SmokeDebugServerError.make({ message: "port must be an integer between 0 and 65535" });
  }
  if (
    options.maximumBodyBytes !== undefined &&
    (!Number.isSafeInteger(options.maximumBodyBytes) || options.maximumBodyBytes < 1)
  ) {
    return SmokeDebugServerError.make({
      message: "maximumBodyBytes must be a positive safe integer",
    });
  }
  if (options.token !== undefined && options.token.length < 16) {
    return SmokeDebugServerError.make({ message: "token must contain at least 16 characters" });
  }
  return Effect.void;
}

function indexOperations(
  operations: readonly SmokeDebugOperation[],
): Effect.Effect<ReadonlyMap<string, SmokeDebugOperation>, SmokeDebugServerError> {
  const index = new Map<string, SmokeDebugOperation>();
  for (const operation of operations) {
    if (!operation.path.startsWith("/") || operation.path.includes("?")) {
      return SmokeDebugServerError.make({
        message: `Invalid debug operation path: ${operation.path}`,
      });
    }
    const key = operationKey(operation.method, operation.path);
    if (index.has(key)) {
      return SmokeDebugServerError.make({
        message: `Duplicate debug operation: ${operation.method} ${operation.path}`,
      });
    }
    index.set(key, operation);
  }
  return Effect.succeed(index);
}

function sortedOperations(
  operations: Iterable<SmokeDebugOperation>,
): SmokeDebugServer["operations"] {
  return [...operations]
    .toSorted(
      (left, right) =>
        left.path.localeCompare(right.path) || left.method.localeCompare(right.method),
    )
    .map((operation) => ({
      method: operation.method,
      path: operation.path,
      description: operation.description,
      unsafe: operation.unsafe ?? false,
    }));
}

function handleRequest(
  token: Uint8Array,
  operations: ReadonlyMap<string, SmokeDebugOperation>,
  maximumBodyBytes: number,
): Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  never,
  HttpServerRequest.HttpServerRequest
> {
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!authorized(request.headers["authorization"], token)) {
      return yield* jsonResponse(
        401,
        { ok: false, error: { message: "A valid bearer token is required" } },
        { "www-authenticate": "Bearer" },
      );
    }
    const url = new URL(request.url, "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/") {
      return yield* jsonResponse(200, {
        ok: true,
        result: { operations: sortedOperations(operations.values()) },
      });
    }
    const pathOperations = [...operations.values()].filter(
      (operation) => operation.path === url.pathname,
    );
    if (pathOperations.length === 0) {
      return yield* jsonResponse(404, {
        ok: false,
        error: { message: `Unknown debug operation: ${url.pathname}` },
      });
    }
    const method =
      request.method === "GET" || request.method === "POST" ? request.method : undefined;
    const operation =
      method === undefined ? undefined : operations.get(operationKey(method, url.pathname));
    if (operation === undefined) {
      return yield* jsonResponse(
        405,
        { ok: false, error: { message: `Method ${request.method} is not allowed` } },
        { allow: pathOperations.map(({ method: allowed }) => allowed).join(", ") },
      );
    }
    const input =
      operation.method === "POST"
        ? yield* readJson(request, maximumBodyBytes)
        : EffectRecord.fromEntries(url.searchParams);
    const exit = yield* Effect.exit(operation.execute(input));
    if (Exit.isSuccess(exit)) {
      return yield* jsonResponse(200, { ok: true, result: exit.value });
    }
    const failure = exit.cause.pipe(Cause.findErrorOption, Option.getOrUndefined);
    return yield* jsonResponse(isRequestError(failure) ? failure.status : 500, {
      ok: false,
      error: {
        message: failure instanceof Error ? failure.message : Cause.pretty(exit.cause),
        ...(failure instanceof Error ? { name: failure.name } : {}),
      },
    });
  }).pipe(
    Effect.matchEffect({ onFailure: errorResponse, onSuccess: Effect.succeed }),
    Effect.catchDefect((defect) =>
      errorResponse(defect instanceof Error ? defect : new Error(String(defect))),
    ),
  );
}

function errorResponse(error: Error): Effect.Effect<HttpServerResponse.HttpServerResponse> {
  const status = isRequestError(error) ? error.status : 500;
  return jsonResponse(status, {
    ok: false,
    error: { name: error.name, message: error.message },
  }).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty({ status })));
}

function authorized(authorization: string | undefined, token: Uint8Array): boolean {
  if (authorization === undefined || !authorization.startsWith("Bearer ")) {
    return false;
  }
  return Mac.timingSafeEqual(textEncoder.encode(authorization.slice("Bearer ".length)), token);
}

const readJson = Effect.fn("readJson")(function* (
  request: HttpServerRequest.HttpServerRequest,
  maximumBodyBytes: number,
) {
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  yield* request.stream.pipe(
    Stream.mapError((cause) => SmokeDebugBodyReadError.make({ message: cause.message, cause })),
    Stream.runForEach((chunk) => {
      bytes += chunk.byteLength;
      if (bytes > maximumBodyBytes) {
        return Effect.fail(
          smokeDebugRequestError(`Request body exceeds ${maximumBodyBytes} bytes`, 413),
        );
      }
      chunks.push(chunk);
      return Effect.void;
    }),
  );
  if (bytes === 0) {
    return {};
  }
  const body = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return yield* decodeJson(textDecoder.decode(body)).pipe(
    Effect.mapError(() => smokeDebugRequestError("Request body must be valid JSON")),
  );
});

function jsonResponse(
  status: number,
  value: unknown,
  headers: Readonly<Record<string, string>> = {},
): Effect.Effect<HttpServerResponse.HttpServerResponse, Schema.SchemaError> {
  return encodeJson(value).pipe(
    Effect.map((encoded) =>
      HttpServerResponse.text(`${encoded}\n`, {
        status,
        contentType: "application/json; charset=utf-8",
        headers: { ...headers, "cache-control": "no-store" },
      }),
    ),
  );
}

const isRequestError = Schema.is(SmokeDebugRequestError);

function operationKey(method: string, path: string): string {
  return `${method} ${path}`;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
