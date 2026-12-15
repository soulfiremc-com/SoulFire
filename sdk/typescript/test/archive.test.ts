import * as NodeServices from "@effect/platform-node/NodeServices";
import AdmZip from "adm-zip";
import * as tar from "tar";
import { describe, expect } from "bun:test";
import { Cause, Context, Effect, FileSystem, Layer, Path } from "effect";
import { extractTarGz, extractZip } from "../src/archive.js";
import {
  operationError,
  SoulFireInstallError,
  type SoulFireOperationError,
} from "../src/errors.js";
import { effectTest } from "./effect-test.js";

/** A temporary directory for one test, removed when the test ends. */
class Workspace extends Context.Service<
  Workspace,
  { readonly root: string; readonly output: string }
>()("@soulfiremc/sdk/test/archive.test/Workspace") {}

const workspaceLayer = Layer.effect(Workspace)(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "soulfire-archive-" });
    const output = path.join(root, "output");
    yield* fs.makeDirectory(output);
    return { root, output };
  }),
).pipe(Layer.provideMerge(NodeServices.layer));

const options = { layer: workspaceLayer };

const createTarGz = (cwd: string, entries: string[], preservePaths = false) =>
  Effect.gen(function* () {
    const { root } = yield* Workspace;
    const file = (yield* Path.Path).join(root, "archive.tar.gz");
    yield* Effect.promise(() => tar.c({ cwd, file, gzip: true, preservePaths }, entries));
    return file;
  });

/** Writes `bytes` to `archive.zip` in the workspace and returns its path. */
const writeZip = (bytes: Uint8Array) =>
  Effect.gen(function* () {
    const { root } = yield* Workspace;
    const file = (yield* Path.Path).join(root, "archive.zip");
    yield* (yield* FileSystem.FileSystem).writeFile(file, bytes);
    return file;
  });

/** Pipes `bytes` through a Web compression stream, such as gzip or its decompression. */
const transform = (bytes: Uint8Array, stream: CompressionStream | DecompressionStream) =>
  Effect.tryPromise({
    try: () => new Response(new Blob([new Uint8Array(bytes)]).stream().pipeThrough(stream)).bytes(),
    catch: (cause) => new Cause.UnknownError(cause, "Failed to read bytes in test"),
  });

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
  unixTest(
    "restores files, modes, long paths, and links",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root: workspace, output } = yield* Workspace;
        const source = path.join(workspace, "source");
        const longDirectory = path.join(source, "jre", "a".repeat(60), "b".repeat(60));
        yield* fs.makeDirectory(path.join(source, "jre", "bin"), { recursive: true });
        yield* fs.makeDirectory(path.join(source, "jre", "Contents", "MacOS"), { recursive: true });
        yield* fs.makeDirectory(longDirectory, { recursive: true });
        yield* fs.writeFileString(path.join(source, "jre", "bin", "java"), "#!/bin/sh\n", {
          mode: 0o755,
        });
        yield* fs.writeFileString(path.join(longDirectory, "deep.txt"), "deep");
        yield* fs.writeFile(path.join(source, "jre", "modules"), new Uint8Array(300_000).fill(7));
        yield* fs.link(
          path.join(source, "jre", "modules"),
          path.join(source, "jre", "modules-link"),
        );
        yield* fs.symlink("../../bin/java", path.join(source, "jre", "Contents", "MacOS", "java"));

        const archive = yield* createTarGz(source, ["jre"]);
        yield* extractTarGz(archive, output, onError);

        const java = path.join(output, "jre", "bin", "java");
        const javaScript = yield* fs.readFileString(java);
        expect(javaScript).toBe("#!/bin/sh\n");
        const { mode } = yield* fs.stat(java);
        expect(mode & 0o111).not.toBe(0);
        const deep = yield* fs.readFileString(
          path.join(output, "jre", "a".repeat(60), "b".repeat(60), "deep.txt"),
        );
        expect(deep).toBe("deep");
        const modules = yield* fs.readFile(path.join(output, "jre", "modules-link"));
        expect(modules).toStrictEqual(new Uint8Array(300_000).fill(7));
        const macLink = path.join(output, "jre", "Contents", "MacOS", "java");
        const macTarget = yield* fs.readLink(macLink);
        expect(macTarget).toBe("../../bin/java");
        const macScript = yield* fs.readFileString(macLink);
        expect(macScript).toBe("#!/bin/sh\n");
      }),
    options,
  );

  effectTest(
    "rejects entries outside the destination",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root: workspace, output } = yield* Workspace;
        const source = path.join(workspace, "source", "nested");
        yield* fs.makeDirectory(source, { recursive: true });
        yield* fs.writeFileString(path.join(workspace, "source", "evil.txt"), "evil");

        const archive = yield* createTarGz(source, ["../evil.txt"], true);

        const traversalMessage = yield* failureMessage(extractTarGz(archive, output, onError));
        expect(traversalMessage).toContain("escapes the extraction directory");
      }),
    options,
  );

  unixTest(
    "rejects symbolic links that point outside the destination",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root: workspace, output } = yield* Workspace;
        const source = path.join(workspace, "source");
        yield* fs.makeDirectory(source);
        yield* fs.symlink("../../outside", path.join(source, "escape"));

        const archive = yield* createTarGz(source, ["escape"]);

        const linkMessage = yield* failureMessage(extractTarGz(archive, output, onError));
        expect(linkMessage).toContain("escapes the extraction directory");
      }),
    options,
  );

  effectTest(
    "rejects a truncated archive",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root: workspace, output } = yield* Workspace;
        const source = path.join(workspace, "source");
        yield* fs.makeDirectory(source);
        yield* fs.writeFile(path.join(source, "file.bin"), new Uint8Array(4096).fill(1));
        const archive = yield* createTarGz(source, ["file.bin"]);
        const truncated = path.join(workspace, "truncated.tar.gz");
        const contents = yield* fs.readFile(archive);
        const tarball = yield* transform(contents, new DecompressionStream("gzip"));
        const cut = yield* transform(tarball.subarray(0, 2048), new CompressionStream("gzip"));
        yield* fs.writeFile(truncated, cut);

        const truncatedMessage = yield* failureMessage(extractTarGz(truncated, output, onError));
        expect(truncatedMessage).toContain("ended unexpectedly");
      }),
    options,
  );

  effectTest(
    "fails with the original error when the archive is missing",
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root: workspace, output } = yield* Workspace;
        const error = yield* Effect.flip(
          extractTarGz(path.join(workspace, "missing.tar.gz"), output, onError),
        );
        expect(error.cause).toBeInstanceOf(Error);
        expect(error.cause).toHaveProperty("code", "ENOENT");
      }),
    options,
  );
});

describe("extractZip", () => {
  effectTest(
    "restores stored and deflated files in nested directories",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { output } = yield* Workspace;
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

        const zipArchive = yield* writeZip(zip.toBuffer());
        yield* extractZip(zipArchive, output, onError);

        const javaExe = yield* fs.readFileString(path.join(output, "jre", "bin", "java.exe"));
        expect(javaExe).toBe("binary");
        const zipModules = yield* fs.readFile(path.join(output, "jre", "lib", "modules"));
        expect(zipModules).toStrictEqual(new Uint8Array(300_000).fill(3));
        const storedText = yield* fs.readFileString(path.join(output, "jre", "lib", "stored.bin"));
        expect(storedText).toBe("stored");
      }),
    options,
  );

  effectTest(
    "rejects entries outside the destination",
    () =>
      Effect.gen(function* () {
        const { output } = yield* Workspace;
        const zip = new AdmZip();
        zip.addFile("xx/evil.txt", Buffer.from("evil"));
        // adm-zip normalizes "../" when adding, so write the name into the bytes.
        const archive = Buffer.from(
          zip.toBuffer().toString("latin1").replaceAll("xx/evil.txt", "../evil.txt"),
          "latin1",
        );
        const file = yield* writeZip(archive);

        const zipTraversalMessage = yield* failureMessage(extractZip(file, output, onError));
        expect(zipTraversalMessage).toContain("escapes the extraction directory");
      }),
    options,
  );

  effectTest(
    "rejects entries whose content fails verification",
    () =>
      Effect.gen(function* () {
        const { output } = yield* Workspace;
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
        const file = yield* writeZip(archive);

        const zipLinkMessage = yield* failureMessage(extractZip(file, output, onError));
        expect(zipLinkMessage).toContain("failed verification");
      }),
    options,
  );
});
