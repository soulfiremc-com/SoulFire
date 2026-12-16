import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  FileSystem,
  Option,
  Path,
  Result,
  Stream,
} from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe, expect } from "bun:test";
import { effectTest } from "./effect-test.js";
import { installLocalServer } from "../src/local-server.js";

const services = { layer: NodeServices.layer };

const fixturePath = (url: URL) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return yield* path.fromFileUrl(url);
  });

const fixture = fixturePath(new URL("fixtures/managed-server.ts", import.meta.url));
const host = fixturePath(new URL("fixtures/managed-host.ts", import.meta.url));

function temporaryInstall() {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "soulfire-install-" });
    const jarPath = path.join(directory, "server.jar");
    yield* fs.writeFileString(jarPath, "fixture");
    return { directory, jarPath, javaPath: process.execPath };
  });
}

function running(pid: number): boolean {
  // Signal 0 only checks that the process exists; kill throws when it does not.
  return Result.isSuccess(Result.try(() => process.kill(pid, 0)));
}

/// Waits up to `timeoutMs` for `pid` to exit. Kills it if it is still running,
/// so a failed test leaves no process behind.
const stopped = (pid: number, timeoutMs: number) =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
    while (running(pid) && (yield* Clock.currentTimeMillis) < deadline) {
      yield* Effect.sleep("50 millis");
    }
    if (!running(pid)) return true;
    process.kill(pid, "SIGKILL");
    return false;
  });

/// Starts a host program that owns a managed server in `mode`, waits for the
/// server's PID, then sends `signal` to the host only.
const killHost = (
  options: { directory: string; jarPath: string },
  runner: "plain" | "runMain",
  mode: string,
  signal: ChildProcess.Signal,
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        [yield* host, runner, options.directory, options.jarPath, yield* fixture, mode],
        // Not detached, so a signal reaches the host and not its process group.
        { detached: false, stderr: "inherit", killSignal: "SIGKILL" },
      ),
    );
    const line = yield* child.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.filter((text) => text.startsWith("spawned:")),
      Stream.runHead,
    );
    if (Option.isNone(line)) {
      return yield* new Cause.NoSuchElementError("The host exited before it started the server");
    }
    const pid = Number(line.value.slice(8));
    expect(running(pid)).toBe(true);
    yield* child.kill({ killSignal: signal });
    return pid;
  });

describe("managed process scopes", () => {
  effectTest(
    "owns startup, restart, and shutdown in the enclosing scope",
    () =>
      Effect.gen(function* () {
        const options = yield* temporaryInstall();
        let firstPid = 0;
        let lastPid = 0;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* installLocalServer({
              ...options,
              javaArgs: [yield* fixture, "ready"],
              startupTimeoutMs: 2000,
            });
            firstPid = server.info.pid;
            expect(running(firstPid)).toBe(true);
            expect(server.token.length).toBeGreaterThan(0);
            yield* server.restart();
            lastPid = server.info.pid;
            expect(lastPid).not.toBe(firstPid);
            expect(running(firstPid)).toBe(false);
            expect(running(lastPid)).toBe(true);
          }),
        );
        expect(running(lastPid)).toBe(false);
      }),
    services,
  );

  effectTest(
    "interrupts a process that has not reached readiness",
    () =>
      Effect.gen(function* () {
        const options = yield* temporaryInstall();
        const sendPid = yield* FiberSet.makeRuntime();
        const started = yield* Deferred.make<number>();
        const fiber = yield* Effect.scoped(
          installLocalServer({
            ...options,
            javaArgs: [yield* fixture, "pending"],
            startupTimeoutMs: 10_000,
            onLog: (line) => {
              if (line.startsWith("spawned:"))
                started.pipe(Deferred.succeed(Number(line.slice(8))), sendPid);
            },
          }),
        ).pipe(Effect.forkScoped);
        const pid = yield* Deferred.await(started);
        expect(running(pid)).toBe(true);
        yield* Fiber.interrupt(fiber).pipe(Effect.timeout("2 seconds"));
        expect(running(pid)).toBe(false);
      }),
    services,
  );

  effectTest(
    "cleans up when readiness fails or times out",
    () =>
      Effect.gen(function* () {
        const options = yield* temporaryInstall();
        for (const mode of ["fail", "pending"]) {
          let pid = 0;
          const exit = yield* installLocalServer({
            ...options,
            javaArgs: [yield* fixture, mode],
            // Allow the fixture to report its PID before testing the timeout.
            startupTimeoutMs: mode === "pending" ? 1000 : 2000,
            onLog: (line) => {
              if (line.startsWith("spawned:")) pid = Number(line.slice(8));
            },
          }).pipe(Effect.scoped, Effect.exit);
          expect(Exit.isFailure(exit)).toBe(true);
          expect(pid).toBeGreaterThan(0);
          expect(running(pid)).toBe(false);
        }
      }),
    services,
  );

  effectTest(
    "sends SIGKILL when the server ignores SIGTERM after the startup timeout",
    () =>
      Effect.gen(function* () {
        const options = yield* temporaryInstall();
        let pid = 0;
        const exit = yield* installLocalServer({
          ...options,
          javaArgs: [yield* fixture, "stubborn"],
          startupTimeoutMs: 1000,
          onLog: (line) => {
            if (line.startsWith("spawned:")) pid = Number(line.slice(8));
          },
        }).pipe(Effect.scoped, Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(pid).toBeGreaterThan(0);
        expect(running(pid)).toBe(false);
      }),
    { ...services, timeout: 15_000 },
  );
});

// The guard process watches for a host that dies without running its finalizers.
describe.skipIf(process.platform === "win32")("host process exit", () => {
  const cases = [
    // runMain interrupts the program, so the finalizers stop the server.
    { runner: "runMain", signal: "SIGINT", mode: "pending" },
    { runner: "runMain", signal: "SIGTERM", mode: "pending" },
    // These hosts die at once and the guard stops the server.
    { runner: "plain", signal: "SIGTERM", mode: "pending" },
    { runner: "runMain", signal: "SIGHUP", mode: "pending" },
    { runner: "plain", signal: "SIGKILL", mode: "pending" },
    { runner: "plain", signal: "SIGKILL", mode: "stubborn" },
  ] as const;
  for (const { runner, signal, mode } of cases) {
    effectTest(
      `stops a ${mode} server when a ${runner} host receives ${signal}`,
      () =>
        Effect.gen(function* () {
          const options = yield* temporaryInstall();
          const pid = yield* killHost(options, runner, mode, signal);
          const wasStopped = yield* stopped(pid, 8000);
          expect(wasStopped).toBe(true);
        }),
      { ...services, timeout: 15_000 },
    );
  }
});
