# TypeScript SDK migration

## Connections and capabilities

`SoulFire.connect`, `SoulFire.install` and the connection layers return a `ConnectedSoulFireClient` after the SDK handshake. You can read its metadata and plugins directly.

If you use `SoulFire.unauthenticated`, the server, identity, capabilities, limits and plugins are undefined before the handshake. After login, use `client.isConnected()` to narrow the type or `yield* client.requireConnection()` to fail with `SoulFireStateError`.

`CapabilitySet.require` now returns an Effect. Yield it to enforce the minimum revision. Use `supports` for a synchronous boolean check.

```ts
const checkPluginRpc = Effect.gen(function* () {
  const ready = yield* client.requireConnection();
  yield* ready.capabilities.require("plugin.rpc.v1", 2);
});
```

## Instance and bot handles

Prefer `client.instance(instanceId).bot(botId)`. If you construct handles directly, pass one Connect transport. The SDK creates the service clients from it.

```ts
const instance = new SoulFireInstance(instanceId, transport);
const bot = new SoulFireBot(instanceId, botId, transport);
```

For tests, pass the transport from `createRouterTransport` in `@connectrpc/connect`. Register the services that the test calls.

## Scope cleanup

Use `SoulFire.scoped(workflow)` when the caller must handle cleanup failures. It waits for all finalizers and reports failures as `SoulFireOperationError` values. This covers stopping a bot that the SDK started, releasing a control lease and closing an inventory container.

Plain `Effect.scoped` logs these cleanup failures. It no longer ends the workflow with a defect. Explicit calls to `bot.stop()`, `lease.release()` and `container.close()` still return typed failures.

## Fetch cancellation

The Fetch adapter preserves the original error when you abort with an `Error`. If you abort with another value, the adapter rejects with a `FetchRejection` error. Its `cause` holds the original value. This applies both to the initial request and to reads from its response body.

## Control leases

After release, `lease.value` returns `undefined`. Check the value before you read the token. If you renew a released lease, the Effect fails with `SoulFireStateError`. Repeated releases still succeed.

## Selectors and behavior options

`itemSelector(input)` and `goals.any(nested)` now return a `Result`. Invalid resource IDs and empty composites fail with `TaskInputError`. Match on the result or use `yield* Effect.fromResult(itemSelector(input))` in a generator.

`repeat`, `retry`, `timeout`, `until` and `scopedLease` validate numeric options when their Effect runs. Handle `SoulFireBehaviorError` on the behavior. Invalid options fail before the action starts or the lease is acquired.

## Plugins

Regenerate TypeScript companions. The exported plugin is now the `Result` of `defineSoulFirePlugin`. Invalid definitions fail with `SoulFireValidationError`. Inside a generator, use `const module = yield* Effect.fromResult(plugin)` before calling `yield* client.plugins.require(module)` on a connected client.

`PluginCatalog.requireDescriptor` returns a `Result` that fails with `SoulFirePluginNotFoundError` when the descriptor is missing. Both `service` and the module factory `create` return a `Result` with `SoulFirePluginError` in the failure channel. The catalog's `require` method still returns an Effect.
