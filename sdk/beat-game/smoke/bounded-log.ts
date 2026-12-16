import { TaggedError as TaggedFailure } from "effect/Schema";
import { Schema, Effect, FileSystem, Path, type PlatformError, Semaphore } from "effect";

class BoundedLogOptionsError extends TaggedFailure<
  BoundedLogOptionsError,
  { readonly brand: unique symbol }
>()("BoundedLogOptionsError", { message: Schema.String }) {}

export interface BoundedLogOptions {
  readonly maximumBytes: number;
  readonly files: number;
}

const encoder = new TextEncoder();

export class BoundedLog {
  readonly #filename: string;
  readonly #maximumBytes: number;
  readonly #files: number;
  readonly #lock: Semaphore.Semaphore;
  #bytes: number | undefined;

  private constructor(filename: string, options: BoundedLogOptions, lock: Semaphore.Semaphore) {
    this.#lock = lock;
    this.flush = lock.withPermit(Effect.void);
    this.#filename = filename;
    this.#maximumBytes = options.maximumBytes;
    this.#files = options.files;
  }

  public static make(
    filename: string,
    options: BoundedLogOptions,
  ): Effect.Effect<BoundedLog, BoundedLogOptionsError> {
    if (!Number.isSafeInteger(options.maximumBytes) || options.maximumBytes < 1) {
      return Effect.fail(
        BoundedLogOptionsError.make({ message: "maximumBytes must be a positive safe integer" }),
      );
    }
    if (!Number.isSafeInteger(options.files) || options.files < 1) {
      return Effect.fail(
        BoundedLogOptionsError.make({ message: "files must be a positive safe integer" }),
      );
    }
    return Effect.map(Semaphore.make(1), (lock) => new BoundedLog(filename, options, lock));
  }

  /// Appends in call order. A failed append does not block later appends.
  public append(
    value: string,
  ): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
    return this.#lock.withPermit(this.#write(encoder.encode(value)));
  }

  /// Waits for every append that started before this call.
  public readonly flush: Effect.Effect<void>;

  #write(
    bytes: Uint8Array,
  ): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
    return Effect.gen({ self: this }, function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fs.makeDirectory(path.dirname(this.#filename), { recursive: true });
      this.#bytes ??= yield* fileSize(fs, this.#filename);
      for (let offset = 0; offset < bytes.byteLength; offset += this.#maximumBytes) {
        const chunk = bytes.subarray(
          offset,
          Math.min(offset + this.#maximumBytes, bytes.byteLength),
        );
        if (this.#bytes > 0 && this.#bytes + chunk.byteLength > this.#maximumBytes) {
          yield* this.#rotate(fs);
        }
        yield* fs.writeFile(this.#filename, chunk, { flag: "a" });
        this.#bytes += chunk.byteLength;
      }
    });
  }

  #rotate(fs: FileSystem.FileSystem): Effect.Effect<void, PlatformError.PlatformError> {
    return Effect.gen({ self: this }, function* () {
      if (this.#files === 1) {
        yield* fs.remove(this.#filename, { force: true });
        this.#bytes = 0;
        return;
      }
      for (let index = this.#files - 1; index >= 1; index -= 1) {
        const destination = `${this.#filename}.${index}`;
        const source = index === 1 ? this.#filename : `${this.#filename}.${index - 1}`;
        yield* fs.remove(destination, { force: true });
        yield* fs.rename(source, destination).pipe(ignoreNotFound);
      }
      this.#bytes = 0;
    });
  }
}

function fileSize(
  fs: FileSystem.FileSystem,
  filename: string,
): Effect.Effect<number, PlatformError.PlatformError> {
  return fs.stat(filename).pipe(
    Effect.map((info) => Number(info.size)),
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(0),
    ),
  );
}

function ignoreNotFound<E extends PlatformError.PlatformError, R>(
  effect: Effect.Effect<void, E, R>,
): Effect.Effect<void, E, R> {
  return Effect.catchIf(
    effect,
    (error) => error.reason._tag === "NotFound",
    () => Effect.void,
  );
}
