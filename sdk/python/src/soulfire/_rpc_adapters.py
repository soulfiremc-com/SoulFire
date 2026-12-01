"""Hand-written checks for generated RPC methods.

An RPC names a check when its response reports failure in a field instead of an
error status.
"""

from __future__ import annotations

from typing import Protocol

from .actions import require_action
from .bot_live_pb2 import BotActionResult


class SuccessResponse(Protocol):
    @property
    def success(self) -> bool: ...


def require_completed_action(result: BotActionResult) -> BotActionResult:
    return require_action(result)


def require_success(response: SuccessResponse, fallback: str) -> None:
    if not response.success:
        error: object = getattr(response, "error", "")
        raise RuntimeError(error if isinstance(error, str) and error else fallback)
