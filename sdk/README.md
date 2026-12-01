# SoulFire SDKs

SoulFire is a Minecraft bot platform. Its bots run Minecraft's own client code,
so they move and connect like real players. The SoulFire SDKs are the
TypeScript, Python, and Kotlin libraries for building your own bot logic and
integrations.

Projects hold bots, configuration, scripts, files, access, and metadata.
The SDK and protocol keep their existing `instance` names for compatibility.
A project ID is the same ID used by `instanceId` and `instance_id`.

The SDKs provide typed gRPC-Web clients for bots managed by a SoulFire server.

Scripts can create a ready offline bot by Minecraft server address and username.
Managed installation downloads Java and SoulFire automatically and reuses named
projects and accounts. The SDK can also connect to an existing SoulFire server. Projects provide permission and configuration boundaries, while each
configured account is controlled as an independent bot with its own persistent
desired state.

## Packages

- [`@soulfiremc/sdk`](./typescript/README.md), published on npm and JSR, for
  browsers and JavaScript runtimes with `fetch`
- [`soulfire`](./python/README.md) for Python applications using effect-py
- [`com.soulfiremc:sdk-kotlin`](./kotlin/README.md), a Kotlin Multiplatform
  library for the JVM, JavaScript, Wasm, and native targets

TypeScript uses Effect 4; Python uses effect-py. Both packages expose lazy
operations, streams, and scoped cleanup. Kotlin uses coroutines and flows. All
three use gRPC-Web exclusively. They share the Protobuf definitions in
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

Install the root Node dependencies and generate the language bindings:

```bash
bun install
bun run sdk:generate
```

Generation uses the checked-in `buf.gen.yaml`. Do not edit files marked as
generated.

### Generated methods

The SDKs generate most of the methods that wrap one RPC or start one task. The
plugin in `scripts/protoc-gen-soulfire-sdk.ts` reads options from the Protobuf
schema in `proto/src/main/proto`, and `sdk_options.proto` describes each
option. Run `bun run sdk:generate` after you change them.

Each SDK class with generated methods extends a generated base class, such as
`GeneratedSoulFireBot` in `sdk/typescript/src/bot.generated.ts` and
`sdk/python/src/soulfire/_bot_generated.py`, and
`sdk/kotlin/src/generated/kotlin/com/soulfiremc/sdk/GeneratedSoulFireBot.kt`.
The hand-written class supplies
the service clients, the bot and project IDs, and the control lease. It keeps
the methods that do more than one RPC call.

#### RPC methods

An `sdk_method` option on an RPC adds a method to a class, such as `admin` or
`bot`. It sets the method name in each language, the request fields that the
class fills in, and what the method returns. TypeScript methods take either the
request as an object or separate parameters, and Python methods take either a
request message or separate parameters, so each SDK keeps its own style. Kotlin
follows the TypeScript options and uses named arguments with defaults. An
RPC can name a check from `rpc-adapters.ts`, `_rpc_adapters.py`, and
`Adapters.kt`, which fails the method when the response reports an error.

#### Task methods

The task methods, such as `farm` and `runFarm` in TypeScript or `farm` and
`run_farm` in Python, come from the `sdk_task` and `sdk_param` options on the
task messages. These options set the parameters, defaults, bounds, and docs.
Every SDK checks the bounds before it sends a task.

When a parameter does not map to one field, the field names an adapter: a
hand-written function in `task-adapters.ts`, `_task_adapters.py`, and
`Adapters.kt`. These files also hold validators for rules that span several
fields. Write each adapter in every language, and give its parameter a
`kt_type` for Kotlin.
