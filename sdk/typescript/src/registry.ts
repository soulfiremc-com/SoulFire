import type { Client } from "@connectrpc/connect";
import { GeneratedSoulFireRegistry } from "./registry.generated.js";

import type { RegistryService } from "./generated/soulfire/registry_pb.js";

export class SoulFireRegistry extends GeneratedSoulFireRegistry {
  private readonly instanceId: string;
  private readonly botId: string;
  private readonly client: Client<typeof RegistryService>;

  public constructor(instanceId: string, botId: string, client: Client<typeof RegistryService>) {
    super();
    this.instanceId = instanceId;
    this.botId = botId;
    this.client = client;
  }

  protected override registryServiceClient(): Client<typeof RegistryService> {
    return this.client;
  }

  protected override scopeValue(source: "bot_id" | "instance_id"): string {
    return source === "bot_id" ? this.botId : this.instanceId;
  }
}
