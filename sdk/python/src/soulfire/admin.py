from __future__ import annotations

from ._admin_generated import GeneratedSoulFireAdmin
from .client_connect import ClientServiceClient
from .command_connect import CommandServiceClient
from .download_connect import DownloadServiceClient
from .instance_connect import InstanceServiceClient
from .logs_connect import LogsServiceClient
from .metrics_connect import MetricsServiceClient
from .plugin_stats_connect import PluginStatsServiceClient
from .script_connect import ScriptServiceClient
from .server_connect import ServerServiceClient
from .user_connect import UserServiceClient


class SoulFireAdmin(GeneratedSoulFireAdmin):
    """Async high-level access to SoulFire's administrative control plane."""

    def __init__(
        self,
        *,
        client: ClientServiceClient,
        server: ServerServiceClient,
        users: UserServiceClient,
        logs: LogsServiceClient,
        metrics: MetricsServiceClient,
        commands: CommandServiceClient,
        downloads: DownloadServiceClient,
        plugin_stats: PluginStatsServiceClient,
        scripts: ScriptServiceClient,
        instances: InstanceServiceClient,
    ) -> None:
        self._client = client
        self._server = server
        self._users = users
        self._logs = logs
        self._metrics = metrics
        self._commands = commands
        self._downloads = downloads
        self._plugin_stats = plugin_stats
        self._scripts = scripts
        self._instances = instances

    def _client_service_client(self) -> ClientServiceClient:
        return self._client

    def _command_service_client(self) -> CommandServiceClient:
        return self._commands

    def _download_service_client(self) -> DownloadServiceClient:
        return self._downloads

    def _instance_service_client(self) -> InstanceServiceClient:
        return self._instances

    def _logs_service_client(self) -> LogsServiceClient:
        return self._logs

    def _metrics_service_client(self) -> MetricsServiceClient:
        return self._metrics

    def _plugin_stats_service_client(self) -> PluginStatsServiceClient:
        return self._plugin_stats

    def _script_service_client(self) -> ScriptServiceClient:
        return self._scripts

    def _server_service_client(self) -> ServerServiceClient:
        return self._server

    def _user_service_client(self) -> UserServiceClient:
        return self._users
