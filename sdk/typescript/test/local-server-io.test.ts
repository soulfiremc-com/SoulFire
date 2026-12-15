import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Layer, Path } from "effect";
import { Digest } from "effect/crypto";
import { describe, expect, vi } from "bun:test";
import { operationError, SoulFireInstallError } from "../src/errors.js";
import { installLocalServer } from "../src/local-server.js";
import { ensureDownload, findAvailablePort } from "../src/local-server-io.js";
import { effectTest } from "./effect-test.js";

const services = { layer: Layer.merge(NodeServices.layer, Digest.layerWebCrypto) };

const temporaryDirectory = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "soulfire-io-" });
}).pipe(Effect.orDie);

const onError = (cause: unknown) => operationError("install.download", cause);

const sha256 = (data: string) =>
  Effect.gen(function* () {
    const digest = yield* Digest.Digest;
    return yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(data));
  });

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
  effectTest(
    "streams a verified file into place and reuses it",
    () =>
      Effect.gen(function* () {
        const checksum = yield* sha256("SoulFire");
        const directory = yield* temporaryDirectory;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const destination = path.join(directory, "jars", "server.jar");
        const fetch = serve(["Soul", "Fire"]);

        yield* ensureDownload(
          "https://example.com/server.jar",
          destination,
          checksum,
          fetch,
          onError,
        );
        yield* ensureDownload(
          "https://example.com/server.jar",
          destination,
          checksum,
          fetch,
          onError,
        );

        const downloaded = yield* fs.readFileString(destination);
        expect(downloaded).toBe("SoulFire");
        expect(fetch).toHaveBeenCalledTimes(1);
        const files = yield* fs.readDirectory(path.dirname(destination));
        expect(files).toStrictEqual(["server.jar"]);
      }),
    services,
  );

  effectTest(
    "keeps the existing file and removes the download when the checksum differs",
    () =>
      Effect.gen(function* () {
        const checksum = yield* sha256("expected");
        const directory = yield* temporaryDirectory;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const destination = path.join(directory, "server.jar");
        yield* fs.writeFileString(destination, "old");

        const error = yield* Effect.flip(
          ensureDownload(
            "https://example.com/server.jar",
            destination,
            checksum,
            serve(["tampered"]),
            onError,
          ),
        );

        expect(error).toBeInstanceOf(SoulFireInstallError);
        expect(error.message).toBe("Downloaded file checksum verification failed");
        expect(error.cause).toBeInstanceOf(Error);
        expect(error.cause).toHaveProperty(
          "message",
          "Downloaded file checksum verification failed",
        );
        const kept = yield* fs.readFileString(destination);
        expect(kept).toBe("old");
        const files = yield* fs.readDirectory(directory);
        expect(files).toStrictEqual(["server.jar"]);
      }),
    services,
  );

  effectTest(
    "reports a failed response with its status",
    () =>
      Effect.gen(function* () {
        const checksum = yield* sha256("");
        const directory = yield* temporaryDirectory;
        const path = yield* Path.Path;
        const error = yield* Effect.flip(
          ensureDownload(
            "https://example.com/server.jar",
            path.join(directory, "server.jar"),
            checksum,
            serve([], 404),
            onError,
          ),
        );
        expect(error.cause).toHaveProperty(
          "message",
          "Download failed for https://example.com/server.jar (404)",
        );
      }),
    services,
  );
});

describe("install steps", () => {
  effectTest(
    "reports a missing local JAR as an install error with the original cause",
    () =>
      Effect.gen(function* () {
        const directory = yield* temporaryDirectory;
        const path = yield* Path.Path;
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
    services,
  );

  effectTest(
    "selects a free loopback port",
    () =>
      Effect.gen(function* () {
        const port = yield* findAvailablePort(onError);
        expect(Number.isSafeInteger(port)).toBe(true);
        expect(port).toBeGreaterThan(0);
      }),
    services,
  );
});
