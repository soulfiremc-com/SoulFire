from __future__ import annotations

from collections.abc import Iterable

from effect_py import EffectGen, fn

from ._protocol_generated import GeneratedSoulFireProtocol
from .errors import SoulFireOperationError
from .protocol_connect import BotProtocolServiceClient
from .protocol_pb2 import (
    PacketDirection,
    RawPacketEvent,
    SendRawPacketRequest,
    SendRawPacketResponse,
    WatchPacketsRequest,
)
from .streams import Stream
from .transport import rpc, rpc_stream


class SoulFireProtocol(GeneratedSoulFireProtocol):
    """Advanced access to SoulFire's native Minecraft packet codec."""

    def __init__(self, instance_id: str, bot_id: str, client: BotProtocolServiceClient) -> None:
        self._instance_id = instance_id
        self._bot_id = bot_id
        self._client = client

    def _bot_protocol_service_client(self) -> BotProtocolServiceClient:
        return self._client

    def _scope_value(self, source: str) -> str:
        return self._bot_id if source == "bot_id" else self._instance_id

    def packets(
        self,
        *,
        directions: Iterable[PacketDirection] = (),
        names: Iterable[str] = (),
        include_encoded_packet: bool = False,
        maximum_encoded_bytes: int = 0,
        timeout_ms: int | None = None,
    ) -> Stream[RawPacketEvent, SoulFireOperationError]:
        return rpc_stream(
            "SoulFireProtocol.packets",
            lambda: self._client.watch_packets(
                WatchPacketsRequest(
                    instance_id=self._instance_id,
                    bot_id=self._bot_id,
                    directions=directions,
                    names=names,
                    include_encoded_packet=include_encoded_packet,
                    maximum_encoded_bytes=maximum_encoded_bytes,
                ),
                timeout_ms=timeout_ms,
            ),
        )

    @fn("SoulFireProtocol.send")
    def send(
        self,
        encoded_packet: bytes,
        *,
        expected_name: str | None = None,
        timeout_ms: int | None = None,
    ) -> EffectGen[SendRawPacketResponse, SoulFireOperationError]:
        return (
            yield from rpc(
                "SoulFireProtocol.send",
                lambda: self._client.send_raw_packet(
                    SendRawPacketRequest(
                        instance_id=self._instance_id,
                        bot_id=self._bot_id,
                        encoded_packet=encoded_packet,
                        **{} if expected_name is None else {"expected_name": expected_name},
                    ),
                    timeout_ms=timeout_ms,
                ),
            )
        )
