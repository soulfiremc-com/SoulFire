import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import AdmZip from "adm-zip";
import * as tar from "tar";
import { afterEach, beforeEach, describe, expect } from "bun:test";
import { Effect } from "effect";
import { extractTarGz, extractZip } from "../src/archive.js";
import {
  operationError,
  SoulFireInstallError,
  type SoulFireOperationError,
} from "../src/errors.js";
import { effectTest } from "./effect-test.js";

let workspace: string;
let output: string;

beforeEach(async () => {
  workspace = await mkdtemp(path.join(os.tmpdir(), "soulfire-archive-"));
  output = path.join(workspace, "output");
  await mkdir(output);
});

afterEach(async () => {
  await rm(workspace, { force: true, recursive: true });
});

const io = <A>(evaluate: () => Promise<A>) => Effect.promise(evaluate);

function createTarGz(cwd: string, entries: string[], preservePaths = false) {
  const file = path.join(workspace, "archive.tar.gz");
  return io(() => tar.c({ cwd, file, gzip: true, preservePaths }, entries)).pipe(Effect.as(file));
}

function writeZip(zip: AdmZip) {
  const file = path.join(workspace, "archive.zip");
  return io(() => writeFile(file, zip.toBuffer())).pipe(Effect.as(file));
}

const onError = (cause: unknown) => operationError("install.java", cause);

/// Fails the test unless `extraction` fails with an install error whose cause
/// is the original Error, and returns that Error's message.
function failureMessage(extraction: Effect.Effect<void, SoulFireOperationError>) {
  return Effect.flip(extraction).pipe(
    Effect.map((error) => {
      expect(error).toBeInstanceOf(SoulFireInstallError);
      expect(error.cause).toBeInstanceOf(Error);
      expect(error.message).toBe(error.cause instanceof Error ? error.cause.message : "");
      return error.message;
    }),
  );
}

const unixTest = process.platform === "win32" ? effectTest.skip : effectTest;

describe("extractTarGz", () => {
  unixTest("restores files, modes, long paths, and links", () =>
    Effect.gen(function* () {
      const source = path.join(workspace, "source");
      const longDirectory = path.join(source, "jre", "a".repeat(60), "b".repeat(60));
      yield* io(() => mkdir(path.join(source, "jre", "bin"), { recursive: true }));
      yield* io(() => mkdir(path.join(source, "jre", "Contents", "MacOS"), { recursive: true }));
      yield* io(() => mkdir(longDirectory, { recursive: true }));
      yield* io(() =>
        writeFile(path.join(source, "jre", "bin", "java"), "#!/bin/sh\n", { mode: 0o755 }),
      );
      yield* io(() => writeFile(path.join(longDirectory, "deep.txt"), "deep"));
      yield* io(() => writeFile(path.join(source, "jre", "modules"), Buffer.alloc(300_000, 7)));
      yield* io(() =>
        link(path.join(source, "jre", "modules"), path.join(source, "jre", "modules-link")),
      );
      yield* io(() =>
        symlink("../../bin/java", path.join(source, "jre", "Contents", "MacOS", "java")),
      );

      const archive = yield* createTarGz(source, ["jre"]);
      yield* extractTarGz(archive, output, onError);

      const java = path.join(output, "jre", "bin", "java");
      const javaScript = yield* io(() => readFile(java, "utf8"));
      expect(javaScript).toBe("#!/bin/sh\n");
      const { mode } = yield* io(() => stat(java));
      expect(mode & 0o111).not.toBe(0);
      const deep = yield* io(() =>
        readFile(path.join(output, "jre", "a".repeat(60), "b".repeat(60), "deep.txt"), "utf8"),
      );
      expect(deep).toBe("deep");
      const modules = yield* io(() => readFile(path.join(output, "jre", "modules-link")));
      expect(modules).toStrictEqual(Buffer.alloc(300_000, 7));
      const macLink = path.join(output, "jre", "Contents", "MacOS", "java");
      const macTarget = yield* io(() => readlink(macLink));
      expect(macTarget).toBe("../../bin/java");
      const macScript = yield* io(() => readFile(macLink, "utf8"));
      expect(macScript).toBe("#!/bin/sh\n");
    }),
  );

  effectTest("rejects entries outside the destination", () =>
    Effect.gen(function* () {
      const source = path.join(workspace, "source", "nested");
      yield* io(() => mkdir(source, { recursive: true }));
      yield* io(() => writeFile(path.join(workspace, "source", "evil.txt"), "evil"));

      const archive = yield* createTarGz(source, ["../evil.txt"], true);

      const traversalMessage = yield* failureMessage(extractTarGz(archive, output, onError));
      expect(traversalMessage).toContain("escapes the extraction directory");
    }),
  );

  unixTest("rejects symbolic links that point outside the destination", () =>
    Effect.gen(function* () {
      const source = path.join(workspace, "source");
      yield* io(() => mkdir(source));
      yield* io(() => symlink("../../outside", path.join(source, "escape")));

      const archive = yield* createTarGz(source, ["escape"]);

      const linkMessage = yield* failureMessage(extractTarGz(archive, output, onError));
      expect(linkMessage).toContain("escapes the extraction directory");
    }),
  );

  effectTest("rejects a truncated archive", () =>
    Effect.gen(function* () {
      const source = path.join(workspace, "source");
      yield* io(() => mkdir(source));
      yield* io(() => writeFile(path.join(source, "file.bin"), Buffer.alloc(4096, 1)));
      const archive = yield* createTarGz(source, ["file.bin"]);
      const truncated = path.join(workspace, "truncated.tar.gz");
      const contents = yield* io(() => readFile(archive));
      yield* io(() => writeFile(truncated, gzipSync(gunzipSync(contents).subarray(0, 2048))));

      const truncatedMessage = yield* failureMessage(extractTarGz(truncated, output, onError));
      expect(truncatedMessage).toContain("ended unexpectedly");
    }),
  );

  effectTest("fails with the original error when the archive is missing", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        extractTarGz(path.join(workspace, "missing.tar.gz"), output, onError),
      );
      expect(error.cause).toBeInstanceOf(Error);
      expect(error.cause).toHaveProperty("code", "ENOENT");
    }),
  );
});

describe("extractZip", () => {
  effectTest("restores stored and deflated files in nested directories", () =>
    Effect.gen(function* () {
      const zip = new AdmZip();
      zip.addFile("jre/", Buffer.alloc(0));
      zip.addFile("jre/bin/java.exe", Buffer.from("binary"));
      zip.addFile("jre/lib/modules", Buffer.alloc(300_000, 3));
      // Already compressed data is often stored without compression.
      zip.addFile("jre/lib/stored.bin", Buffer.from("stored"));
      const stored = zip.getEntry("jre/lib/stored.bin");
      if (stored !== null) {
        stored.header.method = 0;
      }

      const zipArchive = yield* writeZip(zip);
      yield* extractZip(zipArchive, output, onError);

      const javaExe = yield* io(() =>
        readFile(path.join(output, "jre", "bin", "java.exe"), "utf8"),
      );
      expect(javaExe).toBe("binary");
      const zipModules = yield* io(() => readFile(path.join(output, "jre", "lib", "modules")));
      expect(zipModules).toStrictEqual(Buffer.alloc(300_000, 3));
      const storedText = yield* io(() =>
        readFile(path.join(output, "jre", "lib", "stored.bin"), "utf8"),
      );
      expect(storedText).toBe("stored");
    }),
  );

  effectTest("rejects entries outside the destination", () =>
    Effect.gen(function* () {
      const zip = new AdmZip();
      zip.addFile("xx/evil.txt", Buffer.from("evil"));
      // adm-zip normalizes "../" when adding, so write the name into the bytes.
      const archive = Buffer.from(
        zip.toBuffer().toString("latin1").replaceAll("xx/evil.txt", "../evil.txt"),
        "latin1",
      );
      const file = path.join(workspace, "archive.zip");
      yield* io(() => writeFile(file, archive));

      const zipTraversalMessage = yield* failureMessage(extractZip(file, output, onError));
      expect(zipTraversalMessage).toContain("escapes the extraction directory");
    }),
  );

  effectTest("rejects entries whose content fails verification", () =>
    Effect.gen(function* () {
      const zip = new AdmZip();
      zip.addFile("data.txt", Buffer.from("original"));
      const stored = zip.getEntry("data.txt");
      if (stored !== null) {
        stored.header.method = 0;
      }
      const archive = Buffer.from(
        zip.toBuffer().toString("latin1").replace("original", "tampered"),
        "latin1",
      );
      const file = path.join(workspace, "archive.zip");
      yield* io(() => writeFile(file, archive));

      const zipLinkMessage = yield* failureMessage(extractZip(file, output, onError));
      expect(zipLinkMessage).toContain("failed verification");
    }),
  );
});
