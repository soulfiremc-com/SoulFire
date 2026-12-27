import { NodeServices } from "@effect/platform-node";
import { Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "bun:test";
import { effectTest } from "./effect-test.js";

const Report = Schema.fromJsonString(
  Schema.Struct({ diagnostics: Schema.Array(Schema.Struct({ code: Schema.String })) }),
);

/** Lints `source` with the Effect pass config and returns the sorted rule codes it reports. */
const lint = (source: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const root = path.join(import.meta.dirname, "..", "..", "..");
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "effect-native-" });
    const file = path.join(directory, "fixture.ts");
    yield* fs.writeFileString(file, source);
    const output = yield* spawner.string(
      ChildProcess.make(
        path.join(root, "node_modules", ".bin", "oxlint"),
        ["-c", path.join(root, ".oxlint-effect.json"), "--format", "json", file],
        { cwd: root },
      ),
    );
    const report = yield* Schema.decodeEffect(Report)(output);
    return report.diagnostics.map((diagnostic) => diagnostic.code).toSorted();
  });

effectTest(
  "the Effect pass checks control flow, body reads and exception reasons",
  () =>
    Effect.gen(function* () {
      const codes = yield* lint(
        [
          "export const body = Effect.promise(() => response.json());",
          "export const safe = Effect.tryPromise(() => response.text());",
          "// oxlint-disable-next-line effect-native/no-throw",
          "export function missingReason() { throw new Error(); }",
          "// oxlint-disable-next-line effect-native/no-throw -- Framework callback",
          "export function documented() { throw new Error(); }",
          "export function fail(): never {",
          '  throw new Error("boom");',
          "}",
          "export function attempt(run: () => void): void {",
          "  try {",
          "    run();",
          "  } catch {}",
          "}",
          'import { Effect as Task, Deferred as Gate, Stream as Feed } from "effect"; import { HttpClientRequest as Req } from "effect/http"; import { SecureRandom as RandomBytes } from "effect/crypto"; export const operators = [Promise["reject"], Promise["withResolvers"], Queue["offerUnsafe"], Queue["offerAllUnsafe"], Queue["shutdownUnsafe"], Queue["takeUnsafe"], Queue["flushUnsafe"], Queue["failCauseUnsafe"], Queue["endUnsafe"], RandomBytes["randomBytesUnsafe"], RandomBytes["uuidV4Unsafe"], Duration["fromInputUnsafe"], DateTime["setZoneNamedUnsafe"], DateTime["makeUnsafe"], DateTime["nowUnsafe"], DateTime["fromDateUnsafe"], DateTime["makeZonedUnsafe"], Gate["doneUnsafe"], Gate["makeUnsafe"], Semaphore["makeUnsafe"], Scope["makeUnsafe"], Latch["makeUnsafe"], Latch["openUnsafe"], Latch["closeUnsafe"], FiberMap["hasUnsafe"], FiberMap["getUnsafe"], Ref["makeUnsafe"], Ref["getUnsafe"], SynchronizedRef["makeUnsafe"], Scope["forkUnsafe"], Scope["closeUnsafe"], Deferred["isDoneUnsafe"], Queue["sizeUnsafe"], Queue["isFullUnsafe"], PubSub["publishUnsafe"], PubSub["sizeUnsafe"], DateTime["zoneMakeNamedUnsafe"], DateTime["isFutureUnsafe"], DateTime["isPastUnsafe"], Duration["divideUnsafe"], Duration["toNanosUnsafe"], SecureRandom["uuidV7Unsafe"], SecureRandom["ulidUnsafe"], AsyncResult.getOrThrow, FiberHandle["getUnsafe"], FiberHandle["setUnsafe"], FiberSet["addUnsafe"], FiberMap["setUnsafe"], PubSub["endUnsafe"], PubSub["isShutdownUnsafe"], PubSub["remainingUnsafe"], SubscriptionRef["getUnsafe"], Layer["makeMemoMapUnsafe"], Layer["forkMemoMapUnsafe"], Metric["snapshotUnsafe"], Effect["requestUnsafe"], fiber["pollUnsafe"], fiber["interruptUnsafe"], clock["currentTimeMillisUnsafe"], random["nextDoubleUnsafe"], reactivity["registerUnsafe"], signal.openUnsafe(), signal.closeUnsafe(), new Promise(resolve => resolve(1)), other.reject, other.makeUnsafe, Cause.makeDieReason, Sink.die, HttpBody.jsonUnsafe, Cookies.makeCookieUnsafe, Req["bodyJsonUnsafe"], HttpServerResponse.jsonUnsafe, other.jsonUnsafe, Task.ignoreCause, Feed.orDie, Feed["ignore"], Feed.ignoreCause, Layer.orDie, Channel.die, Channel.orDie, Channel.ignore, Channel.ignoreCause, Promise.all, Promise["any"], other.all, Gate.die, Gate["dieSync"], Feed["die"], Task.die, Effect["dieSync"], Exit["die"], Cause.die, other.die, Effect.ignore, Effect.orDie, Effect.forkDetach, Result.getOrThrow, Option["getOrThrowWith"], Promise.race, Promise.allSettled, other.ignore]; export const options = [{ throwOnError: true }, { throwOnError: false }, { throw: true }, { "throw": true }, { ["throw"]: true as const }];',
          "export const allowed = [{ throw: false }, { enabled: true }, { throw: dynamic }];",
          "export const chained = Promise.resolve(1).then(String);",
          "export const returned = (p: Promise<number>) => p.catch(String);",
          "export const cleanup = (p: Promise<number>) => p.finally(String);",
          "",
        ].join("\n"),
      );
      expect(codes).toEqual([
        "effect-native(no-cause-make-die-reason)",
        "effect-native(no-channel-die)",
        "effect-native(no-channel-ignore)",
        "effect-native(no-channel-ignore-cause)",
        "effect-native(no-channel-or-die)",
        "effect-native(no-clock-current-time-millis-unsafe)",
        "effect-native(no-date-time-from-date-unsafe)",
        "effect-native(no-date-time-is-future-unsafe)",
        "effect-native(no-date-time-is-past-unsafe)",
        "effect-native(no-date-time-make-unsafe)",
        "effect-native(no-date-time-make-zoned-unsafe)",
        "effect-native(no-date-time-now-unsafe)",
        "effect-native(no-date-time-set-zone-named-unsafe)",
        "effect-native(no-date-time-zone-make-named-unsafe)",
        "effect-native(no-deferred-done-unsafe)",
        "effect-native(no-deferred-is-done-unsafe)",
        "effect-native(no-deferred-make-unsafe)",
        "effect-native(no-detached-fork)",
        "effect-native(no-duration-divide-unsafe)",
        "effect-native(no-duration-from-input-unsafe)",
        "effect-native(no-duration-to-nanos-unsafe)",
        "effect-native(no-effect-deferred-die)",
        "effect-native(no-effect-deferred-die)",
        "effect-native(no-effect-die)",
        "effect-native(no-effect-die-sync)",
        "effect-native(no-effect-exit-die)",
        "effect-native(no-effect-exit-die)",
        "effect-native(no-effect-ignore)",
        "effect-native(no-effect-ignore-cause)",
        "effect-native(no-effect-or-die)",
        "effect-native(no-effect-request-unsafe)",
        "effect-native(no-effect-stream-die)",
        "effect-native(no-fallible-promise)",
        "effect-native(no-fiber-handle-get-unsafe)",
        "effect-native(no-fiber-handle-set-unsafe)",
        "effect-native(no-fiber-interrupt-unsafe)",
        "effect-native(no-fiber-map-get-unsafe)",
        "effect-native(no-fiber-map-has-unsafe)",
        "effect-native(no-fiber-map-set-unsafe)",
        "effect-native(no-fiber-poll-unsafe)",
        "effect-native(no-fiber-set-add-unsafe)",
        "effect-native(no-get-or-throw)",
        "effect-native(no-get-or-throw)",
        "effect-native(no-get-or-throw)",
        "effect-native(no-latch-close-unsafe)",
        "effect-native(no-latch-close-unsafe)",
        "effect-native(no-latch-make-unsafe)",
        "effect-native(no-latch-open-unsafe)",
        "effect-native(no-latch-open-unsafe)",
        "effect-native(no-layer-fork-memo-map-unsafe)",
        "effect-native(no-layer-make-memo-map-unsafe)",
        "effect-native(no-layer-or-die)",
        "effect-native(no-metric-snapshot-unsafe)",
        "effect-native(no-promise-all)",
        "effect-native(no-promise-all-settled)",
        "effect-native(no-promise-any)",
        "effect-native(no-promise-chain)",
        "effect-native(no-promise-chain)",
        "effect-native(no-promise-chain)",
        "effect-native(no-promise-race)",
        "effect-native(no-promise-reject)",
        "effect-native(no-promise-with-resolvers)",
        "effect-native(no-pub-sub-end-unsafe)",
        "effect-native(no-pub-sub-is-shutdown-unsafe)",
        "effect-native(no-pub-sub-publish-unsafe)",
        "effect-native(no-pub-sub-remaining-unsafe)",
        "effect-native(no-pub-sub-size-unsafe)",
        "effect-native(no-queue-end-unsafe)",
        "effect-native(no-queue-fail-cause-unsafe)",
        "effect-native(no-queue-flush-unsafe)",
        "effect-native(no-queue-is-full-unsafe)",
        "effect-native(no-queue-offer-all-unsafe)",
        "effect-native(no-queue-offer-unsafe)",
        "effect-native(no-queue-shutdown-unsafe)",
        "effect-native(no-queue-size-unsafe)",
        "effect-native(no-queue-take-unsafe)",
        "effect-native(no-random-next-double-unsafe)",
        "effect-native(no-reactivity-register-unsafe)",
        "effect-native(no-ref-get-unsafe)",
        "effect-native(no-ref-make-unsafe)",
        "effect-native(no-scope-close-unsafe)",
        "effect-native(no-scope-fork-unsafe)",
        "effect-native(no-scope-make-unsafe)",
        "effect-native(no-secure-random-bytes-unsafe)",
        "effect-native(no-secure-random-ulid-unsafe)",
        "effect-native(no-secure-random-uuid-v4-unsafe)",
        "effect-native(no-secure-random-uuid-v7-unsafe)",
        "effect-native(no-semaphore-make-unsafe)",
        "effect-native(no-sink-die)",
        "effect-native(no-stream-ignore)",
        "effect-native(no-stream-ignore-cause)",
        "effect-native(no-stream-or-die)",
        "effect-native(no-subscription-ref-get-unsafe)",
        "effect-native(no-synchronized-ref-make-unsafe)",
        "effect-native(no-throw)",
        "effect-native(no-throw-on-error)",
        "effect-native(no-throw-option)",
        "effect-native(no-throw-option)",
        "effect-native(no-throw-option)",
        "effect-native(no-try)",
        "effect-native(no-unsafe-body-json)",
        "effect-native(no-unsafe-cookie-encoding)",
        "effect-native(no-unsafe-request-json)",
        "effect-native(no-unsafe-response-json)",
        "effect-native(require-disable-reason)",
        "effecttsgo(new-promise)",
        "promise(avoid-new)",
      ]);
    }),
  { layer: NodeServices.layer, timeout: 30_000 },
);

effectTest(
  "the Effect pass accepts code without them",
  () =>
    Effect.gen(function* () {
      const shadowed = yield* lint(`import { Effect, Stream as Feed } from "effect";
function shadow(Effect) { return Effect.catch(handler); }
function hidden(Feed) { return Feed["catch"](handler); }
promise.then(handler);
promise["finally"](cleanup);`);
      expect(shadowed).toEqual([
        "effect-native(no-promise-chain)",
        "effect-native(no-promise-chain)",
        "effect-native(no-promise-chain)",
        "effect-native(no-promise-chain)",
      ]);
      const codes =
        yield* lint(`import { Effect, Stream, Effect as Task, Stream as Feed } from "effect";
import * as Flow from "effect/Stream";
Effect.catch(handler);
Stream["catch"](handler);
Task.catch(handler);
Feed.catch(handler);
Flow.catch(handler);`);
      expect(codes).toEqual([]);
    }),
  { layer: NodeServices.layer, timeout: 30_000 },
);
