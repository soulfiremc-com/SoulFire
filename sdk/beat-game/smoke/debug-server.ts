import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  Cause,
  Effect,
  Exit,
  FiberSet,
  Option,
  Record as EffectRecord,
  Schema,
  type Scope,
  Stream,
} from "effect";

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Unknown, {
    replacer: (_: string, value: unknown) => (typeof value === "bigint" ? value.toString() : value),
  }),
);

const DEFAULT_MAXIMUM_BODY_BYTES = 1024 * 1024;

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

  public constructor(maximumEntries: number) {
    if (!Number.isSafeInteger(maximumEntries) || maximumEntries < 1) {
      throw new RangeError("maximumEntries must be a positive safe integer");
    }
    this.#maximumEntries = maximumEntries;
  }

  public append(entry: unknown): void {
    this.#entries.push(entry);
    const excess = this.#entries.length - this.#maximumEntries;
    if (excess > 0) {
      this.#entries.splice(0, excess);
    }
  }

  public query(options: SmokeDebugTimelineQuery = {}): readonly unknown[] {
    const requestedLimit = options.limit ?? 250;
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
      throw new RangeError("limit must be a positive safe integer");
    }
    const kinds = options.kinds === undefined ? undefined : new Set(options.kinds);
    const filtered =
      kinds === undefined
        ? this.#entries
        : this.#entries.filter(
            (entry) =>
              isRecord(entry) && typeof entry["kind"] === "string" && kinds.has(entry["kind"]),
          );
    return filtered.slice(-Math.min(requestedLimit, this.#maximumEntries));
  }
}

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class SmokeDebugListenError extends Schema.TaggedError<
  SmokeDebugListenError,
  { readonly brand: unique symbol }
>()("SmokeDebugListenError", { message: Schema.String }) {}

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class SmokeDebugBodyReadError extends Schema.TaggedError<
  SmokeDebugBodyReadError,
  { readonly brand: unique symbol }
>()("SmokeDebugBodyReadError", {
  message: Schema.String,
  cause: Schema.Unknown,
}) {}

// oxlint-disable-next-line effecttsgo/extends-native-error -- Preserve the HTTP handler's error identity and constructor.
export class SmokeDebugRequestError extends Error {
  public readonly status: number;

  public constructor(message: string, status = 400) {
    super(message);
    this.name = "SmokeDebugRequestError";
    this.status = status;
  }
}

export function startSmokeDebugServer(
  options: SmokeDebugServerOptions,
): Effect.Effect<SmokeDebugServer, Error, Scope.Scope> {
  return Effect.gen(function* () {
    validateOptions(options);
    const token = options.token ?? randomBytes(32).toString("base64url");
    const maximumBodyBytes = options.maximumBodyBytes ?? DEFAULT_MAXIMUM_BODY_BYTES;
    const operationIndex = indexOperations(options.operations);
    // Requests run on fibers owned by the server scope, so closing the scope interrupts them.
    const runRequest = yield* FiberSet.makeRuntime();
    const server = createServer((request, response) => {
      runRequest(handleRequest(request, response, token, operationIndex, maximumBodyBytes));
    });
    const address = yield* Effect.acquireRelease(listen(server, options.port), () => close(server));
    const operations = [...options.operations]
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
    return {
      host: "127.0.0.1",
      port: address.port,
      token,
      url: `http://127.0.0.1:${address.port}`,
      operations,
    };
  });
}

function validateOptions(options: SmokeDebugServerOptions): void {
  if (!Number.isSafeInteger(options.port) || options.port < 0 || options.port > 65_535) {
    throw new RangeError("port must be an integer between 0 and 65535");
  }
  if (
    options.maximumBodyBytes !== undefined &&
    (!Number.isSafeInteger(options.maximumBodyBytes) || options.maximumBodyBytes < 1)
  ) {
    throw new RangeError("maximumBodyBytes must be a positive safe integer");
  }
  if (options.token !== undefined && options.token.length < 16) {
    throw new RangeError("token must contain at least 16 characters");
  }
}

function indexOperations(
  operations: readonly SmokeDebugOperation[],
): ReadonlyMap<string, SmokeDebugOperation> {
  const index = new Map<string, SmokeDebugOperation>();
  for (const operation of operations) {
    if (!operation.path.startsWith("/") || operation.path.includes("?")) {
      throw new RangeError(`Invalid debug operation path: ${operation.path}`);
    }
    const key = operationKey(operation.method, operation.path);
    if (index.has(key)) {
      throw new RangeError(`Duplicate debug operation: ${operation.method} ${operation.path}`);
    }
    index.set(key, operation);
  }
  return index;
}

function listen(server: Server, port: number): Effect.Effect<AddressInfo, Error> {
  return Effect.callback<AddressInfo, Error>((resume) => {
    const onError = (cause: Error) => {
      resume(Effect.fail(cause));
    };
    server.once("error", onError);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", onError);
      const address = server.address();
      if (address === null || typeof address === "string") {
        resume(
          Effect.fail(
            SmokeDebugListenError.make({ message: "Debug server did not expose a TCP address" }),
          ),
        );
        return;
      }
      resume(Effect.succeed(address));
    });
    return Effect.sync(() => {
      server.off("error", onError);
      server.close();
    });
  });
}

function close(server: Server): Effect.Effect<void> {
  return Effect.callback<undefined>((resume) => {
    server.close(() => {
      resume(Effect.undefined);
    });
    server.closeIdleConnections();
    server.closeAllConnections();
  });
}

function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  token: string,
  operations: ReadonlyMap<string, SmokeDebugOperation>,
  maximumBodyBytes: number,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (!authorized(request, token)) {
      response.setHeader("www-authenticate", "Bearer");
      return yield* writeJson(response, 401, {
        ok: false,
        error: { message: "A valid bearer token is required" },
      });
    }
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/") {
      return yield* writeJson(response, 200, {
        ok: true,
        result: {
          operations: [...operations.values()]
            .toSorted(
              (left, right) =>
                left.path.localeCompare(right.path) || left.method.localeCompare(right.method),
            )
            .map((operation) => ({
              method: operation.method,
              path: operation.path,
              description: operation.description,
              unsafe: operation.unsafe ?? false,
            })),
        },
      });
    }
    const pathOperations = [...operations.values()].filter(
      (operation) => operation.path === url.pathname,
    );
    if (pathOperations.length === 0) {
      return yield* writeJson(response, 404, {
        ok: false,
        error: { message: `Unknown debug operation: ${url.pathname}` },
      });
    }
    const method =
      request.method === "GET" || request.method === "POST" ? request.method : undefined;
    const operation =
      method === undefined ? undefined : operations.get(operationKey(method, url.pathname));
    if (operation === undefined) {
      response.setHeader("allow", pathOperations.map(({ method: allowed }) => allowed).join(", "));
      return yield* writeJson(response, 405, {
        ok: false,
        error: { message: `Method ${request.method ?? "UNKNOWN"} is not allowed` },
      });
    }
    const input =
      operation.method === "POST"
        ? yield* readJson(request, maximumBodyBytes)
        : EffectRecord.fromEntries(url.searchParams);
    const exit = yield* Effect.exit(operation.execute(input));
    if (Exit.isSuccess(exit)) {
      return yield* writeJson(response, 200, { ok: true, result: exit.value });
    }
    const failure = exit.cause.pipe(Cause.findErrorOption, Option.getOrUndefined);
    const status = failure instanceof SmokeDebugRequestError ? failure.status : 500;
    return yield* writeJson(response, status, {
      ok: false,
      error: {
        message: failure instanceof Error ? failure.message : Cause.pretty(exit.cause),
        ...(failure instanceof Error ? { name: failure.name } : {}),
      },
    });
  }).pipe(
    Effect.catch((error) => writeError(response, error)),
    Effect.catchDefect((defect) =>
      writeError(response, defect instanceof Error ? defect : new Error(String(defect))),
    ),
  );
}

function writeError(response: ServerResponse, error: Error): Effect.Effect<void> {
  const status = error instanceof SmokeDebugRequestError ? error.status : 500;
  return writeJson(response, status, {
    ok: false,
    error: { name: error.name, message: error.message },
  }).pipe(Effect.ignore);
}

function authorized(request: IncomingMessage, token: string): boolean {
  const authorization = request.headers.authorization;
  if (authorization === undefined || !authorization.startsWith("Bearer ")) {
    return false;
  }
  const supplied = Buffer.from(authorization.slice("Bearer ".length));
  const expected = Buffer.from(token);
  return supplied.byteLength === expected.byteLength && timingSafeEqual(supplied, expected);
}

function readJson(
  request: IncomingMessage,
  maximumBodyBytes: number,
): Effect.Effect<unknown, Error> {
  return Effect.gen(function* () {
    const chunks: Buffer[] = [];
    let bytes = 0;
    yield* Stream.fromAsyncIterable(request, (cause) =>
      SmokeDebugBodyReadError.make({
        message: cause instanceof Error ? cause.message : String(cause),
        cause,
      }),
    ).pipe(
      Stream.runForEach((data) => {
        const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
        bytes += buffer.byteLength;
        if (bytes > maximumBodyBytes) {
          return Effect.fail(
            new SmokeDebugRequestError(`Request body exceeds ${maximumBodyBytes} bytes`, 413),
          );
        }
        chunks.push(buffer);
        return Effect.void;
      }),
    );
    if (bytes === 0) {
      return {};
    }
    return yield* decodeJson(Buffer.concat(chunks).toString("utf8")).pipe(
      Effect.mapError(() => new SmokeDebugRequestError("Request body must be valid JSON", 400)),
    );
  });
}

function writeJson(
  response: ServerResponse,
  status: number,
  value: unknown,
): Effect.Effect<void, Schema.SchemaError> {
  return encodeJson(value).pipe(
    Effect.flatMap((encoded) =>
      response.writableEnded
        ? Effect.void
        : Effect.sync(() => {
            const body = `${encoded}\n`;
            response.writeHead(status, {
              "cache-control": "no-store",
              "content-length": Buffer.byteLength(body),
              "content-type": "application/json; charset=utf-8",
            });
            response.end(body);
          }),
    ),
  );
}

function operationKey(method: string, path: string): string {
  return `${method} ${path}`;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
