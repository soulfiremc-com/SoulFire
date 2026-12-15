import {
  createFileRegistry,
  fromBinary,
  fromJson,
  toJson,
  type DescMessage,
  type DescMethod,
  type DescMethodServerStreaming,
  type DescMethodUnary,
  type DescService,
  type JsonValue,
  type Message,
  type MessageShape,
  type Registry,
} from "@bufbuild/protobuf";
import { FileDescriptorSetSchema } from "@bufbuild/protobuf/wkt";
import { createClient, type CallOptions, type Client, type Transport } from "@connectrpc/connect";
import { createAsyncIterable } from "@connectrpc/connect/protocol";
import { Effect, Result, Stream } from "effect";
import {
  operationError,
  SoulFirePluginError,
  SoulFireValidationError,
  type SoulFireOperationError,
} from "./errors.js";
import { rpc, rpcStream, withSignal } from "./transport.js";

import {
  PluginApiEventKind,
  PluginApiService,
  type PluginApiDescriptor,
  type PluginApiEvent,
  type PluginEvent,
} from "./generated/soulfire/plugin_api_pb.js";
import type { SoulFireTask, SoulFireTasks, TaskStartOptions } from "./tasks.js";

export interface WatchPluginEventOptions {
  readonly pluginIds?: readonly string[];
  readonly typeUrls?: readonly string[];
  readonly instanceId?: string;
  readonly botId?: string;
  readonly taskId?: string;
  readonly afterSequence?: bigint;
  readonly call?: CallOptions;
}

export interface TypedPluginEvent<T extends DescMessage> {
  readonly event: PluginEvent;
  readonly value?: MessageShape<T>;
}

export interface ReflectivePluginEvent {
  readonly event: PluginEvent;
  readonly message?: ReflectiveMessage;
}

export interface SoulFirePluginModule<T extends SoulFireExtension> {
  readonly pluginId: string;
  readonly isCompatible?: (descriptor: PluginApiDescriptor) => boolean;
  create: (
    catalog: PluginCatalog,
    descriptor: PluginApiDescriptor,
  ) => Result.Result<T, SoulFirePluginError>;
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- SoulFirePluginNotFoundError is a published @soulfiremc/sdk export; changing its base class or constructor would break callers
export class SoulFirePluginNotFoundError extends Error {
  public readonly pluginId: string;

  public constructor(pluginId: string) {
    super(`SoulFire plugin is not installed: ${pluginId}`);
    this.pluginId = pluginId;

    this.name = "SoulFirePluginNotFoundError";
  }
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- SoulFirePluginCompatibilityError is a published @soulfiremc/sdk export; changing its base class or constructor would break callers
export class SoulFirePluginCompatibilityError extends Error {
  public readonly pluginId: string;

  public constructor(pluginId: string, message: string) {
    super(message);
    this.pluginId = pluginId;

    this.name = "SoulFirePluginCompatibilityError";
  }
}

// oxlint-disable-next-line effecttsgo/extends-native-error -- SoulFirePluginDescriptorError is a published @soulfiremc/sdk export; changing its base class or constructor would break callers
export class SoulFirePluginDescriptorError extends Error {
  public readonly pluginId: string;

  public constructor(pluginId: string, message: string) {
    super(message);
    this.pluginId = pluginId;

    this.name = "SoulFirePluginDescriptorError";
  }
}

export interface ReflectiveMessage {
  readonly typeName: string;
  readonly value: Message;
  readonly json: JsonValue;
}

export class ReflectivePlugin {
  public readonly descriptor: PluginApiDescriptor;
  private readonly registry: Registry;
  private readonly transport: Transport;

  public constructor(descriptor: PluginApiDescriptor, registry: Registry, transport: Transport) {
    this.descriptor = descriptor;
    this.registry = registry;
    this.transport = transport;
  }

  public call(
    serviceName: string,
    methodName: string,
    input: JsonValue,
    options?: CallOptions,
  ): Effect.Effect<ReflectiveMessage, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      const method = yield* Effect.fromResult(this.#method(serviceName, methodName)).pipe(
        Effect.mapError((cause) => operationError("plugin.call", cause)),
      );
      if (method.methodKind !== "unary")
        return yield* Effect.fail(
          operationError(
            "plugin.call",
            new SoulFirePluginDescriptorError(
              this.descriptor.pluginId,
              "The requested method is not a unary RPC",
            ),
          ),
        );
      const unary: DescMethodUnary = { ...method, methodKind: "unary" };
      const request = yield* Effect.try({
        try: () => fromJson(method.input, input, { registry: this.registry }),
        catch: (cause) => operationError("plugin.call", cause),
      });
      const response = yield* rpc("plugin.call", (signal) =>
        this.transport.unary(
          unary,
          withSignal(options, signal).signal,
          options?.timeoutMs,
          options?.headers,
          request,
          options?.contextValues,
        ),
      );
      return yield* Effect.try({
        try: () => reflectiveMessage(method.output, response.message, this.registry),
        catch: (cause) => operationError("plugin.call", cause),
      });
    });
  }

  public stream(
    serviceName: string,
    methodName: string,
    input: JsonValue,
    options?: CallOptions,
  ): Stream.Stream<ReflectiveMessage, SoulFireOperationError> {
    return Stream.unwrap(
      Effect.gen({ self: this }, function* () {
        const method = yield* Effect.fromResult(this.#method(serviceName, methodName)).pipe(
          Effect.mapError((cause) => operationError("plugin.stream", cause)),
        );
        if (method.methodKind !== "server_streaming")
          return yield* Effect.fail(
            operationError(
              "plugin.stream",
              new SoulFirePluginDescriptorError(
                this.descriptor.pluginId,
                "The requested method is not a server-streaming RPC",
              ),
            ),
          );
        const request = yield* Effect.try({
          try: () => fromJson(method.input, input, { registry: this.registry }),
          catch: (cause) => operationError("plugin.stream", cause),
        });
        const transport = this.transport;
        const streaming: DescMethodServerStreaming = {
          ...method,
          methodKind: "server_streaming",
        };
        return rpcStream("plugin.stream", (signal) =>
          // oxlint-disable-next-line effecttsgo/async-function -- rpcStream consumes an AsyncIterable; a reflective method has no typed Connect client, and connect does not export createServerStreamingFn, so this generator awaits Transport.stream
          (async function* () {
            const response = await transport.stream(
              streaming,
              withSignal(options, signal).signal,
              options?.timeoutMs,
              options?.headers,
              createAsyncIterable([request]),
              options?.contextValues,
            );
            yield* response.message;
          })(),
        ).pipe(
          Stream.mapEffect((value) =>
            Effect.try({
              try: () => reflectiveMessage(method.output, value, this.registry),
              catch: (cause) => operationError("plugin.stream", cause),
            }),
          ),
        );
      }),
    );
  }

  /**
   * Watches events published by this plugin and decodes their payloads from
   * the plugin's downloaded descriptor set.
   */
  public events(
    options: Omit<WatchPluginEventOptions, "pluginIds"> = {},
  ): Stream.Stream<ReflectivePluginEvent, SoulFireOperationError> {
    const client = createClient(PluginApiService, this.transport);
    const { call, typeUrls = [], ...request } = options;
    return mapReflectiveEvents(
      rpcStream("plugins.events", (signal) =>
        client.watchPluginEvents(
          {
            ...request,
            pluginIds: [this.descriptor.pluginId],
            typeUrls: unique(typeUrls),
          },
          withSignal(call, signal),
        ),
      ),
      this.registry,
      this.descriptor.pluginId,
    );
  }

  /**
   * Starts a plugin-defined task using its downloaded request and result
   * descriptors. Generated companion SDKs expose a statically typed method
   * for the same operation.
   */
  public startTask(
    tasks: SoulFireTasks,
    inputTypeUrl: string,
    input: JsonValue,
    options: TaskStartOptions = {},
  ): Effect.Effect<SoulFireTask<DescMessage>, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      const task = this.descriptor.taskTypes.find(
        (candidate) => candidate.inputTypeUrl === inputTypeUrl,
      );
      if (task === undefined) {
        return yield* Effect.fail(
          operationError(
            "ReflectivePlugin.startTask",
            new SoulFirePluginCompatibilityError(
              this.descriptor.pluginId,
              `Plugin ${this.descriptor.pluginId} does not expose task ${inputTypeUrl}`,
            ),
          ),
        );
      }

      const inputSchema = yield* Effect.fromResult(this.#message(task.inputTypeUrl)).pipe(
        Effect.mapError(startTaskError),
      );
      const resultSchema = yield* Effect.fromResult(this.#message(task.resultTypeUrl)).pipe(
        Effect.mapError(startTaskError),
      );
      const value = yield* Effect.try({
        try: () => fromJson(inputSchema, input, { registry: this.registry }),
        catch: startTaskError,
      });
      return yield* tasks.start(inputSchema, value, resultSchema, options);
    });
  }

  #message(typeUrl: string): Result.Result<DescMessage, SoulFirePluginDescriptorError> {
    const typeName = typeUrl.includes("/") ? typeUrl.slice(typeUrl.lastIndexOf("/") + 1) : typeUrl;
    const message = this.registry.getMessage(typeName);
    return message === undefined
      ? Result.fail(
          new SoulFirePluginDescriptorError(
            this.descriptor.pluginId,
            `Plugin descriptor does not contain message ${typeName}`,
          ),
        )
      : Result.succeed(message);
  }

  #method(
    serviceName: string,
    methodName: string,
  ): Result.Result<DescMethod, SoulFirePluginDescriptorError | SoulFirePluginCompatibilityError> {
    const service = this.registry.getService(serviceName);
    if (service === undefined) {
      return Result.fail(
        new SoulFirePluginDescriptorError(
          this.descriptor.pluginId,
          `Plugin ${this.descriptor.pluginId} does not describe service ${serviceName}`,
        ),
      );
    }
    if (!this.descriptor.services.some((candidate) => candidate.fullName === serviceName)) {
      return Result.fail(
        new SoulFirePluginCompatibilityError(
          this.descriptor.pluginId,
          `Plugin ${this.descriptor.pluginId} does not expose ${serviceName}`,
        ),
      );
    }
    const method = service.methods.find(
      (candidate) => candidate.name === methodName || candidate.localName === methodName,
    );
    return method === undefined
      ? Result.fail(
          new SoulFirePluginDescriptorError(
            this.descriptor.pluginId,
            `Service ${serviceName} does not describe method ${methodName}`,
          ),
        )
      : Result.succeed(method);
  }
}

export class PluginCatalog {
  readonly #client: Client<typeof PluginApiService>;
  readonly #transport: Transport;
  #plugins: Map<string, PluginApiDescriptor>;
  #revision: bigint;
  readonly #reflective = new Map<
    string,
    {
      readonly hash: string;
      readonly plugin: ReflectivePlugin;
    }
  >();

  public constructor(
    transport: Transport,
    plugins: readonly PluginApiDescriptor[] = [],
    revision = 0n,
  ) {
    this.#transport = transport;
    this.#client = createClient(PluginApiService, transport);
    this.#plugins = indexPlugins(plugins);
    this.#revision = revision;
  }

  public get revision(): bigint {
    return this.#revision;
  }

  public all(): readonly PluginApiDescriptor[] {
    return [...this.#plugins.values()];
  }

  public get(pluginId: string): PluginApiDescriptor | undefined {
    return this.#plugins.get(pluginId);
  }

  public requireDescriptor(
    pluginId: string,
  ): Result.Result<PluginApiDescriptor, SoulFirePluginNotFoundError> {
    const descriptor = this.get(pluginId);
    return descriptor === undefined
      ? Result.fail(new SoulFirePluginNotFoundError(pluginId))
      : Result.succeed(descriptor);
  }

  public require<T extends SoulFireExtension>(
    module: SoulFirePluginModule<T>,
  ): Effect.Effect<T, SoulFirePluginError> {
    return Effect.suspend(() => {
      const pluginId = module.pluginId;
      const descriptor = this.requireDescriptor(pluginId);
      if (Result.isFailure(descriptor)) {
        return Effect.fail(new SoulFirePluginError({ pluginId, cause: descriptor.failure }));
      }
      // Third-party compatibility checks and factories can still throw.
      return Effect.try({
        try: () => {
          if (module.isCompatible !== undefined && !module.isCompatible(descriptor.success)) {
            return Result.fail(
              new SoulFirePluginError({
                pluginId,
                cause: new SoulFirePluginCompatibilityError(
                  pluginId,
                  "Installed plugin is incompatible with its SDK module",
                ),
              }),
            );
          }
          return module.create(this, descriptor.success);
        },
        catch: (cause) => new SoulFirePluginError({ pluginId, cause }),
      }).pipe(Effect.flatMap(Effect.fromResult));
    });
  }

  public service<T extends DescService>(
    pluginId: string,
    service: T,
  ): Result.Result<Client<T>, SoulFirePluginError> {
    const descriptor = this.requireDescriptor(pluginId);
    if (Result.isFailure(descriptor)) {
      return Result.fail(new SoulFirePluginError({ pluginId, cause: descriptor.failure }));
    }
    if (
      !descriptor.success.services.some((registered) => registered.fullName === service.typeName)
    ) {
      return Result.fail(
        new SoulFirePluginError({
          pluginId,
          cause: new SoulFirePluginCompatibilityError(
            pluginId,
            `Plugin ${pluginId} does not expose ${service.typeName}`,
          ),
        }),
      );
    }
    return Result.try({
      try: () => createClient(service, this.#transport),
      catch: (cause) => new SoulFirePluginError({ pluginId, cause }),
    });
  }

  public refresh(
    options?: CallOptions,
  ): Effect.Effect<readonly PluginApiDescriptor[], SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      const response = yield* rpc("PluginCatalog.refresh", (signal) =>
        this.#client.listPluginApis({}, withSignal(options, signal)),
      );
      this.#replace(response.plugins, response.revision);
      return this.all();
    });
  }

  public descriptorSet(
    pluginId: string,
    options?: CallOptions,
  ): Effect.Effect<Uint8Array, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      const descriptor = yield* Effect.fromResult(this.requireDescriptor(pluginId)).pipe(
        Effect.mapError((cause) => operationError("PluginCatalog.descriptorSet", cause)),
      );
      const response = yield* rpc("PluginCatalog.descriptorSet", (signal) =>
        this.#client.getPluginDescriptorSet(
          {
            pluginId,
            expectedSha256: descriptor.descriptorSha256,
          },
          withSignal(options, signal),
        ),
      );
      const digest = yield* rpc("plugins.sha256", () =>
        crypto.subtle.digest("SHA-256", Uint8Array.from(response.descriptorSet).buffer),
      );
      const actualHash = [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
      if (actualHash !== response.descriptorSha256.toLowerCase()) {
        return yield* Effect.fail(
          operationError(
            "PluginCatalog.descriptorSet",
            new SoulFirePluginDescriptorError(
              pluginId,
              `Descriptor hash mismatch for plugin ${pluginId}`,
            ),
          ),
        );
      }
      return response.descriptorSet;
    });
  }

  public reflective(
    pluginId: string,
    options?: CallOptions,
  ): Effect.Effect<ReflectivePlugin, SoulFireOperationError> {
    return Effect.gen({ self: this }, function* () {
      const descriptor = yield* Effect.fromResult(this.requireDescriptor(pluginId)).pipe(
        Effect.mapError((cause) => operationError("PluginCatalog.reflective", cause)),
      );
      const cached = this.#reflective.get(pluginId);
      if (cached?.hash === descriptor.descriptorSha256) {
        return cached.plugin;
      }
      const bytes = yield* this.descriptorSet(pluginId, options);
      const registry = yield* Effect.try({
        try: () => createFileRegistry(fromBinary(FileDescriptorSetSchema, bytes)),
        catch: (cause) => operationError("plugins.reflective", cause),
      });
      const plugin = new ReflectivePlugin(descriptor, registry, this.#transport);
      this.#reflective.set(pluginId, {
        hash: descriptor.descriptorSha256,
        plugin,
      });
      return plugin;
    });
  }

  public watch(options?: CallOptions): Stream.Stream<PluginApiEvent, SoulFireOperationError> {
    return rpcStream("plugins.watch", (signal) =>
      this.#client.watchPluginApis({ afterRevision: this.#revision }, withSignal(options, signal)),
    ).pipe(
      Stream.tap((event) =>
        Effect.sync(() => {
          if (event.kind === PluginApiEventKind.SNAPSHOT)
            this.#replace(event.plugins, event.revision);
          else if (event.plugin !== undefined) {
            this.#plugins.set(event.plugin.pluginId, event.plugin);
            this.#revision = event.revision;
          } else if (event.removedPluginId !== undefined) {
            this.#plugins.delete(event.removedPluginId);
            this.#revision = event.revision;
          }
        }),
      ),
    );
  }

  /**
   * Watches the normalized event stream published by installed plugins.
   *
   * The initial READY envelope reports whether the requested sequence could
   * be resumed. Plugin events are live and are not retained by the server.
   */
  public events(
    options: WatchPluginEventOptions = {},
  ): Stream.Stream<PluginEvent, SoulFireOperationError> {
    return Stream.unwrap(
      Effect.sync(() => {
        const { pluginIds = [], typeUrls = [], call, ...request } = options;
        return rpcStream("PluginCatalog.events", (signal) =>
          this.#client.watchPluginEvents(
            {
              ...request,
              pluginIds: unique(pluginIds),
              typeUrls: unique(typeUrls),
            },
            withSignal(call, signal),
          ),
        );
      }),
    );
  }

  /**
   * Watches one advertised event type and decodes each DATA payload.
   */
  public typedEvents<T extends DescMessage>(
    pluginId: string,
    schema: T,
    options: Omit<WatchPluginEventOptions, "pluginIds" | "typeUrls"> = {},
  ): Stream.Stream<TypedPluginEvent<T>, SoulFireOperationError> {
    return Stream.unwrap(
      Effect.gen({ self: this }, function* () {
        const typeUrl = typeUrlFor(schema);
        const descriptor = yield* Effect.fromResult(this.requireDescriptor(pluginId)).pipe(
          Effect.mapError((cause) => operationError("PluginCatalog.typedEvents", cause)),
        );
        const eventTypeUrls = new Set([
          ...descriptor.eventTypeUrls,
          ...descriptor.eventTypes.map((event) => event.typeUrl),
        ]);
        if (!eventTypeUrls.has(typeUrl)) {
          return yield* Effect.fail(
            operationError(
              "PluginCatalog.typedEvents",
              new SoulFirePluginCompatibilityError(
                pluginId,
                `Plugin ${pluginId} does not publish ${typeUrl}`,
              ),
            ),
          );
        }
        return mapTypedEvents(
          this.events({
            ...options,
            pluginIds: [pluginId],
            typeUrls: [typeUrl],
          }),
          schema,
          pluginId,
        );
      }),
    );
  }

  #replace(plugins: readonly PluginApiDescriptor[], revision: bigint): void {
    this.#plugins = indexPlugins(plugins);
    this.#revision = revision;
    this.#reflective.clear();
  }
}

function indexPlugins(plugins: readonly PluginApiDescriptor[]): Map<string, PluginApiDescriptor> {
  return new Map(plugins.map((plugin) => [plugin.pluginId, plugin]));
}

function reflectiveMessage(
  descriptor: DescMessage,
  value: Message,
  registry: Registry,
): ReflectiveMessage {
  return {
    typeName: descriptor.typeName,
    value,
    json: toJson(descriptor, value, { registry }),
  };
}

function mapTypedEvents<T extends DescMessage>(
  events: Stream.Stream<PluginEvent, SoulFireOperationError>,
  schema: T,
  pluginId: string,
): Stream.Stream<TypedPluginEvent<T>, SoulFireOperationError> {
  const expectedTypeUrl = typeUrlFor(schema);
  return events.pipe(
    Stream.mapEffect((event): Effect.Effect<TypedPluginEvent<T>, SoulFireOperationError> => {
      const { payload } = event;
      if (payload === undefined) return Effect.succeed({ event });
      if (event.typeUrl !== expectedTypeUrl || payload.typeUrl !== expectedTypeUrl) {
        return Effect.fail(
          operationError(
            "plugins.typedEvents",
            new SoulFirePluginDescriptorError(
              pluginId,
              `Expected ${expectedTypeUrl}, received ${event.typeUrl ?? payload.typeUrl}`,
            ),
          ),
        );
      }
      return Effect.try({
        try: () => ({ event, value: fromBinary(schema, payload.value) }),
        catch: (cause) => operationError("plugins.typedEvents", cause),
      });
    }),
  );
}

function mapReflectiveEvents(
  events: Stream.Stream<PluginEvent, SoulFireOperationError>,
  registry: Registry,
  pluginId: string,
): Stream.Stream<ReflectivePluginEvent, SoulFireOperationError> {
  return events.pipe(
    Stream.mapEffect((event) =>
      Effect.gen(function* () {
        const { payload } = event;
        if (payload === undefined) return { event };
        const typeName = yield* Effect.fromResult(
          typeNameFromUrl(pluginId, event.typeUrl ?? payload.typeUrl),
        ).pipe(Effect.mapError(reflectiveEventError));
        const schema = registry.getMessage(typeName);
        if (schema === undefined) {
          return yield* Effect.fail(
            reflectiveEventError(
              new SoulFirePluginDescriptorError(
                pluginId,
                `Plugin descriptor does not contain event type ${typeName}`,
              ),
            ),
          );
        }
        return yield* Effect.try({
          try: (): ReflectivePluginEvent => ({
            event,
            message: reflectiveMessage(schema, fromBinary(schema, payload.value), registry),
          }),
          catch: reflectiveEventError,
        });
      }),
    ),
  );
}

function typeUrlFor(schema: DescMessage): string {
  return `type.googleapis.com/${schema.typeName}`;
}

function typeNameFromUrl(
  pluginId: string,
  typeUrl: string,
): Result.Result<string, SoulFirePluginDescriptorError> {
  const separator = typeUrl.lastIndexOf("/");
  const typeName = separator === -1 ? typeUrl : typeUrl.slice(separator + 1);
  return typeName.length === 0
    ? Result.fail(
        new SoulFirePluginDescriptorError(pluginId, `Invalid protobuf type URL: ${typeUrl}`),
      )
    : Result.succeed(typeName);
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

export const SoulFireExtensionTypeId: unique symbol = Symbol.for(
  "@soulfiremc/sdk/SoulFireExtension",
);
export interface SoulFireExtension {
  readonly [SoulFireExtensionTypeId]: true;
}
export function defineSoulFirePlugin<T extends SoulFireExtension>(
  module: SoulFirePluginModule<T>,
): Result.Result<SoulFirePluginModule<T>, SoulFireValidationError> {
  const operation = "defineSoulFirePlugin";
  if (typeof module.pluginId !== "string" || module.pluginId.trim().length === 0) {
    return Result.fail(
      new SoulFireValidationError({
        operation,
        message: "SoulFire plugin modules require a non-empty pluginId",
      }),
    );
  }
  return Result.try({
    try: () => Object.freeze(module),
    catch: (cause) =>
      new SoulFireValidationError({
        operation,
        message: "Could not freeze SoulFire plugin module",
        cause,
      }),
  });
}

const startTaskError = (cause: unknown) => operationError("ReflectivePlugin.startTask", cause);

const reflectiveEventError = (cause: unknown) => operationError("plugins.reflectiveEvents", cause);
