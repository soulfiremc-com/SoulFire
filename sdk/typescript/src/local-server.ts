import { stripVTControlCharacters } from "node:util";
import { Schema, DateTime, Effect, Semaphore, type Scope } from "effect";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- published SDK must not depend on unstable Effect platform modules; the managed server process is spawned with node:child_process
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- published SDK must not depend on unstable Effect platform modules; the server token is signed with node:crypto
import { createHmac } from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- published SDK must not depend on unstable Effect platform modules; install state is read with node:fs/promises
import { mkdir, readFile } from "node:fs/promises";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- published SDK must not depend on unstable Effect platform modules; install paths use node:path
import path from "node:path";
import net from "node:net";
import readline from "node:readline";

import { operationError, type SoulFireOperationError } from "./errors.js";
import type { LocalSoulFireServer, SoulFireInstallOptions } from "./install-types.js";
import {
  ensureDownload,
  ensureJvm,
  findAvailablePort,
  getJavaHome,
  requireLocalFile,
  requireSha256Digest,
  resolveDedicatedAsset,
  resolveRelease,
} from "./local-server-io.js";

const ROOT_USER_UUID = "00000000-0000-0000-0000-000000000000";
const DEFAULT_STARTUP_TIMEOUT_MS = 120_000;
/// How long SoulFire gets to exit after SIGTERM before it receives SIGKILL.
const STOP_GRACE_MS = 5000;

/// The script of the process that guards one SoulFire process. Scope
/// finalizers stop SoulFire only while this process runs them. When this
/// process dies first, for example from SIGKILL, from SIGHUP, or from a signal
/// without a handler, the guard's stdin closes. The guard then stops SoulFire
/// like `stopChild`. The guard ignores the terminal signals so that it outlives
/// this process. This process kills the guard when SoulFire exits.
const GUARD_SCRIPT = `
const pid = Number(process.argv[1]);
for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) process.on(signal, () => {});
const alive = () => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const stop = () => {
  if (!alive()) process.exit(0);
  try {
    process.kill(pid, "SIGTERM");
  } catch {}
  setInterval(() => {
    if (!alive()) process.exit(0);
  }, 100);
  setTimeout(() => {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
    process.exit(0);
  }, ${STOP_GRACE_MS});
};
process.stdin.once("end", stop).once("error", stop).resume();
`;

export { resolveRelease } from "./local-server-io.js";

export interface LocalServerHandle {
  readonly info: LocalSoulFireServer;
  readonly token: string;
  isRunning: () => boolean;
  logs: () => readonly string[];
  restart: () => Effect.Effect<void, SoulFireOperationError>;
  stop: () => Effect.Effect<void>;
  close: () => Effect.Effect<void>;
}

export function installLocalServer(
  options: SoulFireInstallOptions = {},
): Effect.Effect<LocalServerHandle, SoulFireOperationError, Scope.Scope> {
  return Effect.gen(function* () {
    const startupTimeout = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    if (!Number.isFinite(startupTimeout) || startupTimeout <= 0) {
      return yield* Effect.fail(
        operationError(
          "install.timeout",
          new RangeError("startupTimeoutMs must be a positive finite number"),
        ),
      );
    }
    const fetchImplementation = options.fetch ?? globalThis.fetch;
    const directory = path.resolve(options.directory ?? ".soulfire");
    yield* installIO("install.mkdir", () => mkdir(directory, { recursive: true }));
    const managedJvmDirectory = path.join(directory, "jvm-25");
    const javaPath = yield* installStep("install.java", (onError) =>
      options.javaPath === undefined
        ? ensureJvm(managedJvmDirectory, fetchImplementation, onError)
        : requireLocalFile(options.javaPath, "Java executable", onError),
    );
    const javaHome =
      options.javaPath === undefined
        ? getJavaHome(managedJvmDirectory)
        : path.dirname(path.dirname(javaPath));
    let jarPath: string;
    let installedVersion = "local";
    const localJarPath = options.jarPath;
    if (localJarPath === undefined) {
      const release = yield* installStep("install.release", (onError) =>
        resolveRelease(options.version, fetchImplementation, onError),
      );
      const jar = yield* Effect.try({
        try: () => resolveDedicatedAsset(release, options.version),
        catch: (cause) => operationError("install.release", cause),
      });
      jarPath = path.join(directory, "jars", jar.name);
      const digest = yield* Effect.try({
        try: () => requireSha256Digest(jar.digest, "SoulFire release"),
        catch: (cause) => operationError("install.release", cause),
      });
      yield* installStep("install.download", (onError) =>
        ensureDownload(jar.browser_download_url, jarPath, digest, fetchImplementation, onError),
      );
      installedVersion = release.tag_name;
    } else
      jarPath = yield* installStep("install.jar", (onError) =>
        requireLocalFile(localJarPath, "SoulFire JAR", onError),
      );
    const runDirectory = path.join(directory, "server");
    yield* installIO("install.mkdir", () => mkdir(runDirectory, { recursive: true }));
    const port = options.port ?? (yield* installStep("install.port", findAvailablePort));
    if (!Number.isSafeInteger(port) || port < 1 || port > 65_535)
      return yield* Effect.fail(
        operationError(
          "install.port",
          new RangeError("port must be an integer between 1 and 65535"),
        ),
      );
    const logs: string[] = [];
    const spawnServer = () =>
      spawn(javaPath, [...(options.javaArgs ?? []), `-Dsf.grpc.port=${port}`, "-jar", jarPath], {
        cwd: runDirectory,
        env: { ...process.env, JAVA_HOME: javaHome },
        stdio: "pipe",
        windowsHide: true,
      });
    const semaphore = yield* Semaphore.make(1);
    let child: ChildProcessWithoutNullStreams | undefined;
    let info: LocalSoulFireServer;
    const onLine = (rawLine: string) => {
      const line = stripVTControlCharacters(rawLine).trim();
      if (line.length === 0) return;
      logs.push(line);
      try {
        options.onLog?.(line);
      } catch {
        /* Keep draining process output if a log consumer fails. */
      }
    };

    const start = Effect.fn("SoulFire.install.start")(function* () {
      child = yield* Effect.try({
        try: spawnServer,
        catch: (cause) => operationError("install.spawn", cause),
      });
      const current = child;
      guardChild(current);
      const output = readline.createInterface({ input: current.stdout });
      const errors = readline.createInterface({ input: current.stderr });
      output.on("line", onLine);
      errors.on("line", onLine);
      current.once("close", () => {
        output.close();
        errors.close();
      });
      yield* waitForServerReady(current, output, errors).pipe(
        Effect.timeoutOrElse({
          duration: startupTimeout,
          orElse: () =>
            Effect.fail(
              operationError(
                "install.ready",
                new Error("SoulFire did not finish loading before the startup timeout"),
              ),
            ),
        }),
        Effect.onError(() => stopChild(current)),
      );
      if (current.pid === undefined)
        return yield* Effect.fail(
          operationError("install.pid", new Error("SoulFire process did not provide a process ID")),
        );
      info = {
        baseUrl: `http://127.0.0.1:${port}`,
        directory,
        jarPath,
        javaPath,
        pid: current.pid,
        runDirectory,
        version: installedVersion,
      };
      return undefined;
    });
    const stop = Effect.suspend(() => (child === undefined ? Effect.void : stopChild(child)));
    // Register process ownership before waiting for readiness.
    yield* Effect.acquireRelease(Effect.void, () => semaphore.withPermits(1)(stop));
    yield* start();
    const secretKey = yield* installIO("install.token", () =>
      readFile(path.join(runDirectory, "secret-key.bin")),
    );
    const token = yield* createRootApiToken(secretKey);
    return {
      get info() {
        return info;
      },
      token,
      isRunning: () => child?.exitCode === null && child.signalCode === null,
      logs: () => [...logs],
      restart: () => semaphore.withPermits(1)(stop.pipe(Effect.andThen(start()))),
      stop: () => semaphore.withPermits(1)(stop),
      close: () => semaphore.withPermits(1)(stop),
    };
  });
}

function waitForServerReady(
  child: ChildProcessWithoutNullStreams,
  output: readline.Interface,
  errors: readline.Interface,
): Effect.Effect<void, SoulFireOperationError> {
  return Effect.callback<undefined, SoulFireOperationError>((resume) => {
    const cleanup = () => {
      output.off("line", onLine);
      errors.off("line", onLine);
      child.off("error", onError);
      child.off("exit", onExit);
    };
    const finish = (result: Effect.Effect<undefined, SoulFireOperationError>) => {
      cleanup();
      resume(result);
    };
    const onLine = (line: string) => {
      if (line.includes("Finished loading!")) finish(Effect.undefined);
    };
    const onError = (cause: Error) => {
      finish(Effect.fail(operationError("install.ready", cause)));
    };
    const onExit = (code: number | null) => {
      finish(
        Effect.fail(
          operationError(
            "install.ready",
            new Error(`SoulFire exited before finishing loading (exit code ${code ?? "unknown"})`),
          ),
        ),
      );
    };
    output.on("line", onLine);
    errors.on("line", onLine);
    child.once("error", onError);
    child.once("exit", onExit);
    return Effect.sync(cleanup);
  });
}

/// Starts the guard of `child`, see `GUARD_SCRIPT`. The guard uses the
/// runtime that runs the SDK, so Node.js and Bun need no other program. It does
/// not keep this process alive. A guard that fails to start leaves `child` to
/// the scope finalizers.
function guardChild(child: ChildProcess): void {
  if (child.pid === undefined) return;
  const guard = spawn(process.execPath, ["-e", GUARD_SCRIPT, String(child.pid)], {
    stdio: ["pipe", "ignore", "ignore"],
    windowsHide: true,
  });
  guard.on("error", () => {
    /* The guard is a fallback. The scope finalizers still stop the child. */
  });
  guard.stdin.on("error", () => {
    /* The guard exited, so its stdin pipe is closed. */
  });
  guard.unref();
  // Node.js keeps this process alive while the pipe is open. Bun does not.
  if (guard.stdin instanceof net.Socket) guard.stdin.unref();
  const stopGuard = () => {
    guard.kill("SIGKILL");
  };
  if (child.exitCode !== null || child.signalCode !== null) stopGuard();
  else child.once("exit", stopGuard);
}

function stopChild(child: ChildProcessWithoutNullStreams): Effect.Effect<void> {
  return Effect.suspend(() => {
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null)
      return Effect.void;
    return Effect.callback<undefined>((resume) => {
      const onExit = () => {
        resume(Effect.undefined);
      };
      child.once("exit", onExit);
      child.kill("SIGTERM");
      return Effect.sync(() => child.off("exit", onExit));
    }).pipe(
      Effect.timeoutOrElse({
        duration: STOP_GRACE_MS,
        orElse: () =>
          Effect.callback<undefined>((resume) => {
            if (child.exitCode !== null || child.signalCode !== null) {
              resume(Effect.undefined);
              return undefined;
            }
            const onExit = () => {
              resume(Effect.undefined);
            };
            child.once("exit", onExit);
            child.kill("SIGKILL");
            return Effect.sync(() => child.off("exit", onExit));
          }),
      }),
    );
  });
}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

function createRootApiToken(secretKey: Buffer): Effect.Effect<string> {
  return Effect.gen(function* () {
    // The local server validates token timestamps against its wall clock.
    const issuedAt = Math.floor(DateTime.toEpochMillis(DateTime.nowUnsafe()) / 1000);
    const headerJson = yield* encodeJson({ alg: "HS256", typ: "JWT" });
    const claimsJson = yield* encodeJson({
      aud: ["api"],
      iat: issuedAt,
      sub: ROOT_USER_UUID,
    });
    const header = Buffer.from(headerJson).toString("base64url");
    const claims = Buffer.from(claimsJson).toString("base64url");
    const unsignedToken = `${header}.${claims}`;
    const signature = createHmac("sha256", secretKey).update(unsignedToken).digest("base64url");
    return `${unsignedToken}.${signature}`;
  }).pipe(
    // Plain JSON values always encode; a failure here is a defect, as the sync encoder threw before.
    Effect.orDie,
  );
}

function installIO<A>(
  operation: string,
  call: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, SoulFireOperationError> {
  return Effect.tryPromise({ try: call, catch: (cause) => operationError(operation, cause) }).pipe(
    Effect.withSpan(operation),
  );
}

/// Runs one install step. Its failures become `operation` errors with the
/// original error as the cause.
function installStep<A>(
  operation: string,
  step: (
    onError: (cause: unknown) => SoulFireOperationError,
  ) => Effect.Effect<A, SoulFireOperationError>,
): Effect.Effect<A, SoulFireOperationError> {
  return step((cause) => operationError(operation, cause)).pipe(Effect.withSpan(operation));
}
