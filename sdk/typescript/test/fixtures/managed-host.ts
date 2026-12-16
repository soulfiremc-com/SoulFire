// A program that owns a managed server and dies while it waits for readiness.
// It prints the server's PID, then waits for the test to send it a signal.
import { NodeRuntime } from "@effect/platform-node";
import { Cause, Effect } from "effect";
import { installLocalServer } from "../../src/local-server.js";

const [runner, directory, jarPath, server, mode] = process.argv.slice(2);
const program = Effect.gen(function* () {
  if (
    directory === undefined ||
    jarPath === undefined ||
    server === undefined ||
    mode === undefined
  ) {
    return yield* new Cause.NoSuchElementError(
      "usage: managed-host <runner> <directory> <jar> <server> <mode>",
    );
  }
  return yield* Effect.scoped(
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
});
if (runner === "runMain") NodeRuntime.runMain(program, { disableErrorReporting: true });
// The guard tests need a host that runs the program without NodeRuntime.runMain, so nothing
// stops the server when the host dies.
// oxlint-disable-next-line eslint/no-restricted-properties -- this fixture is a host program whose runner under test is a bare Effect.runFork.
else Effect.runFork(program);
