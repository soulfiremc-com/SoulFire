import { rpcStream } from "@soulfiremc/sdk";
import { PovService, PovInputEvent_Kind as Kind } from "@soulfiremc/sdk/generated/soulfire/pov_pb";
import { BotTaskStatus } from "@soulfiremc/sdk/generated/soulfire/task_pb";
import { Effect, Stream } from "effect";
import {
  cleanupAfterTest,
  randomUuid,
  encodeJson,
  BOT_NAME,
  CheckFailed,
  check,
  type E2ETest,
  eventually,
  placeBot,
  rcon,
  serverPosition,
  failCheck,
  call,
} from "../harness.ts";

const TAG = "sf_e2e_camera_handoff";
const rotation = rcon(`data get entity ${BOT_NAME} Rotation`).pipe(
  Effect.flatMap((text) => {
    const match = /\[(-?[\d.]+)f, (-?[\d.]+)f\]/u.exec(text);
    return match ? Effect.succeed(Number(match[1])) : failCheck(`Unexpected rotation: ${text}`);
  }),
);
const yawDelta = (a: number, b: number) => ((a - b + 540) % 360) - 180;

export default {
  name: "pov-camera-handoff",
  run: ({ bot, client }) =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* rcon("forceload add 3440 0 3487 15");
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* rcon(`gamemode creative ${BOT_NAME}`, { check: false });
            yield* placeBot(bot, { x: 0.5, y: 64, z: 0.5 }).pipe(cleanupAfterTest);
            yield* rcon(`kill @e[tag=${TAG}]`, { check: false });
            yield* rcon("fill 3440 63 0 3487 63 15 air", { check: false });
            yield* rcon("forceload remove 3440 0 3487 15", { check: false });
          }).pipe(cleanupAfterTest),
        );
        yield* rcon("fill 3440 63 0 3487 63 15 stone");
        yield* rcon(`gamemode creative ${BOT_NAME}`);
        for (const mode of [
          "sdk-look",
          "completed-attack",
          "cancelled-attack",
          "preempted-attack",
        ] as const) {
          yield* rcon(`kill @e[tag=${TAG}]`, { check: false });
          yield* Effect.sleep("500 millis");
          yield* placeBot(bot, { x: 3455.5, y: 64, z: 8.5 }, -90);
          let task;
          if (mode === "sdk-look") {
            yield* bot.look(-90, 0);
          } else {
            yield* rcon(
              `summon cow ${mode === "completed-attack" ? 3458.5 : mode === "preempted-attack" ? 3477.5 : 3466.5} 64 8.5 {Tags:["${TAG}"],NoAI:1b}`,
            );
            const target = yield* eventually(
              bot.world
                .queryEntities({
                  radius: 24,
                  selector: { entityTypes: ["minecraft:cow"], alive: true },
                })
                .pipe(
                  Effect.map((result) => result.entities[0]?.reference),
                  Effect.filterOrFail(
                    (reference) => reference !== undefined,
                    () => CheckFailed.make({ message: "The cow never became observable" }),
                  ),
                ),
              "5 seconds",
            );
            const attack = yield* bot.tasks.attackEntity(target, {
              maximumAttacks: 1,
              selectBestWeapon: false,
              restoreSelectedSlot: false,
            });
            yield* Effect.addFinalizer(() => attack.cancel("test cleanup").pipe(cleanupAfterTest));
            if (mode === "completed-attack") yield* attack.result({ call: { timeoutMs: 10_000 } });
            else {
              yield* eventually(
                serverPosition.pipe(
                  Effect.flatMap((p) =>
                    check(p.x > 3456.3, "The bot never began pursuing its target"),
                  ),
                ),
                "5 seconds",
              );
              if (mode === "cancelled-attack") {
                yield* attack.cancel("verify camera handoff");
                yield* attack.wait({ call: { timeoutMs: 5000 } });
              }
            }
            task = attack;
          }
          if (mode !== "preempted-attack") yield* Effect.sleep("700 millis");

          yield* Effect.gen(function* () {
            const pov = client.service(PovService);
            const sessionId = randomUuid();
            let sequence = 0n;
            const nextSequence = () => ++sequence;
            let done = false;
            yield* rpcStream("pov.watch", (signal) =>
              pov.watch(
                {
                  instanceId: bot.instanceId,
                  botId: bot.id,
                  sessionId,
                  width: 320,
                  height: 180,
                  maxFps: 15,
                },
                { signal, timeoutMs: 10_000 },
              ),
            ).pipe(
              Stream.runForEachWhile((frame) =>
                Effect.gen(function* () {
                  if (frame.screenOpen) return true;
                  const input = (
                    events: NonNullable<Parameters<typeof pov.input>[0]["events"]> = [],
                    captured = true,
                  ) =>
                    call((signal) =>
                      pov.input(
                        {
                          sessionId,
                          inputToken: frame.inputToken,
                          sequence: nextSequence(),
                          captured,
                          width: 320,
                          height: 180,
                          events,
                        },
                        { signal },
                      ),
                    );
                  yield* input();
                  yield* Effect.sleep(150);
                  const before = yield* rotation;
                  yield* input([{ kind: Kind.MOVE, relative: true, x: 240, y: 0 }]);
                  yield* Effect.sleep(400);
                  const moved = yield* rotation;
                  yield* input();
                  yield* Effect.sleep(350);
                  const retained = yield* rotation;
                  if (
                    Math.abs(yawDelta(moved, before)) < 10 ||
                    Math.abs(yawDelta(retained, moved)) > 1
                  ) {
                    const values = yield* encodeJson({ before, moved, retained });
                    return yield* failCheck(`${mode} overrode manual POV rotation: ${values}`);
                  }
                  yield* input([], false);
                  yield* input();
                  yield* input([{ kind: Kind.MOVE, relative: true, x: -120, y: 0 }]);
                  yield* Effect.sleep(400);
                  const recaptured = yield* rotation;
                  yield* check(
                    yawDelta(recaptured, retained) <= -5,
                    `${mode} restored old aiming after recapture`,
                  );
                  yield* input([], false);
                  done = true;
                  return false;
                }),
              ),
            );
            yield* check(done, "POV ended before camera input");
          }).pipe(Effect.mapError((error) => CheckFailed.make({ message: error.message })));
          if (mode === "preempted-attack" && task)
            yield* check(
              (yield* task.wait({ call: { timeoutMs: 5000 } })).status === BotTaskStatus.CANCELLED,
              "Capturing POV did not replace the active attack task",
            );
          yield* Effect.sleep("300 millis");
        }
      }),
    ),
} satisfies E2ETest;
