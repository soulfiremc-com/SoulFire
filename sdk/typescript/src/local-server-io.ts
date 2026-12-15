// oxlint-disable-next-line effecttsgo/node-builtin-import -- published SDK must not depend on unstable Effect platform modules; download digests and temp names use node:crypto
import { createHash, randomUUID } from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- published SDK must not depend on unstable Effect platform modules; downloads are hashed by streaming them with node:fs
import { createReadStream } from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- published SDK must not depend on unstable Effect platform modules; downloads are written with node:fs/promises
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- published SDK must not depend on unstable Effect platform modules; install paths use node:path
import path from "node:path";
import net from "node:net";
import { Effect, Result, Stream } from "effect";

import { extractTarGz, extractZip, ioOperations, type IoOperations } from "./archive.js";

// Each install step takes `onError`, which receives the original validation,
// network, or Node.js error of every failure.

const RELEASES_API = "https://api.github.com/repos/soulfiremc-com/SoulFire/releases";

interface GitHubAsset {
  browser_download_url?: string;
  digest?: string;
  name?: string;
}

interface GitHubRelease {
  assets?: GitHubAsset[];
  tag_name?: string;
}

/// Runs `use`, then `cleanup`, even when `use` fails or is interrupted. Like a
/// `finally` block, a failed cleanup fails the result.
function withCleanup<A, E>(
  use: Effect.Effect<A, E>,
  cleanup: Effect.Effect<unknown, E>,
): Effect.Effect<A, E> {
  return Effect.acquireUseRelease(
    Effect.void,
    () => use,
    () => Effect.asVoid(cleanup),
  );
}

export function requireLocalFile<E>(
  value: string,
  description: string,
  onError: (cause: unknown) => E,
): Effect.Effect<string, E> {
  const resolved = path.resolve(value);
  return Effect.tryPromise({
    try: () => stat(resolved),
    catch: (cause) => onError(new Error(`${description} does not exist: ${resolved}`, { cause })),
  }).pipe(
    Effect.flatMap((metadata) =>
      metadata.isFile()
        ? Effect.succeed(resolved)
        : Effect.fail(onError(new Error(`${description} is not a file: ${resolved}`))),
    ),
  );
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseGitHubRelease(value: unknown): GitHubRelease {
  if (!isRecord(value)) {
    return {};
  }
  const tagName = optionalString(value["tag_name"]);
  return {
    ...(tagName === undefined ? {} : { tag_name: tagName }),
    ...(Array.isArray(value["assets"])
      ? { assets: value["assets"].filter(isRecord).map((asset) => parseGitHubAsset(asset)) }
      : {}),
  };
}

function parseGitHubAsset(asset: Readonly<Record<string, unknown>>): GitHubAsset {
  const browserDownloadUrl = optionalString(asset["browser_download_url"]);
  const digest = optionalString(asset["digest"]);
  const name = optionalString(asset["name"]);
  return {
    ...(browserDownloadUrl === undefined ? {} : { browser_download_url: browserDownloadUrl }),
    ...(digest === undefined ? {} : { digest }),
    ...(name === undefined ? {} : { name }),
  };
}

export function resolveRelease<E>(
  version: string | undefined,
  fetchImplementation: typeof globalThis.fetch,
  onError: (cause: unknown) => E,
): Effect.Effect<Required<Pick<GitHubRelease, "assets" | "tag_name">>, E> {
  const io = ioOperations(onError);
  return Effect.gen(function* () {
    const requestedVersion = version?.trim();
    if (version !== undefined && !requestedVersion) {
      return yield* io.fail(new TypeError("SoulFire version must not be empty"));
    }

    const endpoint =
      requestedVersion === undefined
        ? `${RELEASES_API}/latest`
        : `${RELEASES_API}/tags/${encodeURIComponent(requestedVersion)}`;
    const response = yield* io.promise((signal) =>
      fetchImplementation(endpoint, {
        headers: {
          Accept: "application/vnd.github+json",
          "User-Agent": "@soulfiremc/sdk",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal,
      }),
    );
    if (!response.ok) {
      return yield* io.fail(
        new Error(`Failed to fetch SoulFire release metadata (${response.status})`),
      );
    }

    const body: unknown = yield* io.promise(() => response.json());
    const release = parseGitHubRelease(body);
    if (!release.tag_name || !Array.isArray(release.assets)) {
      return yield* io.fail(new Error("SoulFire release metadata was incomplete"));
    }
    return {
      assets: release.assets,
      tag_name: release.tag_name,
    };
  });
}

export function resolveDedicatedAsset(
  release: Required<Pick<GitHubRelease, "assets" | "tag_name">>,
  requestedVersion: string | undefined,
): Result.Result<Required<Pick<GitHubAsset, "browser_download_url" | "digest" | "name">>, Error> {
  const expectedName = `SoulFireDedicated-${requestedVersion?.trim() ?? release.tag_name}.jar`;
  const asset =
    release.assets.find((candidate) => candidate.name === expectedName) ??
    release.assets.find((candidate) => /^SoulFireDedicated-.+\.jar$/u.test(candidate.name ?? ""));
  if (!asset?.name || !asset.browser_download_url || !asset.digest) {
    return Result.fail(
      new Error(`SoulFire release ${release.tag_name} has no verified dedicated server JAR`),
    );
  }
  return Result.succeed({
    browser_download_url: asset.browser_download_url,
    digest: asset.digest,
    name: asset.name,
  });
}

export function ensureJvm<E>(
  jvmDirectory: string,
  fetchImplementation: typeof globalThis.fetch,
  onError: (cause: unknown) => E,
): Effect.Effect<string, E> {
  const io = ioOperations(onError);
  return Effect.gen(function* () {
    const javaPath = path.join(
      getJavaHome(jvmDirectory),
      "bin",
      process.platform === "win32" ? "java.exe" : "java",
    );
    if (yield* exists(javaPath)) {
      return javaPath;
    }

    const os = yield* io.check(detectOs);
    const architecture = yield* io.check(detectArchitecture);
    const metadataUrl =
      "https://api.adoptium.net/v3/assets/latest/25/hotspot" +
      `?architecture=${architecture}&image_type=jre&os=${os}&vendor=eclipse`;
    const response = yield* io.promise((signal) => fetchImplementation(metadataUrl, { signal }));
    if (!response.ok) {
      return yield* io.fail(new Error(`Failed to fetch JVM metadata (${response.status})`));
    }

    const releases: unknown = yield* io.promise(() => response.json());
    const latest = Array.isArray(releases) && isRecord(releases[0]) ? releases[0] : undefined;
    const binary = isRecord(latest?.["binary"]) ? latest["binary"] : undefined;
    const packageMetadata = isRecord(binary?.["package"]) ? binary["package"] : undefined;
    const checksum = optionalString(packageMetadata?.["checksum"]);
    const downloadUrl = optionalString(packageMetadata?.["link"]);
    const releaseName = optionalString(latest?.["release_name"]);
    if (!checksum || !downloadUrl || !releaseName) {
      return yield* io.fail(new Error("JVM metadata was incomplete"));
    }

    const temporaryRoot = path.join(path.dirname(jvmDirectory), `.jvm-25-${randomUUID()}`);
    const archivePath = `${temporaryRoot}.download`;
    yield* io.promise(() => mkdir(temporaryRoot, { recursive: true }));

    yield* withCleanup(
      installJvm(io, {
        archivePath,
        checksum,
        downloadUrl,
        extractedJvm: path.join(temporaryRoot, `${releaseName}-jre`),
        fetchImplementation,
        jvmDirectory,
        onError,
        temporaryRoot,
      }),
      io
        .promise(() => rm(archivePath, { force: true }))
        .pipe(
          Effect.andThen(io.promise(() => rm(temporaryRoot, { force: true, recursive: true }))),
        ),
    );

    return javaPath;
  });
}

interface JvmInstall<E> {
  readonly archivePath: string;
  readonly checksum: string;
  readonly downloadUrl: string;
  readonly extractedJvm: string;
  readonly fetchImplementation: typeof globalThis.fetch;
  readonly jvmDirectory: string;
  readonly onError: (cause: unknown) => E;
  readonly temporaryRoot: string;
}

/// Downloads and extracts the JVM into the temporary root, then moves it to
/// `jvmDirectory`. The caller removes the temporary files.
function installJvm<E>(io: IoOperations<E>, install: JvmInstall<E>): Effect.Effect<void, E> {
  const { archivePath, downloadUrl, extractedJvm, jvmDirectory, onError, temporaryRoot } = install;
  return Effect.gen(function* () {
    yield* downloadFile(
      io,
      downloadUrl,
      archivePath,
      install.checksum,
      install.fetchImplementation,
    );
    yield* downloadUrl.endsWith(".zip")
      ? extractZip(archivePath, temporaryRoot, onError)
      : downloadUrl.endsWith(".tar.gz")
        ? extractTarGz(archivePath, temporaryRoot, onError)
        : io.fail(new Error("Unsupported JVM archive type"));

    const extractedJava = path.join(
      getJavaHome(extractedJvm),
      "bin",
      process.platform === "win32" ? "java.exe" : "java",
    );
    yield* exists(extractedJava).pipe(
      Effect.flatMap((found) =>
        found ? Effect.void : io.fail(new Error("Extracted JVM is missing the Java executable")),
      ),
    );

    yield* io.promise(() => rm(jvmDirectory, { force: true, recursive: true }));
    yield* io.promise(() => rename(extractedJvm, jvmDirectory));
  });
}

export function ensureDownload<E>(
  url: string,
  destination: string,
  checksum: string,
  fetchImplementation: typeof globalThis.fetch,
  onError: (cause: unknown) => E,
): Effect.Effect<void, E> {
  const io = ioOperations(onError);
  return Effect.gen(function* () {
    if ((yield* exists(destination)) && (yield* sha256File(io, destination)) === checksum) {
      return;
    }

    yield* io.promise(() => mkdir(path.dirname(destination), { recursive: true }));
    const temporaryPath = `${destination}.${randomUUID()}.download`;
    yield* withCleanup(
      downloadFile(io, url, temporaryPath, checksum, fetchImplementation).pipe(
        Effect.andThen(io.promise(() => rm(destination, { force: true }))),
        Effect.andThen(io.promise(() => rename(temporaryPath, destination))),
      ),
      io.promise(() => rm(temporaryPath, { force: true })),
    );
  });
}

/// Streams `url` into a new file at `destination` and checks its SHA-256
/// checksum. The file handle closes even when the download fails or is
/// interrupted.
function downloadFile<E>(
  io: IoOperations<E>,
  url: string,
  destination: string,
  checksum: string,
  fetchImplementation: typeof globalThis.fetch,
): Effect.Effect<void, E> {
  return Effect.gen(function* () {
    const response = yield* io.promise((signal) => fetchImplementation(url, { signal }));
    const body =
      response.ok && response.body !== null
        ? response.body
        : yield* io.fail(new Error(`Download failed for ${url} (${response.status})`));

    const hash = createHash("sha256");
    yield* Effect.acquireUseRelease(
      io.promise(() => open(destination, "wx")),
      (file) =>
        Stream.fromReadableStream({ evaluate: () => body, onError: io.onError }).pipe(
          Stream.runForEach((chunk) =>
            io
              .promise(() => file.write(chunk))
              .pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    hash.update(chunk);
                  }),
                ),
              ),
          ),
          Effect.andThen(io.promise(() => file.sync())),
        ),
      (file) => io.promise(() => file.close()),
    );

    yield* hash.digest("hex") === checksum.toLowerCase()
      ? Effect.void
      : io.fail(new Error("Downloaded file checksum verification failed"));
  });
}

export function requireSha256Digest(digest: string, label: string): Result.Result<string, Error> {
  const match = /^sha256:([a-fA-F0-9]{64})$/u.exec(digest);
  return match?.[1] === undefined
    ? Result.fail(new Error(`${label} did not include a SHA-256 digest`))
    : Result.succeed(match[1].toLowerCase());
}

function sha256File<E>(io: IoOperations<E>, filePath: string): Effect.Effect<string, E> {
  const hash = createHash("sha256");
  return Stream.fromAsyncIterable(createReadStream(filePath), io.onError).pipe(
    Stream.runForEach((chunk: unknown) =>
      Buffer.isBuffer(chunk)
        ? Effect.sync(() => {
            hash.update(chunk);
          })
        : io.fail(new TypeError(`Reading ${filePath} returned a non-binary chunk`)),
    ),
    Effect.map(() => hash.digest("hex")),
  );
}

/// Asks the operating system for a free loopback port. The probe server
/// closes also when the Effect is interrupted.
export function findAvailablePort<E>(onError: (cause: unknown) => E): Effect.Effect<number, E> {
  return Effect.callback((resume) => {
    const server = net.createServer();
    server.once("error", (cause) => {
      resume(Effect.fail(onError(cause)));
    });
    server.once("listening", () => {
      const address = server.address();
      server.close(() => {
        resume(
          !address || typeof address === "string"
            ? Effect.fail(onError(new Error("Failed to select an available port")))
            : Effect.succeed(address.port),
        );
      });
    });
    server.listen(0, "127.0.0.1");
    return Effect.sync(() => {
      server.close();
    });
  });
}

function exists(target: string): Effect.Effect<boolean> {
  return Effect.isSuccess(ioOperations(() => undefined).promise(() => stat(target)));
}

function detectArchitecture(): Result.Result<string, Error> {
  switch (process.arch) {
    case "arm": {
      return Result.succeed("arm");
    }
    case "arm64": {
      return Result.succeed("aarch64");
    }
    case "ia32": {
      return Result.succeed("x32");
    }
    case "ppc64": {
      return Result.succeed("ppc64");
    }
    case "riscv64": {
      return Result.succeed("riscv64");
    }
    case "s390x": {
      return Result.succeed("s390x");
    }
    case "x64": {
      return Result.succeed("x64");
    }
    case "loong64":
    case "mips":
    case "mipsel":
    default: {
      return Result.fail(new Error(`Unsupported architecture: ${process.arch}`));
    }
  }
}

function detectOs(): Result.Result<string, Error> {
  switch (process.platform) {
    case "darwin": {
      return Result.succeed("mac");
    }
    case "linux": {
      return Result.succeed("linux");
    }
    case "win32": {
      return Result.succeed("windows");
    }
    case "aix":
    case "android":
    case "cygwin":
    case "freebsd":
    case "haiku":
    case "netbsd":
    case "openbsd":
    case "sunos":
    default: {
      return Result.fail(new Error(`Unsupported operating system: ${process.platform}`));
    }
  }
}

export function getJavaHome(jvmDirectory: string): string {
  return process.platform === "darwin" ? path.join(jvmDirectory, "Contents", "Home") : jvmDirectory;
}
