// oxlint-disable-next-line effecttsgo/node-builtin-import -- this plain Node child stands in for the JVM; an Effect runtime would add its own signal handling to what the tests observe.
import { writeFileSync } from "node:fs";

const mode = process.argv[2];
process.stdout.write(`spawned:${process.pid}\n`);
if (mode === "fail") {
  process.exitCode = 23;
}
if (mode === "ready") {
  writeFileSync("secret-key.bin", Buffer.alloc(32, 1));
  process.stdout.write("Finished loading!\n");
}
if (mode === "stubborn") {
  // Like a JVM whose shutdown hooks hang: SIGTERM does not stop it.
  process.on("SIGTERM", () => {});
}
// oxlint-disable-next-line effecttsgo/global-timers -- this plain Node child stands in for the JVM; only a live timer keeps it running until a signal stops it, and closing stdin must not stop it or the guard tests would pass without the guard
if (mode !== "fail") setInterval(() => {}, 1000);
