// Hand-written checks for generated RPC methods. An RPC names a check when its
// response reports failure in a field instead of an error status.

export { requireCompletedAction } from "./actions.js";

export function requireSuccess(
  response: { success: boolean; error?: string | undefined },
  fallback: string,
): void {
  if (!response.success) {
    throw new Error(response.error ?? fallback);
  }
}
