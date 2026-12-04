import { createReadStream } from "node:fs";
import { link, mkdir, open, readFile, realpath, symlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { crc32, createGunzip, inflateRaw } from "node:zlib";

const inflateRawAsync = promisify(inflateRaw);

const BLOCK_SIZE = 512;
const DEFAULT_FILE_MODE = 0o644;
const S_IFMT = 0o17_0000;
const S_IFLNK = 0o12_0000;

interface Link {
  readonly entryPath: string;
  readonly target: string;
}

/// Collects links until every regular file exists, so no file write can follow
/// a link that came from the archive.
class PendingLinks {
  readonly #hardLinks: Link[] = [];
  readonly #symbolicLinks: Link[] = [];
  readonly #destination: string;

  public constructor(destination: string) {
    this.#destination = destination;
  }

  public addHardLink(name: string, target: string): void {
    this.#hardLinks.push({
      entryPath: resolveEntryPath(this.#destination, name),
      target: resolveEntryPath(this.#destination, target),
    });
  }

  public addSymbolicLink(name: string, target: string): void {
    const entryPath = resolveEntryPath(this.#destination, name);
    if (path.isAbsolute(target) || /^[A-Za-z]:/u.test(target)) {
      throw new Error(`Archive link ${name} has an absolute target: ${target}`);
    }
    requireInside(this.#destination, path.resolve(path.dirname(entryPath), target), name);
    this.#symbolicLinks.push({ entryPath, target });
  }

  public async create(): Promise<void> {
    for (const { entryPath, target } of this.#hardLinks) {
      await mkdir(path.dirname(entryPath), { recursive: true });
      await link(target, entryPath);
    }

    const realDestination = await realpath(this.#destination);
    for (const { entryPath, target } of this.#symbolicLinks) {
      await mkdir(path.dirname(entryPath), { recursive: true });
      // An earlier link can redirect this link's parent directory.
      requireInside(realDestination, await realpath(path.dirname(entryPath)), entryPath);
      await symlink(target, entryPath);
    }
  }
}

/// Extracts a ZIP archive into `destination`.
///
/// Supports stored and deflated entries, and checks each entry's size and
/// CRC-32. Rejects encrypted and ZIP64 archives and entries that escape
/// `destination`.
export async function extractZip(archivePath: string, destination: string): Promise<void> {
  const root = path.resolve(destination);
  const archive = await readFile(archivePath);
  const end = findEndOfCentralDirectory(archive);
  const entryCount = archive.readUInt16LE(end + 10);
  const directoryOffset = archive.readUInt32LE(end + 16);
  if (entryCount === 0xff_ff || directoryOffset === 0xff_ff_ff_ff) {
    throw new Error("ZIP64 archives are not supported");
  }

  const links = new PendingLinks(root);
  let offset = directoryOffset;
  for (let index = 0; index < entryCount; index++) {
    if (archive.readUInt32LE(offset) !== 0x02_01_4b_50) {
      throw new Error("ZIP central directory is corrupt");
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
    offset += 46 + nameLength + extraLength + commentLength;

    if ((flags & 0x1) !== 0) {
      throw new Error(`ZIP entry is encrypted: ${name}`);
    }
    if (name.endsWith("/")) {
      await mkdir(resolveEntryPath(root, name), { recursive: true });
      continue;
    }

    if (archive.readUInt32LE(localOffset) !== 0x04_03_4b_50) {
      throw new Error(`ZIP local header is corrupt: ${name}`);
    }
    const dataStart =
      localOffset +
      30 +
      archive.readUInt16LE(localOffset + 26) +
      archive.readUInt16LE(localOffset + 28);
    const compressed = archive.subarray(dataStart, dataStart + compressedSize);
    if (compressed.length !== compressedSize) {
      throw new Error(`ZIP entry is truncated: ${name}`);
    }

    let content: Buffer;
    if (method === 0) {
      content = compressed;
    } else if (method === 8) {
      content = await inflateRawAsync(compressed);
    } else {
      throw new Error(`ZIP entry ${name} uses unsupported compression method ${method}`);
    }
    if (content.length !== size || crc32(content) !== checksum) {
      throw new Error(`ZIP entry failed verification: ${name}`);
    }

    // Unix tools store the file mode in the upper half of the attributes.
    const mode = madeBy === 3 ? externalAttributes >>> 16 : 0;
    if ((mode & S_IFMT) === S_IFLNK) {
      links.addSymbolicLink(name, content.toString("utf8"));
      continue;
    }
    const entryPath = resolveEntryPath(root, name);
    await mkdir(path.dirname(entryPath), { recursive: true });
    // Like tar, apply the archive's mode on creation so the umask still applies.
    const file = await open(entryPath, "w", mode & 0o777 || DEFAULT_FILE_MODE);
    try {
      await file.writeFile(content);
    } finally {
      await file.close();
    }
  }

  await links.create();
}

/// Extracts a gzip-compressed tar archive into `destination`.
///
/// Supports ustar, PAX, and GNU long-name entries, including directories,
/// symbolic links, and hard links. Rejects entries that escape `destination`.
export async function extractTarGz(archivePath: string, destination: string): Promise<void> {
  const root = path.resolve(destination);
  const reader = new ByteReader(createReadStream(archivePath).pipe(createGunzip()));
  const links = new PendingLinks(root);
  let overrides: { path?: string; linkPath?: string; size?: number } = {};

  try {
    for (;;) {
      const header = await reader.read(BLOCK_SIZE);
      if (header === undefined || header.every((byte) => byte === 0)) {
        break;
      }
      verifyTarChecksum(header);

      const type = String.fromCodePoint(header[156] ?? 0);
      const size = overrides.size ?? parseTarNumber(header.subarray(124, 136));
      const padding = (BLOCK_SIZE - (size % BLOCK_SIZE)) % BLOCK_SIZE;
      const prefix = readTarString(header.subarray(345, 500));
      const headerName = readTarString(header.subarray(0, 100));
      const name = overrides.path ?? (prefix ? `${prefix}/${headerName}` : headerName);
      const linkName = overrides.linkPath ?? readTarString(header.subarray(157, 257));
      const mode = parseTarNumber(header.subarray(100, 108));

      switch (type) {
        case "x": {
          overrides = parsePaxHeaders(await reader.readExactly(size));
          await reader.skip(padding);
          continue;
        }
        case "L": {
          overrides = { ...overrides, path: readTarString(await reader.readExactly(size)) };
          await reader.skip(padding);
          continue;
        }
        case "K": {
          overrides = { ...overrides, linkPath: readTarString(await reader.readExactly(size)) };
          await reader.skip(padding);
          continue;
        }
        case "0":
        case "\0":
        case "7": {
          const entryPath = resolveEntryPath(root, name);
          await mkdir(path.dirname(entryPath), { recursive: true });
          const file = await open(entryPath, "w", mode & 0o777 || DEFAULT_FILE_MODE);
          try {
            await reader.consume(size, async (chunk) => {
              await file.write(chunk);
            });
          } finally {
            await file.close();
          }
          break;
        }
        case "5": {
          await mkdir(resolveEntryPath(root, name), { recursive: true });
          await reader.skip(size);
          break;
        }
        case "2": {
          links.addSymbolicLink(name, linkName);
          await reader.skip(size);
          break;
        }
        case "1": {
          links.addHardLink(name, linkName);
          await reader.skip(size);
          break;
        }
        default: {
          // Global PAX headers, devices, and FIFOs have nothing to extract.
          await reader.skip(size);
          break;
        }
      }
      await reader.skip(padding);
      overrides = {};
    }
  } finally {
    await reader.close();
  }

  await links.create();
}

function findEndOfCentralDirectory(archive: Buffer): number {
  // The record is 22 bytes, followed by a comment of at most 65535 bytes.
  const lowestOffset = Math.max(0, archive.length - 22 - 0xff_ff);
  for (let offset = archive.length - 22; offset >= lowestOffset; offset--) {
    if (archive.readUInt32LE(offset) === 0x06_05_4b_50) {
      return offset;
    }
  }
  throw new Error("ZIP archive has no end of central directory record");
}

function resolveEntryPath(root: string, name: string): string {
  const normalized = name.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized)) {
    throw new Error(`Archive entry has an absolute path: ${name}`);
  }
  const entryPath = path.resolve(root, normalized);
  requireInside(root, entryPath, name);
  return entryPath;
}

function requireInside(root: string, target: string, name: string): void {
  const relative = path.relative(root, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Archive entry escapes the extraction directory: ${name}`);
  }
}

function readTarString(field: Buffer): string {
  const end = field.indexOf(0);
  return field.toString("utf8", 0, end === -1 ? field.length : end);
}

function parseTarNumber(field: Buffer): number {
  // GNU tar stores large values as big-endian base-256 with the high bit set.
  if (((field[0] ?? 0) & 0x80) !== 0) {
    let value = (field[0] ?? 0) & 0x7f;
    for (const byte of field.subarray(1)) {
      value = value * 256 + byte;
    }
    return value;
  }
  const text = readTarString(field).trim();
  if (text === "") {
    return 0;
  }
  if (!/^[0-7]+$/u.test(text)) {
    throw new Error(`Tar header has an invalid number: ${text}`);
  }
  return Number.parseInt(text, 8);
}

function verifyTarChecksum(header: Buffer): void {
  const expected = parseTarNumber(header.subarray(148, 156));
  let actual = 0;
  for (const [index, byte] of header.entries()) {
    // The checksum field counts as spaces.
    actual += index >= 148 && index < 156 ? 0x20 : byte;
  }
  if (actual !== expected) {
    throw new Error("Tar header checksum verification failed");
  }
}

function parsePaxHeaders(data: Buffer): { path?: string; linkPath?: string; size?: number } {
  const result: { path?: string; linkPath?: string; size?: number } = {};
  let offset = 0;
  while (offset < data.length) {
    const space = data.indexOf(0x20, offset);
    const length = Number(data.toString("utf8", offset, space));
    if (space === -1 || !Number.isSafeInteger(length) || length <= 0) {
      throw new Error("Tar PAX header is corrupt");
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
        throw new Error("Tar PAX header has an invalid size");
      }
      result.size = size;
    }
    offset += length;
  }
  return result;
}

/// Reads exact byte counts from a stream of chunks.
class ByteReader {
  readonly #iterator: AsyncIterator<unknown>;
  #pending: Buffer = Buffer.alloc(0);

  public constructor(stream: AsyncIterable<unknown>) {
    this.#iterator = stream[Symbol.asyncIterator]();
  }

  /// Returns `undefined` when the stream ends before the first byte.
  public async read(length: number): Promise<Buffer | undefined> {
    while (this.#pending.length < length) {
      if (!(await this.#fill())) {
        if (this.#pending.length === 0) {
          return undefined;
        }
        throw new Error("Archive ended unexpectedly");
      }
    }
    const result = this.#pending.subarray(0, length);
    this.#pending = this.#pending.subarray(length);
    return result;
  }

  public async readExactly(length: number): Promise<Buffer> {
    const chunks: Buffer[] = [];
    await this.consume(length, (chunk) => {
      chunks.push(chunk);
      return Promise.resolve();
    });
    return Buffer.concat(chunks);
  }

  public async consume(length: number, handle: (chunk: Buffer) => Promise<void>): Promise<void> {
    let remaining = length;
    while (remaining > 0) {
      if (this.#pending.length === 0 && !(await this.#fill())) {
        throw new Error("Archive ended unexpectedly");
      }
      const chunk = this.#pending.subarray(0, Math.min(remaining, this.#pending.length));
      this.#pending = this.#pending.subarray(chunk.length);
      remaining -= chunk.length;
      await handle(chunk);
    }
  }

  public skip(length: number): Promise<void> {
    return this.consume(length, () => Promise.resolve());
  }

  public async close(): Promise<void> {
    await this.#iterator.return?.();
  }

  async #fill(): Promise<boolean> {
    const next = await this.#iterator.next();
    if (next.done === true) {
      return false;
    }
    const value: unknown = next.value;
    if (!Buffer.isBuffer(value)) {
      throw new TypeError("Archive stream returned a non-binary chunk");
    }
    this.#pending = this.#pending.length === 0 ? value : Buffer.concat([this.#pending, value]);
    return true;
  }
}
