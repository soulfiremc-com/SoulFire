from __future__ import annotations

import math
from collections.abc import Iterable

from connectrpc.code import Code
from effect_py import (
    Effect,
    EffectGen,
    Scope,
    acquire_release,
    add_finalizer,
    clock,
    fail,
    fn,
    gen,
    schedule,
    scoped,
    sync,
)
from effect_py.errors import catch_tag

from ._bot_generated import GeneratedSoulFireBot
from .actions import action_headers, require_action
from .bot_connect import BotServiceClient
from .bot_live_connect import BotLiveServiceClient
from .bot_live_pb2 import (
    AcquireBotControlRequest,
    BotActionResult,
    BotControlLease,
    BotEvent,
    BotEventFilter,
    CreativeItemStack,
    PathfindOptions,
    ReleaseBotControlRequest,
    RenewBotControlRequest,
    SetCreativeSlotRequest,
    WatchBotEventsRequest,
)
from .bot_pb2 import (
    BOT_DESIRED_STATE_RUNNING,
    BOT_DESIRED_STATE_STOPPED,
    DROP_ALL,
    DROP_ONE,
    SHIFT_LEFT_CLICK,
    BotStatus,
    RestartBotsRequest,
    SetBotsDesiredStateRequest,
)
from .camera import SoulFireCamera
from .chat_connect import ChatServiceClient
from .errors import (
    SoulFireOperationError,
    SoulFireRpcError,
    SoulFireTimeoutError,
    SoulFireValidationError,
    operation_error,
)
from .inventory_connect import InventoryServiceClient
from .inventory_pb2 import InventoryScope
from .pathfinding import SoulFirePathfinder
from .pathfinding_connect import PathfinderServiceClient
from .protocol import SoulFireProtocol
from .protocol_connect import BotProtocolServiceClient
from .recipe_connect import RecipeServiceClient
from .registry_connect import RegistryServiceClient
from .semantic import (
    SoulFireChat,
    SoulFireInventory,
    SoulFireRecipes,
    SoulFireRegistry,
    SoulFireWorld,
)
from .session import BotSession, BotSessionOptions, BotSessionState, empty_bot_session_state
from .streams import End, Stream
from .task_connect import BotTaskServiceClient
from .task_pb2 import CollectBlocksTaskResult
from .tasks import SoulFireTasks
from .transport import rpc, rpc_stream, validate
from .world_connect import WorldServiceClient


def default_event_filter() -> BotEventFilter:
    return BotEventFilter(
        include_state_deltas=True,
        include_chat=True,
        include_lifecycle=True,
        include_inventory=True,
        include_damage=True,
        include_resource_packs=True,
        include_titles=True,
    )


def _required_service[ServiceT](service: ServiceT | None, name: str) -> ServiceT:
    if service is None:
        raise RuntimeError(f"The {name} service is unavailable")
    return service


_require_action = require_action
_action_headers = action_headers


class SoulFireBot(GeneratedSoulFireBot):
    """One bot's lifecycle, actions, live state, and server tasks.

    Obtain this handle from :meth:`soulfire.SoulFire.create_bot`,
    :meth:`soulfire.SoulFireInstance.get_or_create_bot`, or
    :meth:`soulfire.SoulFireInstance.bot`. Direct construction requires RPC clients
    and is intended for transport integration.

    Use :meth:`connect` before reading :attr:`state`. The scope owns observation
    and stops a bot that this operation started. Task helpers return lazy Effects
    or Streams. A method call alone does not execute a bot operation.

    Actions report rejection through the Effect error channel. Use
    :attr:`tasks` for server jobs and :meth:`collect` for a collection workflow
    that waits for completion and cancels unfinished work on interruption.
    """

    def __init__(
        self,
        instance_id: str,
        bot_id: str,
        bot_client: BotServiceClient,
        live_client: BotLiveServiceClient,
        task_client: BotTaskServiceClient | None = None,
        pathfinder_client: PathfinderServiceClient | None = None,
        chat_client: ChatServiceClient | None = None,
        inventory_client: InventoryServiceClient | None = None,
        recipe_client: RecipeServiceClient | None = None,
        registry_client: RegistryServiceClient | None = None,
        world_client: WorldServiceClient | None = None,
        protocol_client: BotProtocolServiceClient | None = None,
    ) -> None:
        self.instance_id = instance_id
        self.id = bot_id
        self._bot_client = bot_client
        self._live_client = live_client
        self._task_client = task_client
        self._pathfinder_client = pathfinder_client
        self._chat_client = chat_client
        self._inventory_client = inventory_client
        self._recipe_client = recipe_client
        self._registry_client = registry_client
        self._world_client = world_client
        self._protocol_client = protocol_client
        self._control_token: str | None = None
        self._session: BotSession | None = None

    def _bot_service_client(self) -> BotServiceClient:
        return self._bot_client

    def _bot_live_service_client(self) -> BotLiveServiceClient:
        return self._live_client

    def _scope_value(self, source: str) -> str:
        return self.id if source == "bot_id" else self.instance_id

    def _control_headers(self, headers: dict[str, str] | None) -> dict[str, str] | None:
        return _action_headers(headers, self._control_token)

    @property
    def state(self) -> BotSessionState:
        """Latest state from the session attached by :meth:`connect`.

        Before connection or after scope cleanup, this property returns an empty
        state. It performs no network request. State can lag behind the server;
        use a session predicate to wait for a required update.
        """
        return self._session.state if self._session is not None else empty_bot_session_state()

    @fn("SoulFireBot.connect")
    def connect(
        self, *, ready_timeout: float = 30.0, timeout_ms: int | None = None
    ) -> EffectGen[None, SoulFireOperationError, Scope]:
        """Start the bot if necessary and wait for its initial player snapshot.

        An existing attached session makes this operation a no-op. Otherwise, it
        reads the bot's desired state, starts a stopped bot, and attaches observation.
        The scope closes observation and stops the bot only if this operation
        started it. A previously running bot keeps its running state.

        Args:
            ready_timeout: Positive, finite deadline in seconds for startup and the
                initial player snapshot. Defaults to 30.
            timeout_ms: Per-RPC timeout in milliseconds. This is separate from the
                overall readiness deadline.

        Returns:
            An Effect with no result value. Requires ``Scope``.

        Notes:
            An invalid deadline fails with ``SoulFireValidationError``. Readiness
            expiration fails with ``SoulFireTimeoutError``. RPC failures also use the
            Effect error channel. :meth:`start` alone does not attach observation.
        """
        if self._session is not None:
            return
        if not math.isfinite(ready_timeout) or ready_timeout <= 0:
            yield from fail(
                SoulFireValidationError("ready_timeout must be a positive finite number")
            )
        deadline = (yield from clock.now()) + ready_timeout

        def timeout[A](
            operation: Effect[A, SoulFireOperationError],
        ) -> Effect[A, SoulFireOperationError]:
            @gen
            def run() -> EffectGen[A, SoulFireOperationError]:
                remaining = deadline - (yield from clock.now())
                timed = operation.pipe(schedule.timeout(max(0.0, remaining)))

                def on_timeout(_: schedule.TimeoutException) -> Effect[A, SoulFireOperationError]:
                    return fail(
                        SoulFireTimeoutError(
                            "Timed out waiting for the bot's initial player snapshot"
                        )
                    )

                return (yield from catch_tag(schedule.TimeoutException)(on_timeout)(timed))

            return run

        current = yield from timeout(self.info(timeout_ms=timeout_ms))
        info = yield from acquire_release(
            sync(lambda: current),
            lambda info, _: (
                sync(lambda: None)
                if info.status.desired_state == BOT_DESIRED_STATE_RUNNING
                else self.stop()
                .pipe(
                    catch_tag(SoulFireRpcError)(
                        lambda error: (
                            sync(lambda: None) if error.code == Code.NOT_FOUND else fail(error)
                        )
                    )
                )
                .map(lambda _: None)
                .or_die()
            ),
        )
        if info.status.desired_state != BOT_DESIRED_STATE_RUNNING:
            yield from timeout(self.start(timeout_ms=timeout_ms))
        remaining = max(0.0, deadline - (yield from clock.now()))
        session = yield from self.observe(ready_timeout=remaining)
        yield from timeout(session.wait_for_state(lambda state: state.player is not None))
        self._session = session
        yield from add_finalizer(lambda _: sync(lambda: self._clear_session(session)))

    def _clear_session(self, session: BotSession) -> None:
        if self._session is session:
            self._session = None

    @fn("SoulFireBot.collect")
    def collect(
        self,
        target: str | Iterable[str],
        *,
        count: int = 1,
        search_radius: int = 32,
        avoid_submerged_targets: bool = False,
        require_line_of_sight: bool = False,
        options: PathfindOptions | None = None,
        timeout_ms: int | None = None,
    ) -> EffectGen[CollectBlocksTaskResult, SoulFireOperationError]:
        """Collect matching blocks and wait for the typed task result.

        This helper owns the collection task. On interruption or failure before task
        completion, scope cleanup requests cancellation of unfinished server work.
        For a task handle with explicit ownership, use
        :meth:`SoulFireTasks.collect_blocks` through :attr:`tasks`.

        Args:
            target: A block ID, block tag prefixed with ``#``, or iterable of selectors.
                For example, ``"minecraft:oak_log"`` or ``"#minecraft:logs"``.
            count: Number of blocks to collect. Defaults to 1.
            search_radius: Search distance in blocks. Defaults to 32, at most 64.
            avoid_submerged_targets: Skip targets covered by fluid up to the bot's height.
            require_line_of_sight: Restrict selection to visible blocks.
            options: Pathfinding configuration, or server defaults when omitted.
            timeout_ms: RPC timeout in milliseconds. This does not set a task deadline.

        Returns:
            An Effect that produces ``CollectBlocksTaskResult`` on completion.
            Non-successful task status fails through the Effect error channel.

        Examples:
            Inside an Effect workflow::

                result = yield from bot.collect("#minecraft:logs", count=16)
                yield from sync(lambda: print(result))
        """

        @gen
        def run() -> EffectGen[CollectBlocksTaskResult, SoulFireOperationError, Scope]:
            task = yield from acquire_release(
                self.tasks.collect_blocks(
                    target,
                    count=count,
                    search_radius=search_radius,
                    avoid_submerged_targets=avoid_submerged_targets,
                    require_line_of_sight=require_line_of_sight,
                    options=options,
                    timeout_ms=timeout_ms,
                ),
                lambda task, _: (
                    sync(lambda: None)
                    if task.terminal
                    else task.cancel().map(lambda _: None).or_die()
                ),
            )
            return (yield from task.result(timeout_ms=timeout_ms))

        return (yield from scoped(run))

    @property
    def tasks(self) -> SoulFireTasks:
        """Durable server jobs for this bot.

        Start methods return a task handle after acceptance. ``run_*`` methods
        return event streams with cancellation tied to the stream by default.
        """
        if self._task_client is None:
            raise RuntimeError("The bot task service is unavailable")
        return SoulFireTasks(
            self.instance_id,
            self.id,
            self._task_client,
            lambda headers: _action_headers(headers, self._control_token),
        )

    @property
    def pathfinder(self) -> SoulFirePathfinder:
        return SoulFirePathfinder(
            self.instance_id,
            self.id,
            _required_service(self._pathfinder_client, "pathfinder"),
            self.tasks,
        )

    @property
    def chat(self) -> SoulFireChat:
        return SoulFireChat(
            self.instance_id,
            self.id,
            _required_service(self._chat_client, "chat"),
            lambda headers: _action_headers(headers, self._control_token),
            lambda event_filter, timeout_ms: (
                self._session.events()
                if self._session is not None and timeout_ms is None
                else self.events(event_filter, timeout_ms=timeout_ms)
            ),
        )

    @property
    def inventory(self) -> SoulFireInventory:
        return SoulFireInventory(
            self.instance_id,
            self.id,
            _required_service(self._inventory_client, "inventory"),
            lambda headers: _action_headers(headers, self._control_token),
        )

    @property
    def recipes(self) -> SoulFireRecipes:
        return SoulFireRecipes(
            InventoryScope(instance_id=self.instance_id, bot_id=self.id),
            _required_service(self._recipe_client, "recipe"),
            self.tasks,
        )

    @property
    def registry(self) -> SoulFireRegistry:
        return SoulFireRegistry(
            self.instance_id, self.id, _required_service(self._registry_client, "registry")
        )

    @property
    def world(self) -> SoulFireWorld:
        return SoulFireWorld(
            self.instance_id, self.id, _required_service(self._world_client, "world")
        )

    @property
    def camera(self) -> SoulFireCamera:
        return SoulFireCamera(self.instance_id, self.id, self._bot_client)

    @property
    def protocol(self) -> SoulFireProtocol:
        return SoulFireProtocol(
            self.instance_id, self.id, _required_service(self._protocol_client, "protocol")
        )

    @fn("SoulFireBot.start")
    def start(
        self, *, timeout_ms: int | None = None
    ) -> EffectGen[BotStatus, SoulFireOperationError]:
        """Set the bot's desired state to running and return its status.

        This operation does not wait for a player snapshot, attach observation, or
        stop the bot at scope exit. Use :meth:`connect` for those lifecycle guarantees.
        ``timeout_ms`` controls the RPC timeout in milliseconds.
        """
        response = yield from rpc(
            "SoulFireBot.start",
            lambda: self._bot_client.set_bots_desired_state(
                SetBotsDesiredStateRequest(
                    instance_id=self.instance_id,
                    bot_ids=[self.id],
                    desired_state=BOT_DESIRED_STATE_RUNNING,
                ),
                timeout_ms=timeout_ms,
            ),
        )
        return (yield from validate(lambda: _required_status(response.bots, self.id)))

    @fn("SoulFireBot.stop")
    def stop(
        self, *, timeout_ms: int | None = None
    ) -> EffectGen[BotStatus, SoulFireOperationError]:
        """Set the bot's desired state to stopped and return its status.

        This is an explicit server state change. It does not remove the account or
        instance. ``timeout_ms`` controls the RPC timeout in milliseconds.
        """
        response = yield from rpc(
            "SoulFireBot.stop",
            lambda: self._bot_client.set_bots_desired_state(
                SetBotsDesiredStateRequest(
                    instance_id=self.instance_id,
                    bot_ids=[self.id],
                    desired_state=BOT_DESIRED_STATE_STOPPED,
                ),
                timeout_ms=timeout_ms,
            ),
        )
        return (yield from validate(lambda: _required_status(response.bots, self.id)))

    @fn("SoulFireBot.restart")
    def restart(
        self, *, timeout_ms: int | None = None
    ) -> EffectGen[BotStatus, SoulFireOperationError]:
        response = yield from rpc(
            "SoulFireBot.restart",
            lambda: self._bot_client.restart_bots(
                RestartBotsRequest(instance_id=self.instance_id, bot_ids=[self.id]),
                timeout_ms=timeout_ms,
            ),
        )
        return (yield from validate(lambda: _required_status(response.bots, self.id)))

    @fn("SoulFireBot.status")
    def status(
        self, *, timeout_ms: int | None = None
    ) -> EffectGen[BotStatus, SoulFireOperationError]:
        return (yield from self.info(timeout_ms=timeout_ms)).status

    @fn("SoulFireBot.wait_for_online")
    def wait_for_online(
        self, *, timeout_ms: int | None = None
    ) -> EffectGen[BotStatus, SoulFireOperationError]:
        """Wait for live state or a snapshot and return the latest bot status.

        This operation does not start the bot or attach a session to :attr:`state`.
        An event stream that ends before readiness fails through the Effect error
        channel. ``timeout_ms`` controls RPC timeout in milliseconds.
        """

        @gen
        def wait() -> EffectGen[BotStatus, SoulFireOperationError, Scope]:
            current = yield from self.info(timeout_ms=timeout_ms)
            latest_status = current.status
            if current.HasField("live_state"):
                return latest_status
            _cursor = yield from self.events(timeout_ms=timeout_ms).open
            while True:
                _item = yield from _cursor.next()
                if isinstance(_item, End):
                    break
                event = _item.value
                event_type = event.WhichOneof("event")
                if event_type == "status":
                    latest_status = event.status
                elif event_type == "snapshot":
                    return latest_status
            return (
                yield from fail(
                    operation_error(
                        "SoulFireBot.wait_for_online",
                        RuntimeError(f"Bot {self.id} event stream ended before it came online"),
                    )
                )
            )

        return (yield from scoped(wait))

    def events(
        self, event_filter: BotEventFilter | None = None, *, timeout_ms: int | None = None
    ) -> Stream[BotEvent, SoulFireOperationError]:
        """Observe filtered bot events through a lazy Stream.

        With no custom filter or timeout, an attached session supplies the events.
        Otherwise, consumption opens a separate RPC stream. The default filter
        includes state deltas, chat, lifecycle, inventory, damage, resource packs,
        and titles. Consuming events alone does not attach :attr:`state`.

        Args:
            event_filter: Explicit event selection, or the SDK default when omitted.
            timeout_ms: RPC timeout in milliseconds.

        Returns:
            A Stream that produces ``BotEvent`` values. Interruption closes the
            subscription; it does not stop the bot.
        """
        if self._session is not None and event_filter is None and timeout_ms is None:
            return self._session.events()
        return rpc_stream(
            "SoulFireBot.events",
            lambda: self._live_client.watch_bot_events(
                WatchBotEventsRequest(
                    instance_id=self.instance_id,
                    bot_id=self.id,
                    filter=event_filter or default_event_filter(),
                ),
                timeout_ms=timeout_ms,
            ),
        )

    @fn("SoulFireBot.observe")
    def observe(
        self,
        options: BotSessionOptions | None = None,
        *,
        timeout_ms: int | None = None,
        ready_timeout: float | None = None,
    ) -> EffectGen[BotSession, SoulFireOperationError, Scope]:
        """Open a scoped session that maintains state from bot events.

        With no custom options, reuse the session attached by :meth:`connect`, if
        present. Otherwise, return a separate session. The scope owns its
        subscription. This operation does not start a stopped bot or attach the
        new session to :attr:`state`; read the returned session's state instead.

        Args:
            options: Session filters, buffering, and resumption configuration.
            timeout_ms: RPC timeout in milliseconds.
            ready_timeout: Session readiness wait in seconds. ``None`` uses the
                session default.

        Returns:
            An Effect that produces ``BotSession``. Requires ``Scope``.
        """
        if self._session is not None and options is None:
            return self._session

        def stream(request: WatchBotEventsRequest) -> Stream[BotEvent, SoulFireOperationError]:
            request.instance_id = self.instance_id
            request.bot_id = self.id
            return rpc_stream(
                "SoulFireBot.observe",
                lambda: self._live_client.watch_bot_events(request, timeout_ms=timeout_ms),
            )

        return (yield from BotSession.open(stream, options, ready_timeout=ready_timeout))

    @fn("SoulFireBot.set_creative_slot")
    def set_creative_slot(
        self,
        slot: int,
        item_id: str | None = None,
        *,
        count: int = 1,
        timeout_ms: int | None = None,
    ) -> EffectGen[BotActionResult, SoulFireOperationError]:
        response = yield from rpc(
            "SoulFireBot.set_creative_slot",
            lambda: self._live_client.set_creative_slot(
                SetCreativeSlotRequest(
                    instance_id=self.instance_id,
                    bot_id=self.id,
                    slot=slot,
                    **{}
                    if item_id is None
                    else {"item": CreativeItemStack(item_id=item_id, count=count)},
                ),
                headers=_action_headers(None, self._control_token),
                timeout_ms=timeout_ms,
            ),
        )
        return (yield from validate(lambda: _require_action(response.result)))

    @fn("SoulFireBot.transfer_inventory_slot")
    def transfer_inventory_slot(
        self, slot: int, *, timeout_ms: int | None = None
    ) -> EffectGen[None, SoulFireOperationError]:
        yield from self.click_inventory(slot, SHIFT_LEFT_CLICK, timeout_ms=timeout_ms)

    @fn("SoulFireBot.drop_inventory_slot")
    def drop_inventory_slot(
        self, slot: int, *, all: bool = True, timeout_ms: int | None = None
    ) -> EffectGen[None, SoulFireOperationError]:
        yield from self.click_inventory(slot, DROP_ALL if all else DROP_ONE, timeout_ms=timeout_ms)

    @fn("SoulFireBot.move_inventory_stack")
    def move_inventory_stack(
        self, from_slot: int, to_slot: int, *, timeout_ms: int | None = None
    ) -> EffectGen[None, SoulFireOperationError]:
        yield from self.click_inventory(from_slot, timeout_ms=timeout_ms)
        yield from self.click_inventory(to_slot, timeout_ms=timeout_ms)
        state = yield from self.inventory_state(timeout_ms=timeout_ms)
        if state.HasField("carried_item") and state.carried_item.count > 0:
            yield from self.click_inventory(from_slot, timeout_ms=timeout_ms)

    def acquire_control(
        self, *, ttl_seconds: int = 30, timeout_ms: int | None = None
    ) -> Effect[SoulFireBotControlLease, SoulFireOperationError, Scope]:
        """Acquire exclusive action control and release it at scope exit.

        Action requests from this handle include the lease token. Renew the lease
        before expiry for longer workflows; renewal is not automatic.
        Acquiring another lease on the same handle fails while a token is active.

        Args:
            ttl_seconds: Lease lifetime in seconds. Defaults to 30.
            timeout_ms: RPC timeout in milliseconds.

        Returns:
            An Effect that produces a control lease. Requires ``Scope``.

        See Also:
            :meth:`SoulFireBotControlLease.renew` for manual renewal.
        """
        return acquire_release(
            self._acquire_control(ttl_seconds=ttl_seconds, timeout_ms=timeout_ms),
            lambda lease, _: lease.release(timeout_ms=timeout_ms).or_die(),
        )

    @fn("SoulFireBot.acquire_control")
    def _acquire_control(
        self, *, ttl_seconds: int = 30, timeout_ms: int | None = None
    ) -> EffectGen[SoulFireBotControlLease, SoulFireOperationError]:
        if self._control_token is not None:
            return (
                yield from fail(
                    operation_error(
                        "SoulFireBot.acquire_control",
                        RuntimeError(f"Bot {self.id} control is already leased by this client"),
                    )
                )
            )
        response = yield from rpc(
            "SoulFireBot.acquire_control",
            lambda: self._live_client.acquire_bot_control(
                AcquireBotControlRequest(
                    instance_id=self.instance_id, bot_id=self.id, ttl_seconds=ttl_seconds
                ),
                timeout_ms=timeout_ms,
            ),
        )
        if not response.HasField("lease"):
            return (
                yield from fail(
                    operation_error(
                        "SoulFireBot.acquire_control",
                        RuntimeError("SoulFire did not return the acquired control lease"),
                    )
                )
            )
        self._control_token = response.lease.token
        return SoulFireBotControlLease(self, response.lease)

    @fn("SoulFireBot.renew_control")
    def renew_control(
        self, lease: BotControlLease, ttl_seconds: int, timeout_ms: int | None
    ) -> EffectGen[BotControlLease, SoulFireOperationError]:
        response = yield from rpc(
            "SoulFireBot.renew_control",
            lambda: self._live_client.renew_bot_control(
                RenewBotControlRequest(
                    instance_id=self.instance_id,
                    bot_id=self.id,
                    token=lease.token,
                    ttl_seconds=ttl_seconds,
                ),
                timeout_ms=timeout_ms,
            ),
        )
        if not response.HasField("lease"):
            return (
                yield from fail(
                    operation_error(
                        "SoulFireBot.renew_control",
                        RuntimeError("SoulFire did not return the renewed control lease"),
                    )
                )
            )
        self._control_token = response.lease.token
        return response.lease

    @fn("SoulFireBot.release_control")
    def release_control(
        self, lease: BotControlLease, timeout_ms: int | None
    ) -> EffectGen[None, SoulFireOperationError]:
        yield from rpc(
            "SoulFireBot.release_control",
            lambda: self._live_client.release_bot_control(
                ReleaseBotControlRequest(
                    instance_id=self.instance_id, bot_id=self.id, token=lease.token
                ),
                timeout_ms=timeout_ms,
            ),
        )
        if self._control_token == lease.token:
            self._control_token = None


class SoulFireBotControlLease:
    """Exclusive action control with explicit renewal and scoped release.

    Obtain a lease from :meth:`SoulFireBot.acquire_control`. The scope releases
    it automatically. Call :meth:`renew` before expiry for long workflows.
    This object does not renew the lease in the background.
    """

    def __init__(self, bot: SoulFireBot, lease: BotControlLease) -> None:
        self._bot = bot
        self._lease: BotControlLease | None = lease

    @property
    def value(self) -> BotControlLease:
        if self._lease is None:
            raise RuntimeError("The bot control lease has been released")
        return self._lease

    @fn("SoulFireBotControlLease.renew")
    def renew(
        self, *, ttl_seconds: int = 30, timeout_ms: int | None = None
    ) -> EffectGen[BotControlLease, SoulFireOperationError]:
        """Extend the active lease and return the updated server lease.

        ``ttl_seconds`` is the new lifetime in seconds, defaulting to 30.
        A released or expired lease fails through the Effect error channel.
        ``timeout_ms`` controls RPC timeout in milliseconds.
        """
        self._lease = yield from self._bot.renew_control(
            (yield from validate(lambda: self.value)), ttl_seconds, timeout_ms
        )
        return self._lease

    @fn("SoulFireBotControlLease.release")
    def release(self, *, timeout_ms: int | None = None) -> EffectGen[None, SoulFireOperationError]:
        """Release the lease and clear this handle's action token.

        Repeated calls after a successful release do nothing. The owning scope
        calls this method automatically. ``timeout_ms`` controls RPC timeout in
        milliseconds.
        """
        if self._lease is None:
            return
        yield from self._bot.release_control(self._lease, timeout_ms)
        self._lease = None


def _required_status(statuses: Iterable[BotStatus], bot_id: str) -> BotStatus:
    for status in statuses:
        if status.profile_id == bot_id:
            return status
    raise RuntimeError(f"SoulFire did not return status for bot {bot_id}")
