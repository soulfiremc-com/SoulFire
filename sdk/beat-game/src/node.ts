// oxlint-disable-next-line effecttsgo/node-builtin-import -- published SDK must not depend on unstable Effect platform modules; the JSON checkpoint store reads and writes files with node:fs/promises
import { mkdir, open, readFile, rename, rm, stat, type FileHandle } from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- published SDK must not depend on unstable Effect platform modules; checkpoint paths use node:path
import { join } from "node:path";

import { Clock, Effect, Schema } from "effect";

import type { BeatGameCheckpointError } from "./errors.js";
import type { BeatGameCheckpoint } from "./model.js";
import {
  makeCheckpointError,
  validateCheckpoint,
  validateCheckpointRevision,
  type BeatGameCheckpointStore,
} from "./stores.js";
import { randomUuid } from "./uuid.js";

export interface JsonFileCheckpointStoreOptions {
  readonly lockTimeoutMs?: number;
  readonly staleLockMs?: number;
}

/// A file operation failed. The public store methods turn it into a
/// BeatGameCheckpointError and keep the original error as its cause.
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class CheckpointFileError extends Schema.TaggedError<
  CheckpointFileError,
  { readonly brand: unique symbol }
>()("CheckpointFileError", { cause: Schema.Unknown }) {}

const CheckpointJson = Schema.fromJsonString(Schema.Unknown, { space: 2 });
const decodeCheckpointJson = Schema.decodeUnknownEffect(CheckpointJson);
const encodeCheckpointJson = Schema.encodeEffect(CheckpointJson);

const LOCK_RETRY_DELAY = "50 millis";

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError creates a class.
export class CheckpointOptionsError extends Schema.TaggedError<
  CheckpointOptionsError,
  { readonly brand: unique symbol }
>()("CheckpointOptionsError", {
  option: Schema.Literals(["lockTimeoutMs", "staleLockMs"]),
}) {
  public override get message() {
    return `${this.option} must be a positive safe integer`;
  }
}

export class JsonFileBeatGameCheckpointStore implements BeatGameCheckpointStore {
  private readonly directory: string;
  readonly #lockTimeoutMs: number;
  readonly #staleLockMs: number;

  private constructor(directory: string, lockTimeoutMs: number, staleLockMs: number) {
    this.directory = directory;
    this.#lockTimeoutMs = lockTimeoutMs;
    this.#staleLockMs = staleLockMs;
  }

  public static make(directory: string, options: JsonFileCheckpointStoreOptions = {}) {
    return Effect.gen(function* () {
      const lockTimeoutMs = options.lockTimeoutMs ?? 5000;
      const staleLockMs = options.staleLockMs ?? 30_000;
      for (const [name, value] of [
        ["lockTimeoutMs", lockTimeoutMs],
        ["staleLockMs", staleLockMs],
      ] as const) {
        if (!Number.isSafeInteger(value) || value <= 0) {
          return yield* CheckpointOptionsError.make({ option: name });
        }
      }
      return new JsonFileBeatGameCheckpointStore(directory, lockTimeoutMs, staleLockMs);
    });
  }

  public readonly load = (
    runId: string,
  ): Effect.Effect<BeatGameCheckpoint | undefined, BeatGameCheckpointError> =>
    this.#read(runId).pipe(
      Effect.catchTag("CheckpointFileError", (error) =>
        Effect.fail(
          makeCheckpointError(
            undefined,
            runId,
            `Could not load checkpoint ${runId}`,
            undefined,
            undefined,
            error.cause,
          ),
        ),
      ),
    );

  public readonly save = (
    checkpoint: BeatGameCheckpoint,
    expectedRevision: number | undefined,
  ): Effect.Effect<BeatGameCheckpoint, BeatGameCheckpointError> =>
    this.#withLock(
      checkpoint.runId,
      Effect.gen({ self: this }, function* () {
        yield* Effect.fromResult(validateCheckpoint(checkpoint)).pipe(
          Effect.mapError((cause) => CheckpointFileError.make({ cause })),
        );
        const current = yield* this.#read(checkpoint.runId);
        yield* validateCheckpointRevision(checkpoint, current, expectedRevision);
        const source = yield* encodeCheckpointJson(checkpoint).pipe(
          Effect.mapError((cause) => CheckpointFileError.make({ cause })),
        );
        yield* fileOperation(() => mkdir(this.directory, { recursive: true }));
        const path = yield* this.#path(checkpoint.runId);
        const temporary = `${path}.${process.pid}.${randomUuid()}.tmp`;
        yield* Effect.acquireUseRelease(
          fileOperation(() => open(temporary, "wx", 0o600)),
          (handle) =>
            fileOperation(() => handle.writeFile(`${source}\n`, "utf8")).pipe(
              Effect.andThen(fileOperation(() => handle.sync())),
            ),
          closeFile,
        ).pipe(
          Effect.andThen(fileOperation(() => rename(temporary, path))),
          Effect.andThen(syncDirectory(this.directory)),
          Effect.ensuring(removeFile(temporary)),
        );
        return structuredClone(checkpoint);
      }),
    ).pipe(
      Effect.catchTag("CheckpointFileError", (error) =>
        Effect.fail(
          makeCheckpointError(
            checkpoint,
            checkpoint.runId,
            `Could not save checkpoint ${checkpoint.runId}`,
            expectedRevision,
            undefined,
            error.cause,
          ),
        ),
      ),
    );

  public readonly remove = (
    runId: string,
    expectedRevision?: number,
  ): Effect.Effect<void, BeatGameCheckpointError> =>
    this.#withLock(
      runId,
      Effect.gen({ self: this }, function* () {
        const current = yield* this.#read(runId);
        if (expectedRevision !== undefined && current?.revision !== expectedRevision) {
          return yield* makeCheckpointError(
            current,
            runId,
            "Checkpoint revision changed before removal",
            expectedRevision,
            current?.revision,
          );
        }
        const path = yield* this.#path(runId);
        return yield* fileOperation(() => rm(path, { force: true }));
      }),
    ).pipe(
      Effect.catchTag("CheckpointFileError", (error) =>
        Effect.fail(
          makeCheckpointError(
            undefined,
            runId,
            `Could not remove checkpoint ${runId}`,
            expectedRevision,
            undefined,
            error.cause,
          ),
        ),
      ),
    );

  #read(runId: string): Effect.Effect<BeatGameCheckpoint | undefined, CheckpointFileError> {
    return Effect.gen({ self: this }, function* () {
      const path = yield* this.#path(runId);
      const source = yield* fileOperation(() => readFile(path, "utf8")).pipe(
        Effect.catchIf(
          (error) => errorCode(error) === "ENOENT",
          () => Effect.undefined,
        ),
      );
      if (source === undefined) {
        return undefined;
      }
      const value = yield* decodeCheckpointJson(source).pipe(
        Effect.mapError((cause) => CheckpointFileError.make({ cause })),
      );
      return yield* Effect.fromResult(validateCheckpoint(value, runId)).pipe(
        Effect.mapError((cause) => CheckpointFileError.make({ cause })),
      );
    });
  }

  /// Runs the operation while this process holds the run's lock file. The lock
  /// file is removed when the operation ends, fails, or is interrupted.
  #withLock<A, E>(
    runId: string,
    operation: Effect.Effect<A, E>,
  ): Effect.Effect<A, E | CheckpointFileError> {
    return Effect.gen({ self: this }, function* () {
      yield* fileOperation(() => mkdir(this.directory, { recursive: true }));
      const lockPath = `${yield* this.#path(runId)}.lock`;
      const deadline = (yield* Clock.currentTimeMillis) + this.#lockTimeoutMs;
      return yield* Effect.acquireUseRelease(
        this.#acquireLock(lockPath, deadline),
        (handle) =>
          fileOperation(() => handle.writeFile(`${process.pid}\n`, "utf8")).pipe(
            Effect.andThen(operation),
          ),
        (handle) => closeFile(handle).pipe(Effect.andThen(removeFile(lockPath))),
      );
    });
  }

  #acquireLock(lockPath: string, deadline: number): Effect.Effect<FileHandle, CheckpointFileError> {
    return fileOperation(() => open(lockPath, "wx", 0o600)).pipe(
      Effect.catchIf(
        (error) => errorCode(error) === "EEXIST",
        (error) =>
          Effect.gen({ self: this }, function* () {
            if (yield* isStale(lockPath, this.#staleLockMs)) {
              yield* fileOperation(() => rm(lockPath, { force: true }));
              return yield* this.#acquireLock(lockPath, deadline);
            }
            if ((yield* Clock.currentTimeMillis) >= deadline) {
              return yield* CheckpointFileError.make({
                cause: new Error(`Timed out waiting for checkpoint lock ${lockPath}`, {
                  cause: error.cause,
                }),
              });
            }
            yield* Effect.sleep(LOCK_RETRY_DELAY);
            return yield* this.#acquireLock(lockPath, deadline);
          }),
      ),
    );
  }

  #path(runId: string): Effect.Effect<string, CheckpointFileError> {
    if (runId.length === 0) {
      return Effect.fail(
        CheckpointFileError.make({ cause: new TypeError("runId must not be empty") }),
      );
    }
    const encodedRunId = Buffer.from(runId, "utf8").toString("base64url");
    return Effect.succeed(join(this.directory, `checkpoint-${encodedRunId}.json`));
  }
}

function fileOperation<A>(evaluate: () => Promise<A>): Effect.Effect<A, CheckpointFileError> {
  return Effect.tryPromise({
    try: evaluate,
    catch: (cause) => CheckpointFileError.make({ cause }),
  });
}

/// Cleanup after a write. A failure here does not hide the result of the write.
function closeFile(handle: FileHandle): Effect.Effect<void> {
  return fileOperation(() => handle.close()).pipe(
    Effect.catch((error) => Effect.logDebug("Checkpoint file close failed", error)),
  );
}

function removeFile(path: string): Effect.Effect<void> {
  return fileOperation(() => rm(path, { force: true })).pipe(
    Effect.catch((error) => Effect.logDebug("Checkpoint file removal failed", error)),
  );
}

function errorCode(error: CheckpointFileError): string | undefined {
  const { cause } = error;
  return cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;
}

const isStale = Effect.fn("isStale")(function* (path: string, staleLockMs: number) {
  const info = yield* fileOperation(() => stat(path)).pipe(
    Effect.catchIf(
      (error) => errorCode(error) === "ENOENT",
      () => Effect.undefined,
    ),
  );
  if (info === undefined) {
    return false;
  }
  return (yield* Clock.currentTimeMillis) - info.mtimeMs >= staleLockMs;
});

const IGNORED_DIRECTORY_SYNC_ERRORS = new Set(["EINVAL", "EISDIR", "ENOTSUP", "EPERM"]);

function syncDirectory(directory: string): Effect.Effect<void, CheckpointFileError> {
  return Effect.acquireUseRelease(
    fileOperation(() => open(directory, "r")),
    (handle) => fileOperation(() => handle.sync()),
    closeFile,
  ).pipe(
    Effect.catchIf(
      (error) => IGNORED_DIRECTORY_SYNC_ERRORS.has(errorCode(error) ?? ""),
      () => Effect.void,
    ),
  );
}
