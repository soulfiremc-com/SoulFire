import { createClient, type Client, type Transport } from "@connectrpc/connect";

import { GeneratedSoulFireAdmin } from "./admin.generated.js";
import { ClientService } from "./generated/soulfire/client_pb.js";
import { CommandService } from "./generated/soulfire/command_pb.js";
import { DownloadService } from "./generated/soulfire/download_pb.js";
import { InstanceService } from "./generated/soulfire/instance_pb.js";
import { LogsService } from "./generated/soulfire/logs_pb.js";
import { MetricsService } from "./generated/soulfire/metrics_pb.js";
import { PluginStatsService } from "./generated/soulfire/plugin_stats_pb.js";
import { ScriptService } from "./generated/soulfire/script_pb.js";
import { ServerService } from "./generated/soulfire/server_pb.js";
import { UserService } from "./generated/soulfire/user_pb.js";

/**
 * High-level access to SoulFire's administrative control plane.
 *
 * Generated service clients remain available through `soulfire.service()` for
 * new or uncommon fields.
 */
export class SoulFireAdmin extends GeneratedSoulFireAdmin {
  readonly #client: Client<typeof ClientService>;
  readonly #server: Client<typeof ServerService>;
  readonly #users: Client<typeof UserService>;
  readonly #logs: Client<typeof LogsService>;
  readonly #metrics: Client<typeof MetricsService>;
  readonly #commands: Client<typeof CommandService>;
  readonly #downloads: Client<typeof DownloadService>;
  readonly #pluginStats: Client<typeof PluginStatsService>;
  readonly #scripts: Client<typeof ScriptService>;
  readonly #instances: Client<typeof InstanceService>;

  public constructor(transport: Transport) {
    super();
    this.#client = createClient(ClientService, transport);
    this.#server = createClient(ServerService, transport);
    this.#users = createClient(UserService, transport);
    this.#logs = createClient(LogsService, transport);
    this.#metrics = createClient(MetricsService, transport);
    this.#commands = createClient(CommandService, transport);
    this.#downloads = createClient(DownloadService, transport);
    this.#pluginStats = createClient(PluginStatsService, transport);
    this.#scripts = createClient(ScriptService, transport);
    this.#instances = createClient(InstanceService, transport);
  }

  protected override clientServiceClient(): Client<typeof ClientService> {
    return this.#client;
  }

  protected override commandServiceClient(): Client<typeof CommandService> {
    return this.#commands;
  }

  protected override downloadServiceClient(): Client<typeof DownloadService> {
    return this.#downloads;
  }

  protected override instanceServiceClient(): Client<typeof InstanceService> {
    return this.#instances;
  }

  protected override logsServiceClient(): Client<typeof LogsService> {
    return this.#logs;
  }

  protected override metricsServiceClient(): Client<typeof MetricsService> {
    return this.#metrics;
  }

  protected override pluginStatsServiceClient(): Client<typeof PluginStatsService> {
    return this.#pluginStats;
  }

  protected override scriptServiceClient(): Client<typeof ScriptService> {
    return this.#scripts;
  }

  protected override serverServiceClient(): Client<typeof ServerService> {
    return this.#server;
  }

  protected override userServiceClient(): Client<typeof UserService> {
    return this.#users;
  }
}
