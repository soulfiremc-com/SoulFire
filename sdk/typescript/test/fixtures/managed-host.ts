// A program that owns a managed server and dies while it waits for readiness.
// It prints the server's PID, then waits for the test to send it a signal.
import { NodeRuntime } from "@effect/platform-node";
import { Effect } from "effect";
import { installLocalServer } from "../../src/local-server.js";

const [runner, directory, jarPath, server, mode] = process.argv.slice(2);
if (directory === undefined || jarPath === undefined || server === undefined || mode === undefined)
  throw new Error("usage: managed-host <runner> <directory> <jar> <server> <mode>");
const program = Effect.scoped(
  installLocalServer({
    directory,
    jarPath,
    javaPath: process.execPath,
    javaArgs: [server, mode],
    startupTimeoutMs: 60_000,
    onLog: (line) => {
      if (line.startsWith("spawned:")) process.stdout.write(`${line}\n`);
    },
  }),
);
if (runner === "runMain") NodeRuntime.runMain(program, { disableErrorReporting: true });
else Effect.runFork(program);
