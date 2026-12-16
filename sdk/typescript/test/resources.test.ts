import assert from "node:assert/strict";
import { Code, ConnectError, createClient, createRouterTransport } from "@connectrpc/connect";
import { Cause, Effect, Exit, FiberSet } from "effect";
import { describe, expect } from "bun:test";
import { effectTest } from "./effect-test.js";
import { SoulFire, SoulFireActionError } from "../src/index.js";
import { BotActionStatus, BotLiveService } from "../src/generated/soulfire/bot_live_pb.js";
import { InventoryService } from "../src/generated/soulfire/inventory_pb.js";
import { SoulFireInventory } from "../src/inventory.js";

describe("workflow resources", () => {
  effectTest("closes containers and control leases when their workflow fails", () =>
    Effect.gen(function* () {
      let released = 0;
      let closed = 0;
      const containerResponse = {
        container: { containerId: 42, revision: 1n },
      };
      const transport = createRouterTransport(({ service }) => {
        service(BotLiveService, {
          acquireBotControl() {
            return { lease: { token: "control-token" } };
          },
          releaseBotControl() {
            released += 1;
            return {};
          },
        });
        service(InventoryService, {
          openBlockContainer() {
            return containerResponse;
          },
          closeSemanticContainer() {
            closed += 1;
            return containerResponse;
          },
        });
      });
      const soulfire = yield* SoulFire.unauthenticated({
        baseUrl: "https://soulfire.example.com",
        transport,
      });
      const bot = soulfire.instance("instance").bot("bot");
      const inventory = new SoulFireInventory(
        "instance",
        "bot",
        createClient(InventoryService, transport),
        (options) => options,
      );
      const failure = new Error("workflow failed");
      const result = yield* Effect.gen(function* () {
        yield* bot.acquireControlScoped();
        const container = yield* inventory.openScoped({
          x: 0,
          y: 64,
          z: 0,
        });
        expect(container.closed).toBe(false);
        return yield* Effect.fail(failure);
      }).pipe(Effect.scoped, Effect.flip);
      expect(result).toBe(failure);
      expect(closed).toBe(1);
      expect(released).toBe(1);
      const lease = yield* bot.acquireControl();
      yield* lease.release();
      expect(released).toBe(2);
    }),
  );

  effectTest("combines container and control cleanup errors with the workflow failure", () =>
    Effect.gen(function* () {
      const run = yield* FiberSet.makeRuntimePromise();
      const transport = createRouterTransport(({ service }) => {
        service(BotLiveService, {
          acquireBotControl: () => ({ lease: { token: "control-token" } }),
          releaseBotControl: () => run(Effect.fail(new ConnectError("release", Code.Unavailable))),
        });
        service(InventoryService, {
          openBlockContainer: () => ({ container: { containerId: 42, revision: 1n } }),
          closeSemanticContainer: () =>
            run(Effect.fail(new ConnectError("close", Code.PermissionDenied))),
        });
      });
      const client = yield* SoulFire.unauthenticated({
        baseUrl: "https://soulfire.example.com",
        transport,
      });
      const bot = client.instance("instance").bot("bot");
      const inventory = new SoulFireInventory(
        "instance",
        "bot",
        createClient(InventoryService, transport),
        (options) => options,
      );
      const exit = yield* Effect.gen(function* () {
        yield* bot.acquireControlScoped();
        yield* inventory.openScoped({ x: 0, y: 64, z: 0 });
        return yield* Effect.fail("workflow failed");
      }).pipe(SoulFire.scoped, Effect.exit);
      assert.ok(Exit.isFailure(exit));
      expect(Cause.hasDies(exit.cause)).toBe(false);
      const failures = exit.cause.reasons.filter(Cause.isFailReason).map((reason) => reason.error);
      expect(failures).toMatchObject([
        "workflow failed",
        { _tag: "SoulFireRpcError", code: Code.PermissionDenied },
        { _tag: "SoulFireRpcError", code: Code.Unavailable },
      ]);
    }),
  );

  effectTest("puts rejected action results in the typed failure channel", () =>
    Effect.gen(function* () {
      const transport = createRouterTransport(({ service }) => {
        service(BotLiveService, {
          wake() {
            return {
              result: {
                status: BotActionStatus.FAILED,
                actionId: "wake",
                error: "could not wake",
              },
            };
          },
        });
      });
      const soulfire = yield* SoulFire.unauthenticated({
        baseUrl: "https://soulfire.example.com",
        transport,
      });
      const failure = yield* Effect.flip(soulfire.instance("instance").bot("bot").wake());
      expect(failure).toBeInstanceOf(SoulFireActionError);
    }),
  );
});
