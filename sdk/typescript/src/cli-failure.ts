import { ConnectError } from "@connectrpc/connect";
import { SoulFireConnectionError, SoulFireRpcError, rpcError } from "./errors.js";

/** Only known SDK fields are suitable for stderr. Neither upstream messages nor local paths are safe. */
export function formatSdkFailure(error: unknown): string {
  const cause = error instanceof SoulFireConnectionError ? error.cause : error;
  const rpc = cause instanceof ConnectError ? rpcError("connect", cause) : cause;
  if (!(rpc instanceof SoulFireRpcError))
    return error instanceof SoulFireConnectionError ? "connection failed" : "SDK operation failed";
  const requestId =
    rpc.requestId && /^[a-z0-9_-]{1,64}$/iu.test(rpc.requestId) ? rpc.requestId : "unavailable";
  return `RPC failed code=${rpc.code ?? "unknown"} retryable=${rpc.retryable} requestId=${requestId}`;
}
