import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import { Console, Effect, FileSystem, Path, Schema } from "effect";
import { Digest } from "effect/crypto";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

const ParityMatrix = Schema.fromJsonString(
  Schema.Struct({
    source: Schema.Struct({
      headingCount: Schema.Int,
      headingSha256: Schema.String,
    }),
    rules: Schema.Array(
      Schema.Struct({
        status: Schema.String,
        exact: Schema.String.pipe(Schema.Array, Schema.optional),
        regex: Schema.optional(Schema.String),
      }),
    ),
  }),
);

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError is a class factory.
class ParityCheckFailed extends Schema.TaggedError<
  ParityCheckFailed,
  { readonly brand: unique symbol }
>()("ParityCheckFailed", { message: Schema.String }) {}

const quote = Schema.encodeEffect(Schema.fromJsonString(Schema.String));
const matrixUrl = new URL("../docs/mineflayer-parity.json", import.meta.url);

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const matrixPath = yield* path.fromFileUrl(matrixUrl);
  const matrixText = yield* fs.readFileString(matrixPath);
  const matrix = yield* Schema.decodeEffect(ParityMatrix)(matrixText);
  const response = yield* HttpClient.get(
    "https://raw.githubusercontent.com/PrismarineJS/mineflayer/master/docs/api.md",
  );

  if (response.status < 200 || response.status >= 300) {
    return yield* ParityCheckFailed.make({
      message: `Failed to fetch Mineflayer API reference: ${response.status}`,
    });
  }

  const source = yield* response.text;
  const headings = source
    .split(/\r?\n/u)
    .filter((line) => line.startsWith("#### "))
    .map((line) => line.slice(5));
  const canonicalHeadings = `${headings.join("\n")}\n`;
  const digest = yield* Digest.Digest;
  const headingSha256 = yield* digest.digestHex(
    Digest.sha256,
    new TextEncoder().encode(canonicalHeadings),
  );

  if (headings.length !== matrix.source.headingCount) {
    return yield* ParityCheckFailed.make({
      message: `Mineflayer heading count changed from ${matrix.source.headingCount} to ${headings.length}`,
    });
  }
  if (headingSha256 !== matrix.source.headingSha256) {
    return yield* ParityCheckFailed.make({
      message: `Mineflayer API headings changed: expected ${matrix.source.headingSha256}, received ${headingSha256}`,
    });
  }

  for (const heading of headings) {
    const matches = matrix.rules.filter((rule) => {
      if (rule.exact?.includes(heading)) {
        return true;
      }
      return rule.regex !== undefined && new RegExp(rule.regex, "u").test(heading);
    });
    const [firstMatch] = matches;
    if (firstMatch === undefined) {
      return yield* ParityCheckFailed.make({
        message: `No parity rule covers ${yield* quote(heading)}`,
      });
    }
    if (firstMatch.status === "native" && firstMatch.regex === ".*") {
      continue;
    }
    if (!matches.some((rule) => rule.status === firstMatch.status)) {
      return yield* ParityCheckFailed.make({
        message: `Invalid rule resolution for ${yield* quote(heading)}`,
      });
    }
  }

  yield* Console.log(
    `Validated ${headings.length} Mineflayer API headings against the SoulFire parity matrix.`,
  );
  return undefined;
});

NodeRuntime.runMain(
  program.pipe(
    Effect.provide([
      NodeFileSystem.layer,
      NodePath.layer,
      FetchHttpClient.layer,
      Digest.layerWebCrypto,
    ]),
  ),
);
