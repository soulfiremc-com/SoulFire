import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { describe, expect, vi } from "bun:test";
import { operationError, SoulFireInstallError } from "../src/errors.js";
import { installLocalServer } from "../src/local-server.js";
import { ensureDownload, findAvailablePort } from "../src/local-server-io.js";
import { effectTest } from "./effect-test.js";

const temporaryDirectory = Effect.acquireRelease(
  Effect.promise(() => mkdtemp(path.join(os.tmpdir(), "soulfire-io-"))),
  (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
);

const onError = (cause: unknown) => operationError("install.download", cause);

const sha256 = (data: string) => createHash("sha256").update(data).digest("hex");

/// Serves `chunks` as a streamed response body.
function serve(chunks: readonly string[], status = 200) {
  return vi.fn<typeof globalThis.fetch>(() =>
    Promise.resolve(
      new Response(
        new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
            controller.close();
          },
        }),
        { status },
      ),
    ),
  );
}

describe("ensureDownload", () => {
  effectTest("streams a verified file into place and reuses it", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const destination = path.join(directory, "jars", "server.jar");
      const fetch = serve(["Soul", "Fire"]);

      yield* ensureDownload(
        "https://example.com/server.jar",
        destination,
        sha256("SoulFire"),
        fetch,
        onError,
      );
      yield* ensureDownload(
        "https://example.com/server.jar",
        destination,
        sha256("SoulFire"),
        fetch,
        onError,
      );

      const downloaded = yield* Effect.promise(() => readFile(destination, "utf8"));
      expect(downloaded).toBe("SoulFire");
      expect(fetch).toHaveBeenCalledTimes(1);
      const files = yield* Effect.promise(() => readdir(path.dirname(destination)));
      expect(files).toStrictEqual(["server.jar"]);
    }),
  );

  effectTest("keeps the existing file and removes the download when the checksum differs", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const destination = path.join(directory, "server.jar");
      yield* Effect.promise(() => writeFile(destination, "old"));

      const error = yield* Effect.flip(
        ensureDownload(
          "https://example.com/server.jar",
          destination,
          sha256("expected"),
          serve(["tampered"]),
          onError,
        ),
      );

      expect(error).toBeInstanceOf(SoulFireInstallError);
      expect(error.message).toBe("Downloaded file checksum verification failed");
      expect(error.cause).toBeInstanceOf(Error);
      expect(error.cause).toHaveProperty("message", "Downloaded file checksum verification failed");
      const kept = yield* Effect.promise(() => readFile(destination, "utf8"));
      expect(kept).toBe("old");
      const files = yield* Effect.promise(() => readdir(directory));
      expect(files).toStrictEqual(["server.jar"]);
    }),
  );

  effectTest("reports a failed response with its status", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const error = yield* Effect.flip(
        ensureDownload(
          "https://example.com/server.jar",
          path.join(directory, "server.jar"),
          sha256(""),
          serve([], 404),
          onError,
        ),
      );
      expect(error.cause).toHaveProperty(
        "message",
        "Download failed for https://example.com/server.jar (404)",
      );
    }),
  );
});

describe("install steps", () => {
  effectTest("reports a missing local JAR as an install error with the original cause", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory;
      const jarPath = path.join(directory, "missing.jar");
      const error = yield* installLocalServer({
        directory,
        jarPath,
        javaPath: process.execPath,
      }).pipe(Effect.scoped, Effect.flip);

      expect(error).toBeInstanceOf(SoulFireInstallError);
      expect(error).toHaveProperty("operation", "install.jar");
      expect(error.message).toBe(`SoulFire JAR does not exist: ${jarPath}`);
      expect(error.cause).toBeInstanceOf(Error);
      expect(error.cause).toHaveProperty("cause.code", "ENOENT");
    }),
  );

  effectTest("selects a free loopback port", () =>
    Effect.gen(function* () {
      const port = yield* findAvailablePort(onError);
      expect(Number.isSafeInteger(port)).toBe(true);
      expect(port).toBeGreaterThan(0);
    }),
  );
});
