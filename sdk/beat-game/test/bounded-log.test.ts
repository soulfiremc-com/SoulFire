import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect } from "effect";
import { afterEach, describe, expect, it } from "vitest";

import { BoundedLog } from "../smoke/bounded-log.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("BoundedLog", () => {
  it("serializes writes and retains only the configured generations", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "soulfire-log-"));
    temporaryDirectories.push(directory);
    const filename = path.join(directory, "events.ndjson");
    const values = Array.from({ length: 8 }, (_, index) => ({
      id: index + 1,
      payload: "fixed-width",
    }));
    const lines = values.map((value) => `${JSON.stringify(value)}\n`);
    const log = new BoundedLog(filename, {
      maximumBytes: Buffer.byteLength(lines[0] ?? "") * 2,
      files: 3,
    });

    await Effect.runPromise(
      Effect.forEach(lines, (line) => log.append(line), {
        concurrency: "unbounded",
        discard: true,
      }).pipe(Effect.andThen(log.flush), Effect.provide(NodeServices.layer)),
    );

    const retained = await Promise.all([
      readEntries(`${filename}.2`),
      readEntries(`${filename}.1`),
      readEntries(filename),
    ]);
    expect(retained.flat().map(({ id }) => id)).toStrictEqual([3, 4, 5, 6, 7, 8]);
  });

  it("bounds a single append larger than one generation", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "soulfire-log-"));
    temporaryDirectories.push(directory);
    const filename = path.join(directory, "minecraft.log");
    const log = new BoundedLog(filename, {
      maximumBytes: 4,
      files: 2,
    });

    await Effect.runPromise(
      log
        .append("abcdefghijkl")
        .pipe(Effect.andThen(log.flush), Effect.provide(NodeServices.layer)),
    );

    await expect(readFile(`${filename}.1`, "utf8")).resolves.toBe("efgh");
    await expect(readFile(filename, "utf8")).resolves.toBe("ijkl");
    await expect(stat(`${filename}.2`)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("BoundedLog failures", () => {
  it("keeps appending after a failed append", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "soulfire-log-"));
    temporaryDirectories.push(directory);
    const blocked = path.join(directory, "blocked");
    const filename = path.join(blocked, "events.ndjson");
    await writeFile(blocked, "not a directory");
    const log = new BoundedLog(filename, { maximumBytes: 64, files: 2 });

    const failed = await Effect.runPromise(
      log.append("lost\n").pipe(Effect.flip, Effect.provide(NodeServices.layer)),
    );
    expect(failed._tag).toBe("PlatformError");

    await rm(blocked);
    await Effect.runPromise(
      log.append("kept\n").pipe(Effect.andThen(log.flush), Effect.provide(NodeServices.layer)),
    );
    await expect(readFile(filename, "utf8")).resolves.toBe("kept\n");
  });
});

async function readEntries(filename: string): Promise<readonly { id: number }[]> {
  return (await readFile(filename, "utf8"))
    .trim()
    .split("\n")
    .map((line) => {
      const entry: unknown = JSON.parse(line);
      if (typeof entry !== "object" || entry === null || !("id" in entry)) {
        throw new Error(`Unexpected log line: ${line}`);
      }
      const { id } = entry;
      if (typeof id !== "number") {
        throw new TypeError(`Unexpected log id: ${line}`);
      }
      return { id };
    });
}
