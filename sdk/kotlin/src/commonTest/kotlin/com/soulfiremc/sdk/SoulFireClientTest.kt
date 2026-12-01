package com.soulfiremc.sdk

import com.soulfiremc.grpc.generated.AcquireBotControlResponse
import com.soulfiremc.grpc.generated.BlockPosition
import com.soulfiremc.grpc.generated.BotActionResult
import com.soulfiremc.grpc.generated.BotActionStatus
import com.soulfiremc.grpc.generated.BotControlLease
import com.soulfiremc.grpc.generated.BotInfoRequest
import com.soulfiremc.grpc.generated.BotInfoResponse
import com.soulfiremc.grpc.generated.BotInventoryClickRequest
import com.soulfiremc.grpc.generated.BotInventoryClickResponse
import com.soulfiremc.grpc.generated.BotStatus
import com.soulfiremc.grpc.generated.BotTask
import com.soulfiremc.grpc.generated.BotTaskDisconnectPolicy
import com.soulfiremc.grpc.generated.BotTaskEvent
import com.soulfiremc.grpc.generated.BotTaskStatus
import com.soulfiremc.grpc.generated.ClickType
import com.soulfiremc.grpc.generated.DigBlockRequest
import com.soulfiremc.grpc.generated.DigBlockResponse
import com.soulfiremc.grpc.generated.GoToTask
import com.soulfiremc.grpc.generated.GoToTaskResult
import com.soulfiremc.grpc.generated.PathfindGoal
import com.soulfiremc.grpc.generated.ReleaseBotControlRequest
import com.soulfiremc.grpc.generated.ReleaseBotControlResponse
import com.soulfiremc.grpc.generated.SdkApiVersion
import com.soulfiremc.grpc.generated.SdkCapability
import com.soulfiremc.grpc.generated.SdkHandshakeRequest
import com.soulfiremc.grpc.generated.SdkHandshakeResponse
import com.soulfiremc.grpc.generated.SdkIdentity
import com.soulfiremc.grpc.generated.StartBotTaskRequest
import com.soulfiremc.grpc.generated.WorldPosition
import com.squareup.wire.AnyMessage
import com.squareup.wire.Message
import com.squareup.wire.ProtoAdapter
import io.ktor.client.HttpClient
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockRequestHandleScope
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.client.request.HttpResponseData
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.OutgoingContent
import io.ktor.http.headersOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

private const val INSTANCE_ID = "00000000-0000-0000-0000-000000000001"
private const val BOT_ID = "00000000-0000-0000-0000-000000000002"

/** A request that the fake server received. */
private class Received(val path: String, val headers: Map<String, String>, val body: ByteArray) {
  fun <T : Any> message(adapter: ProtoAdapter<T>): T = adapter.decode(body.copyOfRange(5, body.size))
}

private fun frame(flags: Int, payload: ByteArray): ByteArray {
  val framed = frame(payload)
  framed[0] = flags.toByte()
  return framed
}

/** A gRPC-Web response body: the messages, then trailers with [status]. */
private fun grpcWebBody(vararg messages: Message<*, *>, status: Int = 0, detail: String = ""): ByteArray {
  val trailers = "grpc-status: $status\r\ngrpc-message: $detail\r\n".encodeToByteArray()
  return messages.fold(ByteArray(0)) { body, message -> body + frame(0, message.encode()) } + frame(0x80, trailers)
}

private fun MockRequestHandleScope.grpcWeb(body: ByteArray): HttpResponseData =
  respond(body, HttpStatusCode.OK, headersOf("Content-Type", "application/grpc-web+proto"))

/** A client whose requests go to [handler], with the requests it received. */
private class FakeServer(handler: suspend MockRequestHandleScope.(Received) -> HttpResponseData) {
  val requests = mutableListOf<Received>()
  val client =
    SoulFireClient.unauthenticated(
      SoulFireOptions(
        baseUrl = "http://soulfire.test/",
        token = "secret",
        httpClient =
          HttpClient(
            MockEngine { request ->
              val received = received(request)
              requests += received
              handler(received)
            },
          ),
      ),
    )

  private suspend fun received(request: HttpRequestData): Received {
    val body = (request.body as OutgoingContent.ByteArrayContent).bytes()
    val headers = request.headers.entries().associate { (name, values) -> name.lowercase() to values.single() }
    return Received(request.url.encodedPath, headers + ("content-type" to request.body.contentType.toString()), body)
  }
}

class SoulFireClientTest {
  @Test
  fun unaryCallSendsGrpcWebRequestAndDecodesResponse() = runTest {
    val server = FakeServer { grpcWeb(grpcWebBody(BotInfoResponse(status = BotStatus(profile_id = BOT_ID)))) }

    val info = server.client.instance(INSTANCE_ID).bot(BOT_ID).info()

    assertEquals(BOT_ID, info.status?.profile_id)
    val request = server.requests.single()
    assertEquals("/soulfire.v1.BotService/GetBotInfo", request.path)
    assertEquals("application/grpc-web+proto", request.headers["content-type"])
    assertEquals("1", request.headers["x-grpc-web"])
    assertEquals("Bearer secret", request.headers["authorization"])
    assertEquals(BotInfoRequest(instance_id = INSTANCE_ID, bot_id = BOT_ID), request.message(BotInfoRequest.ADAPTER))
  }

  @Test
  fun errorTrailersThrowRpcException() = runTest {
    val server = FakeServer { grpcWeb(grpcWebBody(status = 5, detail = "Bot%20not%20found")) }

    val exception = assertFailsWith<SoulFireRpcException> { server.client.instance(INSTANCE_ID).bot(BOT_ID).info() }

    assertEquals(GrpcCode.NOT_FOUND, exception.code)
    assertEquals("Bot not found", exception.detail)
    assertEquals("SoulFireBot.info", exception.operation)
  }

  @Test
  fun trailersOnlyResponseUsesHeaderStatus() = runTest {
    val server =
      FakeServer {
        respond(ByteArray(0), HttpStatusCode.OK, headersOf("grpc-status" to listOf("7"), "grpc-message" to listOf("denied")))
      }

    val exception = assertFailsWith<SoulFireRpcException> { server.client.instance(INSTANCE_ID).bot(BOT_ID).info() }

    assertEquals(GrpcCode.PERMISSION_DENIED, exception.code)
    assertEquals("denied", exception.detail)
  }

  @Test
  fun httpErrorWithoutGrpcStatusMapsToGrpcCode() = runTest {
    val server = FakeServer { respond(ByteArray(0), HttpStatusCode.Unauthorized) }

    val exception = assertFailsWith<SoulFireRpcException> { server.client.instance(INSTANCE_ID).bot(BOT_ID).info() }

    assertEquals(GrpcCode.UNAUTHENTICATED, exception.code)
  }

  @Test
  fun handshakeReadsServerMetadata() = runTest {
    val response =
      SdkHandshakeResponse(
        server_id = "server",
        soulfire_version = "2.11.0",
        api_version = SdkApiVersion(major = 1),
        capabilities = listOf(SdkCapability(id = "instance.provisioning.v1", revision = 2)),
        identity = SdkIdentity(username = "admin"),
      )
    val requests = mutableListOf<Received>()
    val options =
      SoulFireOptions(
        baseUrl = "http://soulfire.test",
        requiredCapabilities = listOf("bot.events.v1"),
        httpClient =
          HttpClient(
            MockEngine { request ->
              requests += Received(request.url.encodedPath, emptyMap(), (request.body as OutgoingContent.ByteArrayContent).bytes())
              grpcWeb(grpcWebBody(response))
            },
          ),
      )

    SoulFireClient.connect(options) { client ->
      assertEquals("2.11.0", client.server.version)
      assertEquals("admin", client.identity.username)
      assertTrue(client.capabilities.supports("instance.provisioning.v1", minimumRevision = 2))
      assertNull(client.capabilities.revision("bot.events.v1"))
    }

    val request = requests.single().message(SdkHandshakeRequest.ADAPTER)
    assertEquals("soulfire-sdk-kotlin", request.sdk_name)
    assertEquals(listOf("bot.events.v1"), request.required_capabilities)
  }

  @Test
  fun controlLeaseTokenIsSentWithActionsUntilReleased() = runTest {
    val server =
      FakeServer { request ->
        when (request.path.substringAfterLast('/')) {
          "AcquireBotControl" -> grpcWeb(grpcWebBody(AcquireBotControlResponse(lease = BotControlLease(token = "lease"))))
          "ReleaseBotControl" -> grpcWeb(grpcWebBody(ReleaseBotControlResponse()))
          else -> grpcWeb(grpcWebBody(BotInventoryClickResponse(success = true)))
        }
      }
    val bot = server.client.instance(INSTANCE_ID).bot(BOT_ID)

    bot.withControl { bot.clickInventory(slot = 3, clickType = ClickType.RIGHT_CLICK) }
    bot.clickInventory(slot = 4)

    val (_, leased, release, unleased) = server.requests
    assertEquals("lease", leased.headers["x-soulfire-control-token"])
    assertEquals(
      BotInventoryClickRequest(instance_id = INSTANCE_ID, bot_id = BOT_ID, slot = 3, click_type = ClickType.RIGHT_CLICK),
      leased.message(BotInventoryClickRequest.ADAPTER),
    )
    assertEquals("lease", release.message(ReleaseBotControlRequest.ADAPTER).token)
    assertNull(unleased.headers["x-soulfire-control-token"])
  }

  @Test
  fun failedChecksThrow() = runTest {
    val server =
      FakeServer { request ->
        when (request.path.substringAfterLast('/')) {
          "DigBlock" ->
            grpcWeb(
              grpcWebBody(
                DigBlockResponse(result = BotActionResult(status = BotActionStatus.BOT_ACTION_STATUS_FAILED, error = "Too far away")),
              ),
            )
          else -> grpcWeb(grpcWebBody(BotInventoryClickResponse(success = false, error = "Slot is locked")))
        }
      }
    val bot = server.client.instance(INSTANCE_ID).bot(BOT_ID)

    val click = assertFailsWith<SoulFireException> { bot.clickInventory(slot = 1) }
    val dig = assertFailsWith<SoulFireActionException> { bot.digBlock(DigBlockRequest()) }

    assertEquals("Slot is locked", click.message)
    assertEquals("Too far away", dig.message)
  }

  @Test
  fun taskMethodsCheckParametersBeforeSending() = runTest {
    val server = FakeServer { error("No request expected") }
    val tasks = server.client.instance(INSTANCE_ID).bot(BOT_ID).tasks

    val distance = assertFailsWith<IllegalArgumentException> { tasks.followEntity(entityReference(7), distance = -1.0) }
    val selectors = assertFailsWith<IllegalArgumentException> { tasks.collectBlocks() }
    val target = assertFailsWith<IllegalArgumentException> { tasks.attackEntity(entityReference(0)) }
    val explore = assertFailsWith<IllegalArgumentException> { tasks.explore(radius = 4_000, waypointSpacing = 16) }

    assertEquals("distance must be finite and greater than 0", distance.message)
    assertEquals("blockIds or tags must contain at least one selector", selectors.message)
    assertEquals("target networkId must be positive", target.message)
    assertEquals("radius must span at most 32 waypoint intervals", explore.message)
    assertTrue(server.requests.isEmpty())
  }

  @Test
  fun startedTaskReturnsTypedResult() = runTest {
    val goal = PathfindGoal(block = PathfindGoal.BlockGoal(position = BlockPosition(x = 1, y = 64, z = 2)))
    val completed =
      BotTask(
        task_id = "task",
        status = BotTaskStatus.BOT_TASK_STATUS_COMPLETED,
        result = AnyMessage.pack(GoToTaskResult(final_position = WorldPosition(x = 1.5, y = 64.0, z = 2.5))),
      )
    val server = FakeServer { grpcWeb(grpcWebBody(completed)) }

    val task = server.client.instance(INSTANCE_ID).bot(BOT_ID).tasks.goTo(goal)

    assertEquals(GoToTaskResult(final_position = WorldPosition(x = 1.5, y = 64.0, z = 2.5)), task.result())
    val request = server.requests.single().message(StartBotTaskRequest.ADAPTER)
    assertEquals(GoToTask(goal = goal), request.input?.unpack(GoToTask.ADAPTER))
    assertEquals(BotTaskDisconnectPolicy.BOT_TASK_DISCONNECT_POLICY_UNSPECIFIED, request.disconnect_policy)
  }

  @Test
  fun failedTaskThrowsTaskException() = runTest {
    val failed = BotTask(task_id = "task", status = BotTaskStatus.BOT_TASK_STATUS_FAILED)
    val server = FakeServer { grpcWeb(grpcWebBody(failed)) }

    val task = server.client.instance(INSTANCE_ID).bot(BOT_ID).tasks.goTo(PathfindGoal())

    assertEquals(failed, assertFailsWith<SoulFireTaskException> { task.result() }.task)
  }

  @Test
  fun runStreamsEventsAndCancelsWithCall() = runTest {
    val events =
      listOf(
        BotTaskEvent(sequence = 1, task = BotTask(status = BotTaskStatus.BOT_TASK_STATUS_RUNNING)),
        BotTaskEvent(sequence = 2, task = BotTask(status = BotTaskStatus.BOT_TASK_STATUS_COMPLETED)),
      )
    val server = FakeServer { grpcWeb(grpcWebBody(*events.toTypedArray())) }

    val received = server.client.instance(INSTANCE_ID).bot(BOT_ID).tasks.runGoTo(PathfindGoal()).toList()

    assertEquals(events, received)
    val request = server.requests.single()
    assertEquals("/soulfire.v1.BotTaskService/RunBotTask", request.path)
    assertEquals(
      BotTaskDisconnectPolicy.BOT_TASK_DISCONNECT_POLICY_CANCEL_WITH_CALL,
      request.message(StartBotTaskRequest.ADAPTER).disconnect_policy,
    )
  }

  @Test
  fun streamErrorAfterMessagesThrows() = runTest {
    val event = BotTaskEvent(sequence = 1)
    val server = FakeServer { grpcWeb(grpcWebBody(event, status = 14, detail = "gone")) }
    val received = mutableListOf<BotTaskEvent>()

    val exception =
      assertFailsWith<SoulFireRpcException> {
        server.client.instance(INSTANCE_ID).bot(BOT_ID).tasks.runGoTo(PathfindGoal()).collect { received += it }
      }

    assertEquals(listOf(event), received)
    assertEquals(GrpcCode.UNAVAILABLE, exception.code)
  }
}
