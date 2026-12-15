import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect } from "bun:test";
import { effectTest } from "../../typescript/test/effect-test.js";

import {
  BeatGamePhase,
  BeatGameRunStatus,
  BeatGameTeamRole,
  InMemoryBeatGameCoordinator,
} from "../src/index.js";

describe("in-memory beat-game coordination", () => {
  effectTest("assigns deterministic roles and elects a fenced leader", () =>
    Effect.gen(function* () {
      const coordinator = new InMemoryBeatGameCoordinator();
      yield* coordinator.register({
        teamId: "team",
        instanceId: "instance",
        botId: "bot-b",
      });
      yield* coordinator.register({
        teamId: "team",
        instanceId: "instance",
        botId: "bot-a",
        requestedRole: BeatGameTeamRole.NETHER_RUNNER,
      });

      const first = yield* coordinator.snapshot("team");
      expect(first.leaderBotId).toBe("bot-a");
      expect(first.leaderFencingToken).toBe(1);
      expect(first.members.map(({ botId, role }) => ({ botId, role }))).toStrictEqual([
        { botId: "bot-a", role: BeatGameTeamRole.NETHER_RUNNER },
        { botId: "bot-b", role: BeatGameTeamRole.LEAD },
      ]);

      yield* coordinator.unregister("team", "bot-a");
      const second = yield* coordinator.snapshot("team");
      expect(second.leaderBotId).toBe("bot-b");
      expect(second.leaderFencingToken).toBe(2);
    }),
  );

  effectTest("aggregates each member's outstanding requirements", () =>
    Effect.gen(function* () {
      const coordinator = new InMemoryBeatGameCoordinator();
      for (const botId of ["bot-a", "bot-b"]) {
        yield* coordinator.register({
          teamId: "team",
          instanceId: "instance",
          botId,
        });
      }

      yield* coordinator.publishRequirement("team", "bot-a", "blaze-rods", 4);
      yield* coordinator.publishRequirement("team", "bot-b", "blaze-rods", 3);
      yield* coordinator.publishRequirement("team", "bot-b", "food", 8);

      expect((yield* coordinator.snapshot("team")).sharedRequirements).toStrictEqual({
        "blaze-rods": 7,
        food: 8,
      });
    }),
  );

  effectTest(
    "expires claims and issues a newer fencing token",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-01-01T00:00:00.000Z"));
        const coordinator = new InMemoryBeatGameCoordinator();
        for (const botId of ["bot-a", "bot-b"]) {
          yield* coordinator.register({
            teamId: "team",
            instanceId: "instance",
            botId,
          });
        }

        const first = yield* coordinator.claim({
          teamId: "team",
          runId: "run-a",
          botId: "bot-a",
          key: "fortress:1",
          purpose: "search",
          ttlMs: 1000,
        });
        expect(first).toBeDefined();
        const competingClaim = yield* coordinator.claim({
          teamId: "team",
          runId: "run-b",
          botId: "bot-b",
          key: "fortress:1",
          purpose: "search",
          ttlMs: 1000,
        });
        expect(competingClaim).toBeUndefined();

        yield* TestClock.setTime(Date.parse("2026-01-01T00:00:02.000Z"));
        const second = yield* coordinator.claim({
          teamId: "team",
          runId: "run-b",
          botId: "bot-b",
          key: "fortress:1",
          purpose: "search",
          ttlMs: 1000,
        });
        expect(second?.fencingToken).toBeGreaterThan(first?.fencingToken ?? 0);
      }),
    { testServices: true },
  );

  effectTest(
    "shares discoveries until their explicit expiry",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-01-01T00:00:00.000Z"));
        const coordinator = new InMemoryBeatGameCoordinator();
        yield* coordinator.register({
          teamId: "team",
          instanceId: "instance",
          botId: "bot-a",
        });
        yield* coordinator.publishDiscovery("team", {
          key: "portal:overworld:1",
          kind: "portal",
          botId: "bot-a",
          position: {
            x: 10,
            y: 64,
            z: 20,
            dimension: "minecraft:overworld",
          },
          observedAt: "2026-01-01T00:00:00.000Z",
          expiresAt: "2026-01-01T00:01:00.000Z",
          confidence: 0.9,
        });

        expect((yield* coordinator.snapshot("team")).discoveries).toHaveLength(1);

        yield* TestClock.setTime(Date.parse("2026-01-01T00:02:00.000Z"));
        expect((yield* coordinator.snapshot("team")).discoveries).toStrictEqual([]);
      }),
    { testServices: true },
  );

  effectTest("derives the shared objective from the furthest active phase", () =>
    Effect.gen(function* () {
      const coordinator = new InMemoryBeatGameCoordinator();
      for (const botId of ["bot-a", "bot-b"]) {
        yield* coordinator.register({
          teamId: "team",
          instanceId: "instance",
          botId,
        });
      }
      yield* coordinator.updateMember(
        "team",
        "bot-b",
        BeatGamePhase.LOCATE_STRONGHOLD,
        BeatGameRunStatus.RUNNING,
      );

      expect((yield* coordinator.snapshot("team")).objective).toBe("STRONGHOLD");
    }),
  );
});
