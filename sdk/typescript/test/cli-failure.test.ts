import { expect, test } from "bun:test";
import { ConnectError, Code } from "@connectrpc/connect";
import { formatSdkFailure } from "../src/cli-failure.js";
import { SoulFireConnectionError, rpcError } from "../src/errors.js";

test("CLI failures retain retry and correlation data without upstream content", () => {
  const failure = new ConnectError(
    "private-marker",
    Code.Unavailable,
    new Headers({
      "x-soulfire-request-id": "request-42",
      "x-request-id": "private-marker",
      authorization: "Bearer private-marker",
    }),
  );
  const summary = formatSdkFailure(
    new SoulFireConnectionError({ cause: rpcError("private-marker", failure) }),
  );
  expect(summary).toBe("RPC failed code=14 retryable=true requestId=request-42");
  expect(
    formatSdkFailure(
      new ConnectError(
        "private-marker",
        Code.PermissionDenied,
        new Headers({ "x-request-id": "?token=private-marker" }),
      ),
    ),
  ).toBe("RPC failed code=7 retryable=false requestId=unavailable");
  expect(formatSdkFailure(new Error("private-marker"))).toBe("SDK operation failed");
});
