# SoulFire Kotlin SDK

A Kotlin Multiplatform client for SoulFire servers. It uses coroutines and
flows, and talks gRPC-Web, like the TypeScript and Python SDKs.

The SDK supports these targets:

- JVM
- JavaScript and Wasm, in browsers and Node.js
- Linux x64 and arm64
- Windows x64
- macOS arm64
- iOS arm64 and the iOS simulator on arm64

## Install

The package is `com.soulfiremc:sdk-kotlin`, published to the CodeMC repository:

```kotlin
repositories {
  maven("https://repo.codemc.org/repository/maven-releases/")
}

dependencies {
  implementation("com.soulfiremc:sdk-kotlin:2.11.0")
}
```

The SDK sends requests with Ktor. It uses the Java HTTP client on the JVM,
`fetch` in JavaScript and Wasm, Darwin on Apple platforms, WinHTTP on Windows,
and curl on Linux. A Linux program must link against libcurl. To use another
engine, pass your own `HttpClient` in `SoulFireOptions`.

## Use

```kotlin
import com.soulfiremc.sdk.SoulFireClient
import com.soulfiremc.sdk.SoulFireOptions
import com.soulfiremc.grpc.generated.BlockPosition
import com.soulfiremc.grpc.generated.PathfindGoal

suspend fun main() {
  val options = SoulFireOptions(baseUrl = "http://localhost:38765", token = System.getenv("SOULFIRE_TOKEN"))
  SoulFireClient.connect(options) { client ->
    val project = client.getOrCreateInstance("example", server = "localhost:25565")
    val bot = project.getOrCreateBot("Steve")
    bot.connected { bot ->
      bot.sendChat("Hello")
      val goal = PathfindGoal(block = PathfindGoal.BlockGoal(position = BlockPosition(x = 0, y = 64, z = 0)))
      bot.tasks.goTo(goal).result()
    }
  }
}
```

`connected` starts the bot if it is stopped, and stops it again when the block
ends. A bot that was already running keeps running.

Protocol messages are Kotlin classes that [Wire](https://square.github.io/wire/)
generates from the schema in `proto/src/main/proto`. They keep the schema's
field names, such as `instance_id`, and live in `com.soulfiremc.grpc.generated`.

### Errors

- A failed RPC throws `SoulFireRpcException`, with the gRPC status in `code`.
- A rejected bot action throws `SoulFireActionException`.
- A task that fails, is cancelled, or times out throws `SoulFireTaskException`
  from `result()`.
- A parameter outside its bounds throws `IllegalArgumentException` before the
  SDK sends the request.

### Cancellation

Cancelling a coroutine cancels its RPC. Collecting a `run` method's flow, such
as `runGoTo`, starts a task, and cancelling the collector cancels that task.
`SoulFireTask.wait()` and `result()` only observe a task. Call `cancel()` to
stop it.

### Control leases

`bot.withControl { ... }` gives the block exclusive control of the bot and
releases it afterward. Actions from the same `SoulFireBot` send the lease token.

## Develop

Most methods come from the `sdk_method` and `sdk_task` options in the schema.
`bun run sdk:generate` writes them to `src/generated`, which is checked in. Do
not edit those files. See [Generated methods](../README.md#generated-methods).

```bash
./gradlew :sdk-kotlin:jvmTest
```
