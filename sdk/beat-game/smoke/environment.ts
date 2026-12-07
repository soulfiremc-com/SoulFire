import { Config, ConfigProvider, Effect, Option } from "effect";

export function readEnvironment(name: string): string | undefined {
  return Config.option(Config.String(name))
    .parse(ConfigProvider.fromEnv({ preserveEmptyStrings: true }))
    .pipe(Effect.runSync, Option.getOrUndefined);
}

// A kept world must outlive a Docker daemon restart. Two live probes lost
// their servers when the daemon restarted and --rm deleted the containers.
export function minecraftContainerLifecycleArguments(keepContainer: boolean): readonly string[] {
  return keepContainer ? ["--restart", "unless-stopped"] : ["--rm"];
}
