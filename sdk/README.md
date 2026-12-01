# SoulFire SDKs

SoulFire is a Minecraft bot platform. Its bots run Minecraft's own client code,
so they move and connect like real players. The SoulFire SDKs are the
TypeScript and Python libraries for building your own bot logic and
integrations.

Projects hold bots, configuration, scripts, files, access, and metadata.
The SDK and protocol keep their existing `instance` names for compatibility.
A project ID is the same ID used by `instanceId` and `instance_id`.

Both SDKs provide typed gRPC-Web clients for bots managed by a SoulFire server.

Scripts can create a ready offline bot by Minecraft server address and username.
Managed installation downloads Java and SoulFire automatically and reuses named
projects and accounts. The SDK can also connect to an existing SoulFire server. Projects provide permission and configuration boundaries, while each
configured account is controlled as an independent bot with its own persistent
desired state.

## Packages

- [`@soulfiremc/sdk`](./typescript/README.md), published on npm and JSR, for
  browsers and JavaScript runtimes with `fetch`
- [`soulfire`](./python/README.md) for Python applications using effect-py

TypeScript uses Effect 4; Python uses effect-py. Both packages expose lazy
operations, streams, and scoped cleanup. Both use gRPC-Web exclusively. They share the Protobuf definitions in
`proto/src/main/proto` and expose generated clients when the high-level bot API
does not cover an RPC.

The high-level clients support:

- Starting, stopping, and restarting one bot, explicit bot IDs, or a count
- Watching desired and runtime status as a server stream
- Sending chat, querying the world, interacting, managing inventory, and
  pathfinding
- Coordinating scripts through optional exclusive bot control leases
- Composing collect, follow, combat, eating, and building behaviors
- Getting or creating projects and bots by name, with offline accounts by default
- Provisioning Minecraft accounts and proxies
- Installing, restarting, stopping, and inspecting a local dedicated server

## Generate the bindings

Install the root Node dependencies and generate both language bindings:

```bash
bun install
bun run sdk:generate
```

Generation uses the checked-in `buf.gen.yaml`. Do not edit files marked as
generated.

### Task methods

The task methods of both SDKs, such as `farm` and `runFarm` in TypeScript or
`farm` and `run_farm` in Python, are generated. Their parameters, defaults,
bounds, and docs come from the `sdk_task` and `sdk_param` options on the task
messages in `proto/src/main/proto`. `sdk_options.proto` describes each option.

To add or change a task method, edit those options and run
`bun run sdk:generate`. The plugin in `scripts/protoc-gen-soulfire-sdk.ts` then
writes `sdk/typescript/src/tasks.generated.ts` and
`sdk/python/src/soulfire/_tasks_generated.py`. Both SDKs check the bounds
before they send a task.

When a parameter does not map to one field, the field names an adapter: a
hand-written function in `task-adapters.ts` and `_task_adapters.py`. These
files also hold validators for rules that span several fields. Write each
adapter in both languages.
