package com.soulfiremc.sdk

import com.squareup.wire.Message
import com.squareup.wire.ProtoAdapter
import io.ktor.client.HttpClient
import io.ktor.client.request.header
import io.ktor.client.request.preparePost
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsChannel
import io.ktor.http.ContentType
import io.ktor.http.Headers
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.ByteArrayContent
import io.ktor.utils.io.ByteReadChannel
import io.ktor.utils.io.exhausted
import io.ktor.utils.io.readByte
import io.ktor.utils.io.readByteArray
import io.ktor.utils.io.readInt
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.withTimeout
import kotlin.time.Duration

private val GRPC_WEB = ContentType("application", "grpc-web+proto")
private const val TRAILER_FLAG = 0x80
private const val COMPRESSED_FLAG = 0x01

/**
 * Calls SoulFire RPCs with the gRPC-Web protocol, like the TypeScript and
 * Python SDKs. gRPC-Web works over HTTP/1.1 and in browsers, so it works on
 * every Kotlin target.
 */
internal class SoulFireRpc(
  private val http: HttpClient,
  baseUrl: String,
  private val token: suspend () -> String?,
  private val defaultTimeout: Duration?,
) {
  private val baseUrl = baseUrl.trimEnd('/')

  /** Sends one request and returns the one response message. */
  suspend fun <R : Any> unary(
    operation: String,
    path: String,
    request: Message<*, *>,
    response: ProtoAdapter<R>,
    headers: Map<String, String> = emptyMap(),
  ): R {
    val call: suspend () -> R = {
      execute(operation, path, request, headers, defaultTimeout) { body ->
        var message: R? = null
        val status = body.readAll { payload ->
          if (message != null) {
            throw SoulFireRpcException(operation, GrpcCode.UNIMPLEMENTED, "Expected one response message")
          }
          message = decode(operation, response, payload)
        }
        status.throwIfError(operation)
        message ?: throw SoulFireRpcException(operation, GrpcCode.UNIMPLEMENTED, "Missing response message")
      }
    }
    val timeout = defaultTimeout ?: return call()
    return try {
      withTimeout(timeout) { call() }
    } catch (exception: TimeoutCancellationException) {
      throw SoulFireRpcException(operation, GrpcCode.DEADLINE_EXCEEDED, "Timed out after $timeout", exception)
    }
  }

  /**
   * Sends one request and streams the response messages. The call starts when
   * the flow is collected, and cancelling the collector cancels the call. The
   * default timeout does not apply, since streams usually stay open.
   */
  fun <R : Any> stream(
    operation: String,
    path: String,
    request: Message<*, *>,
    response: ProtoAdapter<R>,
    headers: Map<String, String> = emptyMap(),
  ): Flow<R> =
    // Ktor runs the response block in its own context on some engines, so a
    // plain flow would emit from the wrong context. A channelFlow may send
    // from any context. Errors travel through the channel after the messages
    // before them, because a failing producer would cancel the channel and
    // drop messages the collector has not taken yet.
    channelFlow {
      try {
        execute(operation, path, request, headers, null) { body ->
          body.readAll { payload -> send(Result.success(decode(operation, response, payload))) }
            .throwIfError(operation)
        }
      } catch (exception: CancellationException) {
        throw exception
      } catch (exception: Exception) {
        send(Result.failure(exception))
      }
    }.map { it.getOrThrow() }

  private suspend fun <T> execute(
    operation: String,
    path: String,
    request: Message<*, *>,
    headers: Map<String, String>,
    timeout: Duration?,
    read: suspend (GrpcWebBody) -> T,
  ): T {
    val bearer = token()
    try {
      return http.preparePost("$baseUrl/$path") {
        header(HttpHeaders.Accept, GRPC_WEB.toString())
        header("X-Grpc-Web", "1")
        header("X-User-Agent", "soulfire-sdk-kotlin/$SDK_VERSION")
        if (timeout != null) {
          header("Grpc-Timeout", "${timeout.inWholeMilliseconds.coerceAtLeast(1)}m")
        }
        if (!bearer.isNullOrEmpty()) {
          header(HttpHeaders.Authorization, "Bearer $bearer")
        }
        headers.forEach { (name, value) -> header(name, value) }
        setBody(ByteArrayContent(frame(request.encode()), GRPC_WEB))
      }.execute { httpResponse ->
        headerStatus(httpResponse)?.throwIfError(operation)
        if (httpResponse.status != HttpStatusCode.OK) {
          throw SoulFireRpcException(operation, httpStatusCode(httpResponse.status), "HTTP ${httpResponse.status}")
        }
        read(GrpcWebBody(httpResponse.bodyAsChannel(), headerStatus(httpResponse)))
      }
    } catch (exception: CancellationException) {
      throw exception
    } catch (exception: SoulFireException) {
      throw exception
    } catch (exception: Exception) {
      throw SoulFireRpcException(operation, GrpcCode.UNAVAILABLE, exception.message ?: "Request failed", exception)
    }
  }
}

private fun <R : Any> decode(operation: String, adapter: ProtoAdapter<R>, payload: ByteArray): R =
  try {
    adapter.decode(payload)
  } catch (exception: Exception) {
    throw SoulFireRpcException(operation, GrpcCode.INTERNAL, "Could not decode the response: ${exception.message}", exception)
  }

internal class GrpcStatus(val code: GrpcCode, val message: String) {
  fun throwIfError(operation: String) {
    if (code != GrpcCode.OK) {
      throw SoulFireRpcException(operation, code, message)
    }
  }
}

/**
 * The frames of a gRPC-Web response body. Each frame has a flags byte, a
 * 4-byte big-endian length, and the payload. The last frame holds the trailers.
 */
internal class GrpcWebBody(private val channel: ByteReadChannel, private val headerStatus: GrpcStatus?) {
  /** Passes each message to [onMessage] and returns the status from the trailers. */
  suspend fun readAll(onMessage: suspend (ByteArray) -> Unit): GrpcStatus {
    while (!channel.exhausted()) {
      val flags = channel.readByte().toInt() and 0xFF
      val length = channel.readInt()
      val payload = channel.readByteArray(length)
      if (flags and TRAILER_FLAG != 0) {
        return parseStatus(parseTrailers(payload.decodeToString()))
          ?: GrpcStatus(GrpcCode.INTERNAL, "Trailers have no grpc-status")
      }
      if (flags and COMPRESSED_FLAG != 0) {
        return GrpcStatus(GrpcCode.INTERNAL, "The response is compressed, which the SDK did not ask for")
      }
      onMessage(payload)
    }
    // A trailers-only response puts the status in the headers instead.
    return headerStatus ?: GrpcStatus(GrpcCode.INTERNAL, "The response ended without trailers")
  }
}

internal fun frame(message: ByteArray): ByteArray {
  val framed = ByteArray(5 + message.size)
  val length = message.size
  framed[1] = (length ushr 24).toByte()
  framed[2] = (length ushr 16).toByte()
  framed[3] = (length ushr 8).toByte()
  framed[4] = length.toByte()
  message.copyInto(framed, 5)
  return framed
}

internal fun parseTrailers(text: String): Map<String, String> =
  text.split("\r\n").filter { it.isNotBlank() }.associate { line ->
    val separator = line.indexOf(':')
    if (separator < 0) {
      line.trim().lowercase() to ""
    } else {
      line.substring(0, separator).trim().lowercase() to line.substring(separator + 1).trim()
    }
  }

private fun parseStatus(values: Map<String, String>): GrpcStatus? {
  val code = values["grpc-status"]?.toIntOrNull() ?: return null
  return GrpcStatus(GrpcCode.of(code), percentDecode(values["grpc-message"].orEmpty()))
}

private fun headerStatus(response: HttpResponse): GrpcStatus? =
  parseStatus(headerMap(response.headers))

private fun headerMap(headers: Headers): Map<String, String> =
  listOf("grpc-status", "grpc-message").mapNotNull { name -> headers[name]?.let { name to it } }.toMap()

/** Decodes the percent-encoded UTF-8 of a grpc-message value. */
internal fun percentDecode(value: String): String {
  if ('%' !in value) {
    return value
  }
  val bytes = ArrayList<Byte>(value.length)
  var index = 0
  while (index < value.length) {
    val character = value[index]
    val hex = if (character == '%' && index + 2 < value.length) value.substring(index + 1, index + 3).toIntOrNull(16) else null
    if (hex != null) {
      bytes.add(hex.toByte())
      index += 3
    } else {
      character.toString().encodeToByteArray().forEach(bytes::add)
      index += 1
    }
  }
  return bytes.toByteArray().decodeToString()
}

/** Maps an HTTP status without a gRPC status, as the gRPC-Web spec says. */
private fun httpStatusCode(status: HttpStatusCode): GrpcCode =
  when (status.value) {
    400 -> GrpcCode.INTERNAL
    401 -> GrpcCode.UNAUTHENTICATED
    403 -> GrpcCode.PERMISSION_DENIED
    404 -> GrpcCode.UNIMPLEMENTED
    429, 502, 503, 504 -> GrpcCode.UNAVAILABLE
    else -> GrpcCode.UNKNOWN
  }
