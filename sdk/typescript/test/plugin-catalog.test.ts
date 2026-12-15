import { create } from "@bufbuild/protobuf";
import { createRouterTransport } from "@connectrpc/connect";
import { Effect, Result } from "effect";
import { describe, expect } from "bun:test";
import { SoulFirePluginError, SoulFireValidationError } from "../src/errors.js";
import { examplePlugin } from "../src/example-plugin.js";
import { ExamplePluginService } from "../src/generated/soulfire/plugin/example/v1/example_pb.js";
import { PluginApiDescriptorSchema } from "../src/generated/soulfire/plugin_api_pb.js";
import {
  defineSoulFirePlugin,
  PluginCatalog,
  SoulFirePluginCompatibilityError,
  SoulFirePluginNotFoundError,
} from "../src/plugins.js";
import { effectTest } from "./effect-test.js";

const transport = createRouterTransport(() => {});
const descriptor = create(PluginApiDescriptorSchema, { pluginId: "example", apiMajorVersion: 1 });

describe("plugin catalog", () => {
  effectTest("validates the module ID before freezing the module", () =>
    Effect.gen(function* () {
      const blank = { ...examplePlugin, pluginId: "  " };
      const failure = yield* defineSoulFirePlugin(blank).pipe(Effect.fromResult, Effect.flip);
      expect(failure).toBeInstanceOf(SoulFireValidationError);
      expect(failure.message).toContain("non-empty pluginId");
      expect(Object.isFrozen(blank)).toBe(false);
      const module = yield* Effect.fromResult(defineSoulFirePlugin({ ...examplePlugin }));
      expect(Object.isFrozen(module)).toBe(true);
    }),
  );

  effectTest("reports missing plugins separately from missing services", () =>
    Effect.gen(function* () {
      const catalog = new PluginCatalog(transport, [descriptor]);
      const missing = yield* catalog
        .requireDescriptor("missing")
        .pipe(Effect.fromResult, Effect.flip);
      expect(missing).toBeInstanceOf(SoulFirePluginNotFoundError);
      expect(missing.pluginId).toBe("missing");
      const absent = yield* catalog
        .service("missing", ExamplePluginService)
        .pipe(Effect.fromResult, Effect.flip);
      expect(absent.cause).toBeInstanceOf(SoulFirePluginNotFoundError);
      const incompatible = yield* Effect.flip(catalog.require(examplePlugin));
      expect(incompatible.cause).toBeInstanceOf(SoulFirePluginCompatibilityError);
      const unsupported = yield* Effect.flip(
        catalog.require({ pluginId: "example", create: examplePlugin.create }),
      );
      expect(unsupported.cause).toBeInstanceOf(SoulFirePluginCompatibilityError);
      expect(unsupported.cause).toHaveProperty(
        "message",
        expect.stringContaining(ExamplePluginService.typeName),
      );
    }),
  );

  effectTest(
    "preserves factory failures and catches exceptions in third-party predicates and factories",
    () =>
      Effect.gen(function* () {
        const catalog = new PluginCatalog(transport, [descriptor]);
        const failure = new SoulFirePluginError({
          pluginId: "example",
          cause: "invalid configuration",
        });
        const broken = { pluginId: "example", create: () => Result.fail(failure) };
        const original = yield* Effect.flip(catalog.require(broken));
        expect(original).toBe(failure);
        const revoked = Proxy.revocable(examplePlugin.create, {});
        revoked.revoke();
        const creation = yield* Effect.flip(
          catalog.require({ pluginId: "example", create: revoked.proxy }),
        );
        expect(creation.cause).toBeInstanceOf(TypeError);
        const predicate = Proxy.revocable(() => true, {});
        predicate.revoke();
        const compatibility = yield* Effect.flip(
          catalog.require({ ...broken, isCompatible: predicate.proxy }),
        );
        expect(compatibility.cause).toBeInstanceOf(TypeError);
      }),
  );
});
