from __future__ import annotations

from collections.abc import Callable, Iterable
from datetime import UTC, datetime
from typing import NotRequired, TypedDict

from effect_py import EffectGen, fail, fn, sync
from google.protobuf.any_pb2 import Any as AnyMessage
from google.protobuf.message import Message

from ._task_adapters import AttackEntityTarget as AttackEntityTarget
from ._task_adapters import ContainerTransferSpec as ContainerTransferSpec
from ._task_adapters import EntityTargetLike as EntityTargetLike
from ._task_adapters import FollowEntityTarget as FollowEntityTarget
from ._task_adapters import LoadoutRequirementSpec as LoadoutRequirementSpec
from ._task_adapters import SchematicBlock as SchematicBlock
from ._tasks_generated import GeneratedSoulFireTasks
from .bot_live_pb2 import PathfindOptions
from .common_pb2 import BlockPosition
from .errors import SoulFireOperationError, SoulFireTaskError, operation_error
from .streams import Stream
from .task_connect import BotTaskServiceClient
from .task_pb2 import (
    BOT_TASK_CONFLICT_POLICY_UNSPECIFIED,
    BOT_TASK_DISCONNECT_POLICY_CANCEL_WITH_CALL,
    BOT_TASK_DISCONNECT_POLICY_UNSPECIFIED,
    BOT_TASK_PRIORITY_UNSPECIFIED,
    BOT_TASK_RECONNECT_POLICY_UNSPECIFIED,
    BOT_TASK_STATUS_CANCELLED,
    BOT_TASK_STATUS_COMPLETED,
    BOT_TASK_STATUS_FAILED,
    BOT_TASK_STATUS_TIMED_OUT,
    BotTask,
    BotTaskConflictPolicy,
    BotTaskDisconnectPolicy,
    BotTaskEvent,
    BotTaskPriority,
    BotTaskReconnectPolicy,
    BotTaskStatus,
    CancelBotTaskRequest,
    GetBotTaskRequest,
    ListBotTasksRequest,
    LoadoutRequirement,
    MaintainLoadoutTaskResult,
    StartBotTaskRequest,
    WatchBotTaskRequest,
    WatchBotTasksRequest,
)
from .transport import rpc, rpc_stream, validate

type HeaderFactory = Callable[[dict[str, str] | None], dict[str, str] | None]


class TaskStartOptions(TypedDict):
    """Scheduling, lifecycle, and request options for a bot task."""

    conflict_policy: NotRequired[BotTaskConflictPolicy]
    reconnect_policy: NotRequired[BotTaskReconnectPolicy]
    disconnect_policy: NotRequired[BotTaskDisconnectPolicy]
    priority: NotRequired[BotTaskPriority]
    deadline: NotRequired[datetime | None]
    parent_task_id: NotRequired[str | None]
    causation_id: NotRequired[str | None]
    idempotency_key: NotRequired[str | None]
    headers: NotRequired[dict[str, str] | None]
    timeout_ms: NotRequired[int | None]


def is_terminal_task_status(status: BotTaskStatus) -> bool:
    return status in {
        BOT_TASK_STATUS_COMPLETED,
        BOT_TASK_STATUS_CANCELLED,
        BOT_TASK_STATUS_FAILED,
        BOT_TASK_STATUS_TIMED_OUT,
    }


class SoulFireTask[ResultT: Message]:
    """A handle for a server task with a typed result.

    Obtain a handle from :class:`SoulFireTasks` start methods. Starting a task
    waits for server acceptance, not completion. The server's lifecycle policies
    control its execution after acceptance.

    Use :meth:`wait` to inspect any terminal status, or :meth:`result` to require
    successful completion and decode the result. Observing or interrupting these
    operations does not itself cancel the task. Call :meth:`cancel` explicitly,
    or use a ``run_*`` stream or :meth:`soulfire.SoulFireBot.collect` for ownership.
    """

    def __init__(
        self,
        client: BotTaskServiceClient,
        snapshot: BotTask,
        result_type: type[ResultT],
        header_factory: HeaderFactory,
    ) -> None:
        self._client = client
        self._snapshot = snapshot
        self._result_type = result_type
        self._header_factory = header_factory

    @property
    def id(self) -> str:
        """Stable task identifier for later lookup, observation, or cancellation."""
        return self._snapshot.task_id

    @property
    def snapshot(self) -> BotTask:
        """Last fetched task state, without a network request.

        :meth:`refresh`, :meth:`wait`, and :meth:`cancel` update this snapshot.
        Consuming :meth:`events` directly does not update it.
        """
        return self._snapshot

    @property
    def terminal(self) -> bool:
        """Whether the cached snapshot is completed, cancelled, failed, or timed out.

        This property does not fetch current state. Use :meth:`refresh` for a new
        snapshot.
        """
        return is_terminal_task_status(self._snapshot.status)

    @fn("SoulFireTask.refresh")
    def refresh(
        self, *, headers: dict[str, str] | None = None, timeout_ms: int | None = None
    ) -> EffectGen[BotTask, SoulFireOperationError]:
        """Fetch current server state and update :attr:`snapshot`.

        Returns:
            An Effect that produces the latest ``BotTask``. ``timeout_ms`` controls
            RPC timeout in milliseconds; ``headers`` adds request metadata.
        """
        self._snapshot = yield from rpc(
            "SoulFireTask.refresh",
            lambda: self._client.get_bot_task(
                GetBotTaskRequest(task_id=self.id), headers=headers, timeout_ms=timeout_ms
            ),
        )
        return self._snapshot

    def events(
        self,
        *,
        after_revision: int | None = None,
        headers: dict[str, str] | None = None,
        timeout_ms: int | None = None,
    ) -> Stream[BotTaskEvent, SoulFireOperationError]:
        """Observe task revisions until the task ends.

        Args:
            after_revision: Resume after this revision. ``None`` uses the cached
                snapshot's revision when the stream opens.
            headers: Extra request metadata.
            timeout_ms: RPC timeout in milliseconds.

        Returns:
            A lazy Stream of ``BotTaskEvent`` values. Direct consumption does not
            update :attr:`snapshot`. Closing this observer does not cancel the task.
        """
        return rpc_stream(
            "SoulFireTask.events",
            lambda: self._client.watch_bot_task(
                WatchBotTaskRequest(
                    task_id=self.id,
                    after_revision=self._snapshot.revision
                    if after_revision is None
                    else after_revision,
                    follow=True,
                ),
                headers=headers,
                timeout_ms=timeout_ms,
            ),
        )

    @fn("SoulFireTask.wait")
    def wait(
        self, *, headers: dict[str, str] | None = None, timeout_ms: int | None = None
    ) -> EffectGen[BotTask, SoulFireOperationError]:
        """Wait for the terminal state and update :attr:`snapshot`.

        Returns immediately from the cached snapshot if it is already terminal.
        Otherwise, consumes task events and fetches state if the stream ends before
        it observes a terminal update.

        Returns:
            An Effect that produces ``BotTask`` for any terminal status, including
            failure or cancellation. Use :meth:`result` to require success.
            ``timeout_ms`` controls RPC timeout in milliseconds.
        """
        if self.terminal:
            return self._snapshot

        def update(event: BotTaskEvent) -> None:
            if event.HasField("task"):
                self._snapshot = event.task

        yield from self.events(headers=headers, timeout_ms=timeout_ms).run_for_each(
            lambda event: sync(lambda: update(event))
        )
        if not self.terminal:
            yield from self.refresh(headers=headers, timeout_ms=timeout_ms)
        return self._snapshot

    @fn("SoulFireTask.cancel")
    def cancel(
        self,
        reason: str = "",
        *,
        headers: dict[str, str] | None = None,
        timeout_ms: int | None = None,
    ) -> EffectGen[BotTask, SoulFireOperationError]:
        """Request task cancellation and update the cached snapshot.

        Args:
            reason: Explanation recorded with the cancellation request.
            headers: Extra request metadata; the SDK adds any active control token.
            timeout_ms: RPC timeout in milliseconds.

        Returns:
            An Effect that produces the server's updated ``BotTask``. Inspect its
            status when completion can race with cancellation.
        """
        self._snapshot = yield from rpc(
            "SoulFireTask.cancel",
            lambda: self._client.cancel_bot_task(
                CancelBotTaskRequest(task_id=self.id, reason=reason),
                headers=self._header_factory(headers),
                timeout_ms=timeout_ms,
            ),
        )
        return self._snapshot

    @fn("SoulFireTask.result")
    def result(
        self, *, headers: dict[str, str] | None = None, timeout_ms: int | None = None
    ) -> EffectGen[ResultT, SoulFireOperationError]:
        """Wait for successful completion and decode the typed task result.

        A failed, cancelled, or timed-out task fails with ``SoulFireTaskError`` in
        the Effect error channel. A missing or incompatible result also fails.
        The error retains the task snapshot for status and failure inspection.
        Interrupting this wait does not itself cancel the server task.

        Returns:
            An Effect that produces the result type selected by the start method.
            ``timeout_ms`` controls RPC timeout in milliseconds.

        See Also:
            :meth:`wait` to inspect unsuccessful terminal states without converting
            them into task errors.
        """
        task = yield from self.wait(headers=headers, timeout_ms=timeout_ms)
        if task.status != BOT_TASK_STATUS_COMPLETED or not task.HasField("result"):
            return (
                yield from fail(operation_error("SoulFireTask.result", SoulFireTaskError(task)))
            )
        result = self._result_type()
        if not task.result.Unpack(result):
            return (
                yield from fail(
                    operation_error(
                        "SoulFireTask.result",
                        SoulFireTaskError(_result_type_failure(task, result.DESCRIPTOR.full_name)),
                    )
                )
            )
        return result


class SoulFireTasks(GeneratedSoulFireTasks):
    """Start and observe durable jobs for one bot.

    Access this API through :attr:`soulfire.SoulFireBot.tasks`.
    Named start methods return ``SoulFireTask`` after server acceptance.
    Call the handle's ``result()`` to wait for successful completion.
    ``run_*`` methods instead produce progress events and tie cancellation to
    stream interruption by default.

    A request timeout limits transport work. A task ``deadline`` limits server
    execution and must be timezone-aware. Keep these limits separate.
    For retries of task submission, use a stable ``idempotency_key`` rather than
    start another job accidentally.
    """

    def __init__(
        self,
        instance_id: str,
        bot_id: str,
        client: BotTaskServiceClient,
        header_factory: HeaderFactory,
    ) -> None:
        self._instance_id = instance_id
        self._bot_id = bot_id
        self._client = client
        self._header_factory = header_factory

    @fn("SoulFireTasks.start")
    def start[ResultT: Message](
        self,
        task_input: Message,
        result_type: type[ResultT],
        *,
        conflict_policy: BotTaskConflictPolicy = BOT_TASK_CONFLICT_POLICY_UNSPECIFIED,
        reconnect_policy: BotTaskReconnectPolicy = BOT_TASK_RECONNECT_POLICY_UNSPECIFIED,
        disconnect_policy: BotTaskDisconnectPolicy = BOT_TASK_DISCONNECT_POLICY_UNSPECIFIED,
        priority: BotTaskPriority = BOT_TASK_PRIORITY_UNSPECIFIED,
        deadline: datetime | None = None,
        parent_task_id: str | None = None,
        causation_id: str | None = None,
        idempotency_key: str | None = None,
        headers: dict[str, str] | None = None,
        timeout_ms: int | None = None,
    ) -> EffectGen[SoulFireTask[ResultT], SoulFireOperationError]:
        """Submit a protobuf task input and return a typed handle after acceptance.

        Args:
            task_input: Protobuf task input, such as ``CollectBlocksTask``.
            result_type: Matching protobuf result class for ``task.result()``.
            conflict_policy: Server policy for conflicting task resources.
            reconnect_policy: Server policy when the bot reconnects.
            disconnect_policy: Server policy when the owning RPC disconnects.
            priority: Scheduling priority; unspecified values use server defaults.
            deadline: Absolute, timezone-aware execution deadline, or no deadline.
            parent_task_id: Parent task identifier for task relationships.
            causation_id: Identifier for the event or operation that caused this task.
            idempotency_key: Stable key for retries of the same task submission.
            headers: Extra request metadata; the SDK adds any active control token.
            timeout_ms: RPC timeout in milliseconds, separate from ``deadline``.

        Returns:
            An Effect that produces ``SoulFireTask[result_type]`` after acceptance.
            It does not wait for completion or register a cancellation finalizer.
        """
        packed = AnyMessage()
        packed.Pack(task_input)
        request = yield from validate(
            lambda: _start_request(
                instance_id=self._instance_id,
                bot_id=self._bot_id,
                input=packed,
                conflict_policy=conflict_policy,
                reconnect_policy=reconnect_policy,
                disconnect_policy=disconnect_policy,
                priority=priority,
                deadline=deadline,
                parent_task_id=parent_task_id,
                causation_id=causation_id,
                idempotency_key=idempotency_key,
            )
        )
        task = yield from rpc(
            "SoulFireTasks.start",
            lambda: self._client.start_bot_task(
                request, headers=self._header_factory(headers), timeout_ms=timeout_ms
            ),
        )
        return SoulFireTask(self._client, task, result_type, self._header_factory)

    def run(
        self,
        task_input: Message,
        *,
        conflict_policy: BotTaskConflictPolicy = BOT_TASK_CONFLICT_POLICY_UNSPECIFIED,
        reconnect_policy: BotTaskReconnectPolicy = BOT_TASK_RECONNECT_POLICY_UNSPECIFIED,
        disconnect_policy: BotTaskDisconnectPolicy = BOT_TASK_DISCONNECT_POLICY_CANCEL_WITH_CALL,
        priority: BotTaskPriority = BOT_TASK_PRIORITY_UNSPECIFIED,
        deadline: datetime | None = None,
        parent_task_id: str | None = None,
        causation_id: str | None = None,
        idempotency_key: str | None = None,
        headers: dict[str, str] | None = None,
        timeout_ms: int | None = None,
    ) -> Stream[BotTaskEvent, SoulFireOperationError]:
        """Submit a protobuf task and stream progress with RPC ownership.

        The stream is lazy: consumption starts the job. Its default disconnect policy
        is ``CANCEL_WITH_CALL``. Closing or interrupting the stream therefore cancels
        unfinished work unless an explicit policy selects different behavior.
        Task failure is also represented in event snapshots; inspect task status.

        Args:
            task_input: Protobuf task input.
            disconnect_policy: Policy for a closed RPC. Defaults to cancellation.
            deadline: Absolute, timezone-aware task execution deadline.
            idempotency_key: Stable key for retries of this submission.
            timeout_ms: RPC timeout in milliseconds, separate from ``deadline``.
            headers: Extra request metadata.

        Returns:
            A Stream of ``BotTaskEvent`` values. Scheduling and relationship options
            have the same meaning as :meth:`start`.
        """
        packed = AnyMessage()
        packed.Pack(task_input)
        return rpc_stream(
            "SoulFireTasks.run",
            lambda: self._client.run_bot_task(
                _start_request(
                    instance_id=self._instance_id,
                    bot_id=self._bot_id,
                    input=packed,
                    conflict_policy=conflict_policy,
                    reconnect_policy=reconnect_policy,
                    disconnect_policy=disconnect_policy,
                    priority=priority,
                    deadline=deadline,
                    parent_task_id=parent_task_id,
                    causation_id=causation_id,
                    idempotency_key=idempotency_key,
                ),
                headers=self._header_factory(headers),
                timeout_ms=timeout_ms,
            ),
        )

    @fn("SoulFireTasks.balance_loadout")
    def balance_loadout(
        self,
        container: BlockPosition,
        requirements: Iterable[LoadoutRequirementSpec | LoadoutRequirement],
        *,
        options: PathfindOptions | None = None,
        check_interval_ticks: int = 100,
        close_container: bool = True,
        conflict_policy: BotTaskConflictPolicy = BOT_TASK_CONFLICT_POLICY_UNSPECIFIED,
        reconnect_policy: BotTaskReconnectPolicy = BOT_TASK_RECONNECT_POLICY_UNSPECIFIED,
        priority: BotTaskPriority = BOT_TASK_PRIORITY_UNSPECIFIED,
        deadline: datetime | None = None,
        idempotency_key: str | None = None,
        headers: dict[str, str] | None = None,
        timeout_ms: int | None = None,
    ) -> EffectGen[SoulFireTask[MaintainLoadoutTaskResult], SoulFireOperationError]:
        return (
            yield from self.maintain_loadout(
                container,
                requirements,
                options=options,
                check_interval_ticks=check_interval_ticks,
                maximum_rebalances=1,
                complete_when_satisfied=True,
                close_container=close_container,
                conflict_policy=conflict_policy,
                reconnect_policy=reconnect_policy,
                priority=priority,
                deadline=deadline,
                idempotency_key=idempotency_key,
                headers=headers,
                timeout_ms=timeout_ms,
            )
        )

    @fn("SoulFireTasks.get")
    def get[ResultT: Message](
        self,
        task_id: str,
        result_type: type[ResultT],
        *,
        headers: dict[str, str] | None = None,
        timeout_ms: int | None = None,
    ) -> EffectGen[SoulFireTask[ResultT], SoulFireOperationError]:
        task = yield from rpc(
            "SoulFireTasks.get",
            lambda: self._client.get_bot_task(
                GetBotTaskRequest(task_id=task_id), headers=headers, timeout_ms=timeout_ms
            ),
        )
        yield from validate(lambda: _require_task_scope(task, self._instance_id, self._bot_id))
        return SoulFireTask(self._client, task, result_type, self._header_factory)

    @fn("SoulFireTasks.list")
    def list(
        self,
        *,
        statuses: Iterable[BotTaskStatus] = (),
        include_terminal: bool = False,
        page_size: int = 100,
        headers: dict[str, str] | None = None,
        timeout_ms: int | None = None,
    ) -> EffectGen[list[BotTask], SoulFireOperationError]:
        tasks: list[BotTask] = []
        requested_statuses = tuple(statuses)
        page_token = ""
        while True:
            response = yield from rpc(
                "SoulFireTasks.list",
                lambda page_token=page_token: self._client.list_bot_tasks(
                    ListBotTasksRequest(
                        instance_id=self._instance_id,
                        bot_id=self._bot_id,
                        statuses=requested_statuses,
                        include_terminal=include_terminal,
                        page_size=page_size,
                        page_token=page_token,
                    ),
                    headers=headers,
                    timeout_ms=timeout_ms,
                ),
            )
            tasks.extend(response.tasks)
            page_token = response.next_page_token
            if not page_token:
                return tasks

    def watch(
        self,
        *,
        statuses: Iterable[BotTaskStatus] = (),
        after_sequence: int = 0,
        include_snapshot: bool = True,
        headers: dict[str, str] | None = None,
        timeout_ms: int | None = None,
    ) -> Stream[BotTaskEvent, SoulFireOperationError]:
        return rpc_stream(
            "SoulFireTasks.watch",
            lambda: self._client.watch_bot_tasks(
                WatchBotTasksRequest(
                    instance_id=self._instance_id,
                    bot_id=self._bot_id,
                    statuses=statuses,
                    after_sequence=after_sequence,
                    include_snapshot=include_snapshot,
                ),
                headers=headers,
                timeout_ms=timeout_ms,
            ),
        )


def _require_task_scope(task: BotTask, instance_id: str, bot_id: str) -> None:
    if task.instance_id != instance_id or task.bot_id != bot_id:
        raise ValueError(f"Task {task.task_id} does not belong to bot {bot_id}")


def _start_request(
    *,
    instance_id: str,
    bot_id: str,
    input: AnyMessage,
    conflict_policy: BotTaskConflictPolicy,
    reconnect_policy: BotTaskReconnectPolicy,
    disconnect_policy: BotTaskDisconnectPolicy,
    priority: BotTaskPriority,
    deadline: datetime | None,
    parent_task_id: str | None,
    causation_id: str | None,
    idempotency_key: str | None,
) -> StartBotTaskRequest:
    request = StartBotTaskRequest(
        instance_id=instance_id,
        bot_id=bot_id,
        input=input,
        conflict_policy=conflict_policy,
        reconnect_policy=reconnect_policy,
        disconnect_policy=disconnect_policy,
        priority=priority,
    )
    if deadline is not None:
        if deadline.tzinfo is None or deadline.utcoffset() is None:
            raise ValueError("deadline must be timezone-aware")
        request.deadline.FromDatetime(deadline.astimezone(UTC))
    if parent_task_id is not None:
        request.parent_task_id = parent_task_id
    if causation_id is not None:
        request.causation_id = causation_id
    if idempotency_key is not None:
        request.idempotency_key = idempotency_key
    return request


def _result_type_failure(task: BotTask, expected_type: str) -> BotTask:
    failed = BotTask()
    failed.CopyFrom(task)
    failed.failure.code = "result_type_mismatch"
    failed.failure.message = (
        f"Task returned {task.result.type_url or 'no type'}, expected {expected_type}"
    )
    failed.failure.retryable = False
    return failed
