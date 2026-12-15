// oxlint-disable-next-line effecttsgo/node-builtin-import -- published SDK must not depend on unstable Effect platform modules; archive extraction streams entries with node:fs
import { createReadStream } from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- published SDK must not depend on unstable Effect platform modules; archive extraction writes files with node:fs/promises
import { link, mkdir, open, readFile, realpath, symlink, type FileHandle } from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- published SDK must not depend on unstable Effect platform modules; archive entry paths are checked with node:path
import path from "node:path";
import { promisify } from "node:util";
import { crc32, createGunzip, inflateRaw } from "node:zlib";
import { Effect, Result } from "effect";

const inflateRawAsync = promisify(inflateRaw);

const BLOCK_SIZE = 512;
const DEFAULT_FILE_MODE = 0o644;
const S_IFMT = 0o17_0000;
const S_IFLNK = 0o12_0000;

/// Runs synchronous and Promise work as Effects. Every failure goes through
/// `onError` with the original validation or Node.js error as its argument.
export interface IoOperations<E> {
  readonly attempt: <A>(evaluate: () => A) => Effect.Effect<A, E>;
  /// Like `attempt`, for work that reports validation failures as a Result.
  readonly check: <A>(evaluate: () => Result.Result<A, Error>) => Effect.Effect<A, E>;
  /// Interrupting the Effect aborts `signal`.
  readonly promise: <A>(evaluate: (signal: AbortSignal) => Promise<A>) => Effect.Effect<A, E>;
  readonly fail: (cause: Error) => Effect.Effect<never, E>;
  readonly onError: (cause: unknown) => E;
}

export function ioOperations<E>(onError: (cause: unknown) => E): IoOperations<E> {
  return {
    attempt: (evaluate) => Effect.try({ try: evaluate, catch: onError }),
    check: (evaluate) =>
      Effect.try({ try: evaluate, catch: onError }).pipe(
        Effect.flatMap((result) =>
          Result.match(result, {
            onSuccess: Effect.succeed,
            onFailure: (cause) => Effect.fail(onError(cause)),
          }),
        ),
      ),
    promise: (evaluate) => Effect.tryPromise({ try: evaluate, catch: onError }),
    fail: (cause) => Effect.fail(onError(cause)),
    onError,
  };
}

interface Link {
  readonly entryPath: string;
  readonly target: string;
}

/// Collects links until every regular file exists, so no file write can follow
/// a link that came from the archive.
class PendingLinks<E> {
  readonly #hardLinks: Link[] = [];
  readonly #symbolicLinks: Link[] = [];
  readonly #destination: string;
  readonly #io: IoOperations<E>;

  public constructor(destination: string, io: IoOperations<E>) {
    this.#destination = destination;
    this.#io = io;
  }

  public addHardLink(name: string, target: string): Effect.Effect<void, E> {
    const destination = this.#destination;
    const hardLinks = this.#hardLinks;
    return this.#io.check(() =>
      Result.gen(function* () {
        hardLinks.push({
          entryPath: yield* resolveEntryPath(destination, name),
          target: yield* resolveEntryPath(destination, target),
        });
      }),
    );
  }

  public addSymbolicLink(name: string, target: string): Effect.Effect<void, E> {
    const destination = this.#destination;
    const symbolicLinks = this.#symbolicLinks;
    return this.#io.check(() =>
      Result.gen(function* () {
        const entryPath = yield* resolveEntryPath(destination, name);
        if (path.isAbsolute(target) || /^[A-Za-z]:/u.test(target)) {
          return yield* Result.fail(
            new Error(`Archive link ${name} has an absolute target: ${target}`),
          );
        }
        yield* requireInside(destination, path.resolve(path.dirname(entryPath), target), name);
        symbolicLinks.push({ entryPath, target });
        return undefined;
      }),
    );
  }

  public create(): Effect.Effect<void, E> {
    const io = this.#io;
    const destination = this.#destination;
    const hardLinks = this.#hardLinks;
    const symbolicLinks = this.#symbolicLinks;
    return Effect.gen(function* () {
      for (const { entryPath, target } of hardLinks) {
        yield* makeParentDirectory(io, entryPath);
        yield* io.promise(() => link(target, entryPath));
      }

      const realDestination = yield* io.promise(() => realpath(destination));
      for (const { entryPath, target } of symbolicLinks) {
        yield* makeParentDirectory(io, entryPath);
        // An earlier link can redirect this link's parent directory.
        yield* requireRealParentInside(io, realDestination, entryPath);
        yield* io.promise(() => symlink(target, entryPath));
      }
    });
  }
}

function makeParentDirectory<E>(io: IoOperations<E>, entryPath: string): Effect.Effect<void, E> {
  return Effect.asVoid(io.promise(() => mkdir(path.dirname(entryPath), { recursive: true })));
}

function makeEntryDirectory<E>(
  io: IoOperations<E>,
  root: string,
  name: string,
): Effect.Effect<void, E> {
  return io
    .check(() => resolveEntryPath(root, name))
    .pipe(
      Effect.flatMap((directory) => io.promise(() => mkdir(directory, { recursive: true }))),
      Effect.asVoid,
    );
}

function requireRealParentInside<E>(
  io: IoOperations<E>,
  realDestination: string,
  entryPath: string,
): Effect.Effect<void, E> {
  return io
    .promise(() => realpath(path.dirname(entryPath)))
    .pipe(
      Effect.flatMap((realParent) =>
        io.check(() => requireInside(realDestination, realParent, entryPath)),
      ),
    );
}

/// Creates the file for entry `name`, writes it with `write`, and closes it
/// even when the write fails or is interrupted. A failed close fails the
/// extraction, as it did in a `finally` block.
function writeEntryFile<E>(
  io: IoOperations<E>,
  root: string,
  name: string,
  mode: number,
  write: (file: FileHandle) => Effect.Effect<unknown, E>,
): Effect.Effect<void, E> {
  return Effect.gen(function* () {
    const entryPath = yield* io.check(() => resolveEntryPath(root, name));
    yield* makeParentDirectory(io, entryPath);
    yield* Effect.acquireUseRelease(
      // Like tar, apply the archive's mode on creation so the umask still applies.
      io.promise(() => open(entryPath, "w", mode & 0o777 || DEFAULT_FILE_MODE)),
      write,
      (file) => io.promise(() => file.close()),
    );
  });
}

/// Extracts a ZIP archive into `destination`.
///
/// Supports stored and deflated entries, and checks each entry's size and
/// CRC-32. Rejects encrypted and ZIP64 archives and entries that escape
/// `destination`. Each failure goes through `onError` with the original error.
export function extractZip<E>(
  archivePath: string,
  destination: string,
  onError: (cause: unknown) => E,
): Effect.Effect<void, E> {
  const io = ioOperations(onError);
  return Effect.gen(function* () {
    const root = path.resolve(destination);
    const archive = yield* io.promise(() => readFile(archivePath));
    const { entryCount, directoryOffset } = yield* io.check(() => readCentralDirectory(archive));

    const links = new PendingLinks(root, io);
    let offset = directoryOffset;
    for (let index = 0; index < entryCount; index++) {
      const entry = yield* readZipEntryAt(io, archive, offset);
      offset = entry.nextOffset;
      if (entry.name.endsWith("/")) {
        yield* makeEntryDirectory(io, root, entry.name);
      } else {
        yield* extractZipFile(io, archive, entry, root, links);
      }
    }

    yield* links.create();
  });
}

function readZipEntryAt<E>(
  io: IoOperations<E>,
  archive: Buffer,
  offset: number,
): Effect.Effect<ZipEntry, E> {
  return io.check(() => readZipEntry(archive, offset));
}

function extractZipFile<E>(
  io: IoOperations<E>,
  archive: Buffer,
  entry: ZipEntry,
  root: string,
  links: PendingLinks<E>,
): Effect.Effect<void, E> {
  return Effect.gen(function* () {
    const { name } = entry;
    const compressed = yield* io.check(() => readZipEntryData(archive, entry));
    const content = yield* inflateZipEntry(io, entry, compressed);
    if (content.length !== entry.size || crc32(content) !== entry.checksum) {
      return yield* io.fail(new Error(`ZIP entry failed verification: ${name}`));
    }

    // Unix tools store the file mode in the upper half of the attributes.
    const mode = entry.madeBy === 3 ? entry.externalAttributes >>> 16 : 0;
    yield* (mode & S_IFMT) === S_IFLNK
      ? links.addSymbolicLink(name, content.toString("utf8"))
      : writeEntryFile(io, root, name, mode, (file) => io.promise(() => file.writeFile(content)));
    return undefined;
  });
}

function inflateZipEntry<E>(
  io: IoOperations<E>,
  entry: ZipEntry,
  compressed: Buffer,
): Effect.Effect<Buffer, E> {
  if (entry.method === 0) {
    return Effect.succeed(compressed);
  }
  if (entry.method === 8) {
    return io.promise(() => inflateRawAsync(compressed));
  }
  return io.fail(
    new Error(`ZIP entry ${entry.name} uses unsupported compression method ${entry.method}`),
  );
}

/// Extracts a gzip-compressed tar archive into `destination`.
///
/// Supports ustar, PAX, and GNU long-name entries, including directories,
/// symbolic links, and hard links. Rejects entries that escape `destination`.
/// Each failure goes through `onError` with the original error.
export function extractTarGz<E>(
  archivePath: string,
  destination: string,
  onError: (cause: unknown) => E,
): Effect.Effect<void, E> {
  const io = ioOperations(onError);
  const root = path.resolve(destination);
  const links = new PendingLinks(root, io);
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const source = createReadStream(archivePath);
      const gunzip = createGunzip();
      // `pipe` does not forward read errors. Destroy the gunzip stream with
      // them, so the reader fails instead of waiting for data that never comes.
      source.once("error", (error) => {
        gunzip.destroy(error);
      });
      return { source, reader: new ByteReader(source.pipe(gunzip), io) };
    }),
    ({ reader }) => extractTarEntries(reader, root, links, io),
    ({ source, reader }) =>
      reader.close().pipe(
        Effect.ensuring(
          Effect.sync(() => {
            source.destroy();
          }),
        ),
      ),
  ).pipe(Effect.andThen(links.create()));
}

interface TarOverrides {
  path?: string;
  linkPath?: string;
  size?: number;
}

function extractTarEntries<E>(
  reader: ByteReader<E>,
  root: string,
  links: PendingLinks<E>,
  io: IoOperations<E>,
): Effect.Effect<void, E> {
  return Effect.gen(function* () {
    let overrides: TarOverrides = {};
    for (;;) {
      const header = yield* reader.read(BLOCK_SIZE);
      if (header === undefined || header.every((byte) => byte === 0)) {
        break;
      }
      const entry = yield* readTarHeaderWith(io, header, overrides);
      overrides = yield* extractTarEntry(reader, entry, overrides, root, links, io);
    }
  });
}

function readTarHeaderWith<E>(
  io: IoOperations<E>,
  header: Buffer,
  overrides: TarOverrides,
): Effect.Effect<TarHeader, E> {
  return io.check(() => readTarHeader(header, overrides));
}

/// Extracts one entry and returns the overrides for the next header.
function extractTarEntry<E>(
  reader: ByteReader<E>,
  entry: TarHeader,
  overrides: TarOverrides,
  root: string,
  links: PendingLinks<E>,
  io: IoOperations<E>,
): Effect.Effect<TarOverrides, E> {
  return Effect.gen(function* () {
    const { name, size, padding } = entry;
    switch (entry.type) {
      case "x": {
        const data = yield* reader.readExactly(size);
        const next = yield* io.check(() => parsePaxHeaders(data));
        yield* reader.skip(padding);
        return next;
      }
      case "L": {
        const data = yield* reader.readExactly(size);
        yield* reader.skip(padding);
        return { ...overrides, path: readTarString(data) };
      }
      case "K": {
        const data = yield* reader.readExactly(size);
        yield* reader.skip(padding);
        return { ...overrides, linkPath: readTarString(data) };
      }
      case "0":
      case "\0":
      case "7": {
        yield* writeEntryFile(io, root, name, entry.mode, (file) =>
          reader.consume(size, (chunk) => io.promise(() => file.write(chunk))),
        );
        break;
      }
      case "5": {
        yield* makeEntryDirectory(io, root, name);
        yield* reader.skip(size);
        break;
      }
      case "2": {
        yield* links.addSymbolicLink(name, entry.linkName);
        yield* reader.skip(size);
        break;
      }
      case "1": {
        yield* links.addHardLink(name, entry.linkName);
        yield* reader.skip(size);
        break;
      }
      default: {
        // Global PAX headers, devices, and FIFOs have nothing to extract.
        yield* reader.skip(size);
        break;
      }
    }
    yield* reader.skip(padding);
    return {};
  });
}

interface ZipEntry {
  readonly name: string;
  readonly madeBy: number;
  readonly method: number;
  readonly checksum: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly externalAttributes: number;
  readonly localOffset: number;
  readonly nextOffset: number;
}

// Parsers report invalid archives as Result failures. Callers run them through
// `io.check`, which also catches the RangeError a Buffer read past the end throws.

function readCentralDirectory(
  archive: Buffer,
): Result.Result<{ entryCount: number; directoryOffset: number }, Error> {
  return Result.flatMap(findEndOfCentralDirectory(archive), (end) => {
    const entryCount = archive.readUInt16LE(end + 10);
    const directoryOffset = archive.readUInt32LE(end + 16);
    return entryCount === 0xff_ff || directoryOffset === 0xff_ff_ff_ff
      ? Result.fail(new Error("ZIP64 archives are not supported"))
      : Result.succeed({ entryCount, directoryOffset });
  });
}

function readZipEntry(archive: Buffer, offset: number): Result.Result<ZipEntry, Error> {
  if (archive.readUInt32LE(offset) !== 0x02_01_4b_50) {
    return Result.fail(new Error("ZIP central directory is corrupt"));
  }
  const madeBy = archive.readUInt16LE(offset + 4) >> 8;
  const flags = archive.readUInt16LE(offset + 8);
  const method = archive.readUInt16LE(offset + 10);
  const checksum = archive.readUInt32LE(offset + 16);
  const compressedSize = archive.readUInt32LE(offset + 20);
  const size = archive.readUInt32LE(offset + 24);
  const nameLength = archive.readUInt16LE(offset + 28);
  const extraLength = archive.readUInt16LE(offset + 30);
  const commentLength = archive.readUInt16LE(offset + 32);
  const externalAttributes = archive.readUInt32LE(offset + 38);
  const localOffset = archive.readUInt32LE(offset + 42);
  const name = archive.toString("utf8", offset + 46, offset + 46 + nameLength);
  if ((flags & 0x1) !== 0) {
    return Result.fail(new Error(`ZIP entry is encrypted: ${name}`));
  }
  return Result.succeed({
    name,
    madeBy,
    method,
    checksum,
    compressedSize,
    size,
    externalAttributes,
    localOffset,
    nextOffset: offset + 46 + nameLength + extraLength + commentLength,
  });
}

function readZipEntryData(archive: Buffer, entry: ZipEntry): Result.Result<Buffer, Error> {
  const { localOffset, compressedSize, name } = entry;
  if (archive.readUInt32LE(localOffset) !== 0x04_03_4b_50) {
    return Result.fail(new Error(`ZIP local header is corrupt: ${name}`));
  }
  const dataStart =
    localOffset +
    30 +
    archive.readUInt16LE(localOffset + 26) +
    archive.readUInt16LE(localOffset + 28);
  const compressed = archive.subarray(dataStart, dataStart + compressedSize);
  return compressed.length === compressedSize
    ? Result.succeed(compressed)
    : Result.fail(new Error(`ZIP entry is truncated: ${name}`));
}

interface TarHeader {
  readonly type: string;
  readonly name: string;
  readonly linkName: string;
  readonly mode: number;
  readonly size: number;
  readonly padding: number;
}

function readTarHeader(
  header: Buffer,
  overrides: { path?: string; linkPath?: string; size?: number },
): Result.Result<TarHeader, Error> {
  return Result.gen(function* () {
    yield* verifyTarChecksum(header);
    const size = overrides.size ?? (yield* parseTarNumber(header.subarray(124, 136)));
    const prefix = readTarString(header.subarray(345, 500));
    const headerName = readTarString(header.subarray(0, 100));
    return {
      type: String.fromCodePoint(header[156] ?? 0),
      name: overrides.path ?? (prefix ? `${prefix}/${headerName}` : headerName),
      linkName: overrides.linkPath ?? readTarString(header.subarray(157, 257)),
      mode: yield* parseTarNumber(header.subarray(100, 108)),
      size,
      padding: (BLOCK_SIZE - (size % BLOCK_SIZE)) % BLOCK_SIZE,
    };
  });
}

function findEndOfCentralDirectory(archive: Buffer): Result.Result<number, Error> {
  // The record is 22 bytes, followed by a comment of at most 65535 bytes.
  const lowestOffset = Math.max(0, archive.length - 22 - 0xff_ff);
  for (let offset = archive.length - 22; offset >= lowestOffset; offset--) {
    if (archive.readUInt32LE(offset) === 0x06_05_4b_50) {
      return Result.succeed(offset);
    }
  }
  return Result.fail(new Error("ZIP archive has no end of central directory record"));
}

function resolveEntryPath(root: string, name: string): Result.Result<string, Error> {
  const normalized = name.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized)) {
    return Result.fail(new Error(`Archive entry has an absolute path: ${name}`));
  }
  const entryPath = path.resolve(root, normalized);
  return Result.map(requireInside(root, entryPath, name), () => entryPath);
}

function requireInside(root: string, target: string, name: string): Result.Result<void, Error> {
  const relative = path.relative(root, target);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)
    ? Result.fail(new Error(`Archive entry escapes the extraction directory: ${name}`))
    : Result.void;
}

function readTarString(field: Buffer): string {
  const end = field.indexOf(0);
  return field.toString("utf8", 0, end === -1 ? field.length : end);
}

function parseTarNumber(field: Buffer): Result.Result<number, Error> {
  // GNU tar stores large values as big-endian base-256 with the high bit set.
  if (((field[0] ?? 0) & 0x80) !== 0) {
    let value = (field[0] ?? 0) & 0x7f;
    for (const byte of field.subarray(1)) {
      value = value * 256 + byte;
    }
    return Result.succeed(value);
  }
  const text = readTarString(field).trim();
  if (text === "") {
    return Result.succeed(0);
  }
  return /^[0-7]+$/u.test(text)
    ? Result.succeed(Number.parseInt(text, 8))
    : Result.fail(new Error(`Tar header has an invalid number: ${text}`));
}

function verifyTarChecksum(header: Buffer): Result.Result<void, Error> {
  return Result.flatMap(parseTarNumber(header.subarray(148, 156)), (expected) => {
    let actual = 0;
    for (const [index, byte] of header.entries()) {
      // The checksum field counts as spaces.
      actual += index >= 148 && index < 156 ? 0x20 : byte;
    }
    return actual === expected
      ? Result.void
      : Result.fail(new Error("Tar header checksum verification failed"));
  });
}

function parsePaxHeaders(
  data: Buffer,
): Result.Result<{ path?: string; linkPath?: string; size?: number }, Error> {
  const result: { path?: string; linkPath?: string; size?: number } = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    const length = Number(data.toString("utf8", offset, space));
    if (space === -1 || !Number.isSafeInteger(length) || length <= 0) {
      return Result.fail(new Error("Tar PAX header is corrupt"));
    }
    // Each record is "<length> <key>=<value>\n", where length covers the record.
    const record = data.toString("utf8", space + 1, offset + length - 1);
    const separator = record.indexOf("=");
    const key = record.slice(0, separator);
    const value = record.slice(separator + 1);
    if (key === "path") {
      result.path = value;
    } else if (key === "linkpath") {
      result.linkPath = value;
    } else if (key === "size") {
      const size = Number(value);
      if (!Number.isSafeInteger(size) || size < 0) {
        return Result.fail(new Error("Tar PAX header has an invalid size"));
      }
      result.size = size;
    }
    offset += length;
  }
  return Result.succeed(result);
}

/// Reads exact byte counts from a stream of chunks.
class ByteReader<E> {
  readonly #iterator: AsyncIterator<unknown>;
  readonly #io: IoOperations<E>;
  #pending: Buffer = Buffer.alloc(0);

  public constructor(stream: AsyncIterable<unknown>, io: IoOperations<E>) {
    this.#iterator = stream[Symbol.asyncIterator]();
    this.#io = io;
  }

  /// Succeeds with `undefined` when the stream ends before the first byte.
  public read(length: number): Effect.Effect<Buffer | undefined, E> {
    return Effect.gen({ self: this }, function* () {
      while (this.#pending.length < length) {
        if (!(yield* this.#fill())) {
          if (this.#pending.length === 0) {
            return undefined;
          }
          return yield* this.#io.fail(new Error("Archive ended unexpectedly"));
        }
      }
      const result = this.#pending.subarray(0, length);
      this.#pending = this.#pending.subarray(length);
      return result;
    });
  }

  public readExactly(length: number): Effect.Effect<Buffer, E> {
    const chunks: Buffer[] = [];
    return this.consume(length, (chunk) =>
      Effect.sync(() => {
        chunks.push(chunk);
      }),
    ).pipe(Effect.map(() => Buffer.concat(chunks)));
  }

  public consume(
    length: number,
    handle: (chunk: Buffer) => Effect.Effect<unknown, E>,
  ): Effect.Effect<void, E> {
    return Effect.gen({ self: this }, function* () {
      let remaining = length;
      while (remaining > 0) {
        const chunk = yield* this.#take(remaining);
        remaining -= chunk.length;
        yield* handle(chunk);
      }
    });
  }

  /// Takes at most `length` pending bytes, reading more when none are pending.
  #take(length: number): Effect.Effect<Buffer, E> {
    return Effect.gen({ self: this }, function* () {
      if (this.#pending.length === 0 && !(yield* this.#fill())) {
        return yield* this.#io.fail(new Error("Archive ended unexpectedly"));
      }
      const chunk = this.#pending.subarray(0, Math.min(length, this.#pending.length));
      this.#pending = this.#pending.subarray(chunk.length);
      return chunk;
    });
  }

  public skip(length: number): Effect.Effect<void, E> {
    return this.consume(length, () => Effect.void);
  }

  /// Ends the iterator, which destroys the gunzip stream.
  public close(): Effect.Effect<void, E> {
    return Effect.asVoid(
      this.#io.promise(() => this.#iterator.return?.() ?? Promise.resolve(undefined)),
    );
  }

  #fill(): Effect.Effect<boolean, E> {
    return this.#io
      .promise(() => this.#iterator.next())
      .pipe(
        Effect.flatMap((next) => {
          if (next.done === true) {
            return Effect.succeed(false);
          }
          const value: unknown = next.value;
          if (!Buffer.isBuffer(value)) {
            return this.#io.fail(new TypeError("Archive stream returned a non-binary chunk"));
          }
          this.#pending =
            this.#pending.length === 0 ? value : Buffer.concat([this.#pending, value]);
          return Effect.succeed(true);
        }),
      );
  }
}
