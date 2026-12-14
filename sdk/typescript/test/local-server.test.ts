import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Exit, Fiber } from "effect";
import { describe, expect } from "bun:test";
import readline from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { effectTest } from "./effect-test.js";
import { installLocalServer } from "../src/local-server.js";

const fixture = fileURLToPath(new URL("fixtures/managed-server.ts", import.meta.url));
const host = fileURLToPath(new URL("fixtures/managed-host.ts", import.meta.url));

function temporaryInstall() {
  return Effect.acquireRelease(
    Effect.promise(async () => {
      const directory = await mkdtemp(path.join(os.tmpdir(), "soulfire-install-"));
      const jarPath = path.join(directory, "server.jar");
      await writeFile(jarPath, "fixture");
      return { directory, jarPath, javaPath: process.execPath };
    }),
    ({ directory }) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
  );
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/// Waits up to `timeoutMs` for `pid` to exit. Kills it if it is still running,
/// so a failed test leaves no process behind.
async function stopped(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (running(pid) && Date.now() < deadline) await sleep(50);
  if (!running(pid)) return true;
  process.kill(pid, "SIGKILL");
  return false;
}

/// Starts a host program that owns a managed server in `mode`, waits for the
/// server's PID, then sends `signal` to the host only.
function killHost(
  options: { directory: string; jarPath: string },
  runner: "plain" | "runMain",
  mode: string,
  signal: NodeJS.Signals,
) {
  return Effect.acquireRelease(
    Effect.sync(() =>
      spawn(process.execPath, [host, runner, options.directory, options.jarPath, fixture, mode], {
        stdio: ["ignore", "pipe", "inherit"],
      }),
    ),
    (child) => Effect.sync(() => child.kill("SIGKILL")),
  ).pipe(
    Effect.flatMap((child) =>
      Effect.promise(async () => {
        for await (const line of readline.createInterface({ input: child.stdout })) {
          if (line.startsWith("spawned:")) {
            const pid = Number(line.slice(8));
            expect(running(pid)).toBe(true);
            child.kill(signal);
            return pid;
          }
        }
        throw new Error("The host exited before it started the server");
      }),
    ),
  );
}

describe("managed process scopes", () => {
  effectTest("owns startup, restart, and shutdown in the enclosing scope", () =>
    Effect.gen(function* () {
      const options = yield* temporaryInstall();
      let firstPid = 0;
      let lastPid = 0;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const server = yield* installLocalServer({
            ...options,
            javaArgs: [fixture, "ready"],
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
  );

  effectTest("interrupts a process that has not reached readiness", () =>
    Effect.gen(function* () {
      const options = yield* temporaryInstall();
      let markStarted!: (pid: number) => void;
      const started = new Promise<number>((resolve) => {
        markStarted = resolve;
      });
      const fiber = yield* Effect.scoped(
        installLocalServer({
          ...options,
          javaArgs: [fixture, "pending"],
          startupTimeoutMs: 10_000,
          onLog: (line) => {
            if (line.startsWith("spawned:")) markStarted(Number(line.slice(8)));
          },
        }),
      ).pipe(Effect.forkScoped);
      const pid = yield* Effect.promise(() => started);
      expect(running(pid)).toBe(true);
      yield* Fiber.interrupt(fiber).pipe(Effect.timeout("2 seconds"));
      expect(running(pid)).toBe(false);
    }),
  );

  effectTest("cleans up when readiness fails or times out", () =>
    Effect.gen(function* () {
      const options = yield* temporaryInstall();
      for (const mode of ["fail", "pending"]) {
        let pid = 0;
        const exit = yield* Effect.exit(
          Effect.scoped(
            installLocalServer({
              ...options,
              javaArgs: [fixture, mode],
              // Allow the fixture to report its PID before testing the timeout.
              startupTimeoutMs: mode === "pending" ? 1000 : 2000,
              onLog: (line) => {
                if (line.startsWith("spawned:")) pid = Number(line.slice(8));
              },
            }),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(pid).toBeGreaterThan(0);
        expect(running(pid)).toBe(false);
      }
    }),
  );

  effectTest(
    "sends SIGKILL when the server ignores SIGTERM after the startup timeout",
    () =>
      Effect.gen(function* () {
        const options = yield* temporaryInstall();
        let pid = 0;
        const exit = yield* Effect.exit(
          Effect.scoped(
            installLocalServer({
              ...options,
              javaArgs: [fixture, "stubborn"],
              startupTimeoutMs: 1000,
              onLog: (line) => {
                if (line.startsWith("spawned:")) pid = Number(line.slice(8));
              },
            }),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(pid).toBeGreaterThan(0);
        expect(running(pid)).toBe(false);
      }),
    { timeout: 15_000 },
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
          expect(yield* Effect.promise(() => stopped(pid, 8000))).toBe(true);
        }),
      { timeout: 15_000 },
    );
  }
});
