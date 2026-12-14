/// <reference types="node" />
// The regular lint pass enforces the project rules. This pass tracks the remaining migration by file and rule.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import process from "node:process";
import { Record, Result, Schema } from "effect";

const reportSchema = Schema.fromJsonString(
  Schema.Struct({
    number_of_files: Schema.Int,
    diagnostics: Schema.Array(
      Schema.Struct({
        filename: Schema.String,
        code: Schema.String,
        message: Schema.String,
        labels: Schema.Array(Schema.Struct({ span: Schema.Struct({ line: Schema.Int }) })),
      }),
    ),
  }),
);
const baseline = ".effect-baseline.json";
const limitsSchema = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Int.check(Schema.isGreaterThan(0))),
  { space: 2 },
);
const limits = Result.getOrThrow(Schema.decodeResult(limitsSchema)(readFileSync(baseline, "utf8")));
const lint = spawnSync("oxlint", ["--type-aware", "-c", ".oxlint-effect.json", "-f", "json", "."], {
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
  stdio: ["ignore", "pipe", "inherit"],
});
if (lint.error !== undefined) throw lint.error;
const report = Result.getOrThrow(Schema.decodeResult(reportSchema)(lint.stdout));
if (
  report.number_of_files === 0 ||
  (lint.status !== 0 && (lint.status !== 1 || report.diagnostics.length === 0))
) {
  throw new Error("Effect lint did not finish successfully");
}

const counts = new Map<string, number>();
let failed = false;
for (const { filename, code, message, labels } of report.diagnostics) {
  const file = filename.replaceAll("\\", "/");
  const rule =
    code === "eslint(no-restricted-properties)"
      ? "runtime-execution"
      : /^effecttsgo\((.+)\)$/u.exec(code)?.[1];
  if (rule === undefined) throw new Error(message);
  const key = `${file}#${rule}`;
  const count = (counts.get(key) ?? 0) + 1;
  counts.set(key, count);
  if (count > (limits[key] ?? 0)) {
    process.stderr.write(`${file}:${labels[0]?.span.line ?? 1} [${rule}] ${message}\n`);
    failed = true;
  }
}

// Only lower existing limits. Never accept new debt, even when pruning.
if (failed) process.exitCode = 1;
else if (process.argv.includes("--prune")) {
  const reduced: Record<string, number> = {};
  for (const key of Record.keys(limits)) {
    const count = counts.get(key);
    if (count !== undefined) reduced[key] = count;
  }
  writeFileSync(baseline, `${Result.getOrThrow(Schema.encodeResult(limitsSchema)(reduced))}\n`);
}
