// Oxlint JS plugin: control flow that bypasses Effect's typed errors.
// Oxlint has no `no-restricted-syntax`, and eslint-plugin-functional needs the TypeScript JS API,
// which TypeScript 7 no longer ships. These syntax rules need no type information.
/** @typedef {{report: (problem: {node: unknown, messageId: string}) => void}} RuleContext */
/**
 * @param {string} description
 * @param {string} message
 */
const rule = (description, message) => ({
  meta: {
    type: "problem",
    docs: { description },
    messages: { forbidden: message },
    schema: [],
  },
});

/**
 * Check references as well as calls, including operators passed to pipe.
 * @param {string[]} owners
 * @param {string[]} methods
 * @param {string} message
 * @param {boolean} [instanceMethod] Match service and fiber methods on arbitrary receivers.
 */
const restrictedMember = (owners, methods, message, instanceMethod = false) => ({
  ...rule(message, message),
  /** @param {RuleContext} context */
  create: (context) => {
    const names = new Set(owners);
    return {
      /** @param {{source: {value: string}, specifiers: Array<{type: string, local: {name: string}, imported?: {name?: string}}>}} node */
      ImportDeclaration(node) {
        const source = node.source.value;
        for (const specifier of node.specifiers) {
          const imported = specifier.imported?.name;
          if (
            (source === "effect" ||
              source === "effect/reactivity" ||
              source === "effect/crypto" ||
              source === "effect/http" ||
              source === "effect/unstable/http") &&
            imported &&
            owners.includes(imported)
          ) {
            names.add(specifier.local.name);
          } else if (
            owners.some(
              (owner) =>
                source === `effect/${owner}` ||
                source === `effect/reactivity/${owner}` ||
                source === `effect/crypto/${owner}` ||
                source === `effect/http/${owner}` ||
                source === `effect/unstable/http/${owner}`,
            )
          ) {
            if (specifier.type === "ImportNamespaceSpecifier") names.add(specifier.local.name);
            if (imported && methods.includes(imported))
              context.report({ node: specifier, messageId: "forbidden" });
          }
        }
      },
      /** @param {{ parent?: {type:string,callee?:unknown,arguments?:unknown[]}, computed: boolean, object: {name?: string}, property: {name?: string, value?: unknown} }} node */
      MemberExpression(node) {
        const owner = node.object.name;
        const key = node.computed ? node.property.value : node.property.name;
        // Latch also exposes zero-argument instance methods. Scope.closeUnsafe takes an exit.
        const instance =
          owners.includes("Latch") &&
          (key === "openUnsafe" || key === "closeUnsafe") &&
          node.parent?.type === "CallExpression" &&
          node.parent.callee === node &&
          node.parent.arguments?.length === 0;
        if (
          (instanceMethod || instance || (owner && names.has(owner))) &&
          typeof key === "string" &&
          methods.includes(key)
        ) {
          context.report({ node, messageId: "forbidden" });
        }
      },
    };
  },
});

const plugin = {
  meta: { name: "effect-native" },
  rules: {
    "require-disable-reason": {
      ...rule(
        "Explain exceptions to Effect lint rules",
        "Add -- and a reason to this Effect lint exception.",
      ),
      /** @param {RuleContext & {sourceCode: {getAllComments: () => Array<{value: string}>}}} context */
      create: (context) => ({
        Program: () => {
          for (const comment of context.sourceCode.getAllComments()) {
            const text = comment.value.trim();
            if (!/^(?:oxlint|eslint)-disable(?:-next-line|-line)?\s/u.test(text)) continue;
            const [rules = "", ...reason] = text.split(/\s--\s*/u);
            if (/\b(?:effect-native|effecttsgo)\//u.test(rules) && !reason.join(" ").trim()) {
              context.report({ node: comment, messageId: "forbidden" });
            }
          }
        },
      }),
    },
    "no-fallible-promise": {
      ...rule(
        "Keep failed body reads in the Effect error channel",
        "A body read can reject. Use Effect.tryPromise and map the error.",
      ),
      /** @param {RuleContext} context */
      create: (context) => ({
        // Only flag direct reads. A callback that handles rejection itself is not a direct read.
        "CallExpression[callee.type='MemberExpression'][callee.object.name='Effect'][callee.property.name='promise'] > ArrowFunctionExpression > CallExpression[callee.type='MemberExpression'][callee.property.name=/^(json|text|arrayBuffer|blob|formData|bytes)$/][arguments.length=0]":
          /** @param {unknown} node */
          (node) => {
            context.report({ node, messageId: "forbidden" });
          },
      }),
    },
    "no-promise-chain": {
      ...rule(
        "Disallow Promise chains, including returned chains",
        "Use Effect.tryPromise and compose the result with Effect operators.",
      ),
      /** @param {RuleContext} context */
      create: (context) => ({
        // Oxlint's prefer-await-to-then misses returned chains and reports Effect.catch.
        /** @param {{ callee: { type: string, computed?: boolean, object?: {type: string, name?: string}, property?: {name?: string, value?: unknown} } }} node */
        CallExpression: (node) => {
          const member = node.callee;
          if (member.type !== "MemberExpression") return;
          const method = member.computed ? member.property?.value : member.property?.name;
          if (method !== "then" && method !== "catch" && method !== "finally") return;
          if (
            method === "catch" &&
            member.object?.type === "Identifier" &&
            member.object.name === "Effect"
          )
            return;
          context.report({ node, messageId: "forbidden" });
        },
      }),
    },
    "no-get-or-throw": restrictedMember(
      ["Result", "Option", "Either", "Exit", "AsyncResult"],
      ["getOrThrow", "getOrThrowWith"],
      "Match the result or propagate the typed failure.",
    ),
    "no-detached-fork": restrictedMember(
      ["Effect"],
      ["forkDetach"],
      "Tie background work to a parent fiber or an explicit scope.",
    ),
    "no-effect-ignore": restrictedMember(
      ["Effect"],
      ["ignore"],
      "Handle the failure explicitly or propagate it to the caller.",
    ),
    "no-effect-deferred-die": restrictedMember(
      ["Deferred"],
      ["die", "dieSync"],
      "Complete the deferred with a typed failure using Deferred.fail or Deferred.failSync.",
    ),
    "no-effect-die": restrictedMember(
      ["Effect"],
      ["die"],
      "Use a typed failure or assert the expected test condition.",
    ),
    "no-effect-die-sync": restrictedMember(
      ["Effect"],
      ["dieSync"],
      "Return a typed failure instead of constructing a defect.",
    ),
    "no-effect-exit-die": restrictedMember(
      ["Exit", "Cause"],
      ["die"],
      "Represent a failure with Exit.fail or Cause.fail.",
    ),
    "no-effect-stream-die": restrictedMember(
      ["Stream"],
      ["die"],
      "Use Stream.fail to propagate a typed stream failure.",
    ),
    "no-effect-or-die": restrictedMember(
      ["Effect"],
      ["orDie"],
      "Keep expected failures in the error channel.",
    ),
    "no-effect-ignore-cause": restrictedMember(
      ["Effect"],
      ["ignoreCause"],
      "Handle expected failures and preserve defects and interruption.",
    ),
    "no-stream-or-die": restrictedMember(
      ["Stream"],
      ["orDie"],
      "Propagate the typed failure or handle it at the boundary.",
    ),
    "no-stream-ignore": restrictedMember(
      ["Stream"],
      ["ignore"],
      "Handle the expected failure explicitly or propagate it.",
    ),
    "no-stream-ignore-cause": restrictedMember(
      ["Stream"],
      ["ignoreCause"],
      "Handle expected failures and preserve defects and interruption.",
    ),
    "no-layer-or-die": restrictedMember(
      ["Layer"],
      ["orDie"],
      "Propagate the typed failure or handle it at the boundary.",
    ),
    "no-channel-die": restrictedMember(
      ["Channel"],
      ["die"],
      "Use Channel.fail to propagate a typed failure.",
    ),
    "no-channel-or-die": restrictedMember(
      ["Channel"],
      ["orDie"],
      "Propagate the typed failure or handle it at the boundary.",
    ),
    "no-channel-ignore": restrictedMember(
      ["Channel"],
      ["ignore"],
      "Handle the expected failure explicitly or propagate it.",
    ),
    "no-channel-ignore-cause": restrictedMember(
      ["Channel"],
      ["ignoreCause"],
      "Handle expected failures and preserve defects and interruption.",
    ),
    "no-cause-make-die-reason": restrictedMember(
      ["Cause"],
      ["makeDieReason"],
      "Use a typed failure instead of constructing a defect reason.",
    ),
    "no-sink-die": restrictedMember(
      ["Sink"],
      ["die"],
      "Use Sink.fail to propagate a typed sink failure.",
    ),
    "no-unsafe-body-json": restrictedMember(
      ["HttpBody"],
      ["jsonUnsafe"],
      "Use HttpBody.json to handle encoding failures.",
    ),
    "no-unsafe-cookie-encoding": restrictedMember(
      ["Cookies", "HttpServerResponse"],
      [
        "makeCookieUnsafe",
        "setUnsafe",
        "setAllUnsafe",
        "expireCookieUnsafe",
        "setCookieUnsafe",
        "setCookiesUnsafe",
      ],
      "Use the checked cookie API to handle invalid cookie values.",
    ),
    "no-unsafe-request-json": restrictedMember(
      ["HttpClientRequest"],
      ["bodyJsonUnsafe"],
      "Use HttpClientRequest.bodyJson to handle encoding failures.",
    ),
    "no-unsafe-response-json": restrictedMember(
      ["HttpServerResponse"],
      ["jsonUnsafe"],
      "Use HttpServerResponse.json to handle encoding failures.",
    ),
    "no-promise-reject": restrictedMember(
      ["Promise"],
      ["reject"],
      "Return a typed Effect failure at the Promise boundary.",
    ),
    "no-promise-with-resolvers": restrictedMember(
      ["Promise"],
      ["withResolvers"],
      "Use Deferred or a scoped callback for completion.",
    ),
    "no-queue-offer-unsafe": restrictedMember(
      ["Queue"],
      ["offerUnsafe"],
      "Use Queue.offer and handle the queue state in the owning scope.",
    ),
    "no-queue-offer-all-unsafe": restrictedMember(
      ["Queue"],
      ["offerAllUnsafe"],
      "Use Queue.offerAll and handle the queue state in the owning scope.",
    ),
    "no-queue-shutdown-unsafe": restrictedMember(
      ["Queue"],
      ["shutdownUnsafe"],
      "Use Queue.shutdown and handle the queue state in the owning scope.",
    ),
    "no-queue-take-unsafe": restrictedMember(
      ["Queue"],
      ["takeUnsafe"],
      "Use Queue.take and handle the queue state in the owning scope.",
    ),
    "no-queue-flush-unsafe": restrictedMember(
      ["Queue"],
      ["flushUnsafe"],
      "Use Queue.flush and handle the queue state in the owning scope.",
    ),
    "no-queue-fail-cause-unsafe": restrictedMember(
      ["Queue"],
      ["failCauseUnsafe"],
      "Use Queue.failCause and handle the queue state in the owning scope.",
    ),
    "no-queue-end-unsafe": restrictedMember(
      ["Queue"],
      ["endUnsafe"],
      "Use Queue.end and handle the queue state in the owning scope.",
    ),
    "no-secure-random-bytes-unsafe": restrictedMember(
      ["SecureRandom"],
      ["randomBytesUnsafe"],
      "Generate bytes with SecureRandom.randomBytes.",
    ),
    "no-secure-random-uuid-v4-unsafe": restrictedMember(
      ["SecureRandom"],
      ["uuidV4Unsafe"],
      "Generate identifiers with SecureRandom.uuidV4.",
    ),
    "no-duration-from-input-unsafe": restrictedMember(
      ["Duration"],
      ["fromInputUnsafe"],
      "Validate duration input before using it.",
    ),
    "no-date-time-set-zone-named-unsafe": restrictedMember(
      ["DateTime"],
      ["setZoneNamedUnsafe"],
      "Handle unknown zones with DateTime.setZoneNamed.",
    ),
    "no-date-time-make-unsafe": restrictedMember(
      ["DateTime"],
      ["makeUnsafe"],
      "Use DateTime.make and handle invalid input.",
    ),
    "no-date-time-now-unsafe": restrictedMember(
      ["DateTime"],
      ["nowUnsafe"],
      "Read the clock with DateTime.now.",
    ),
    "no-date-time-from-date-unsafe": restrictedMember(
      ["DateTime"],
      ["fromDateUnsafe"],
      "Validate dates with DateTime.make.",
    ),
    "no-date-time-make-zoned-unsafe": restrictedMember(
      ["DateTime"],
      ["makeZonedUnsafe"],
      "Handle invalid zoned timestamps with DateTime.makeZoned.",
    ),
    "no-deferred-done-unsafe": restrictedMember(
      ["Deferred"],
      ["doneUnsafe"],
      "Complete the signal with Deferred.done.",
    ),
    "no-deferred-make-unsafe": restrictedMember(
      ["Deferred"],
      ["makeUnsafe"],
      "Allocate the signal with Deferred.make.",
    ),
    "no-semaphore-make-unsafe": restrictedMember(
      ["Semaphore"],
      ["makeUnsafe"],
      "Allocate the semaphore with Semaphore.make.",
    ),
    "no-fiber-handle-get-unsafe": restrictedMember(
      ["FiberHandle"],
      ["getUnsafe"],
      "Use FiberHandle.get and handle the result.",
    ),
    "no-fiber-handle-set-unsafe": restrictedMember(
      ["FiberHandle"],
      ["setUnsafe"],
      "Use FiberHandle.set and handle the result.",
    ),
    "no-fiber-set-add-unsafe": restrictedMember(
      ["FiberSet"],
      ["addUnsafe"],
      "Use FiberSet.add and handle the result.",
    ),
    "no-fiber-map-set-unsafe": restrictedMember(
      ["FiberMap"],
      ["setUnsafe"],
      "Use FiberMap.set and handle the result.",
    ),
    "no-pub-sub-end-unsafe": restrictedMember(
      ["PubSub"],
      ["endUnsafe"],
      "Use PubSub.end and handle the result.",
    ),
    "no-pub-sub-is-shutdown-unsafe": restrictedMember(
      ["PubSub"],
      ["isShutdownUnsafe"],
      "Use PubSub.isShutdown and handle the result.",
    ),
    "no-pub-sub-remaining-unsafe": restrictedMember(
      ["PubSub"],
      ["remainingUnsafe"],
      "Use PubSub.remaining and handle the result.",
    ),
    "no-subscription-ref-get-unsafe": restrictedMember(
      ["SubscriptionRef"],
      ["getUnsafe"],
      "Use SubscriptionRef.get and handle the result.",
    ),
    "no-layer-make-memo-map-unsafe": restrictedMember(
      ["Layer"],
      ["makeMemoMapUnsafe"],
      "Use Layer.makeMemoMap and handle the result.",
    ),
    "no-layer-fork-memo-map-unsafe": restrictedMember(
      ["Layer"],
      ["forkMemoMapUnsafe"],
      "Use Layer.forkMemoMap and handle the result.",
    ),
    "no-metric-snapshot-unsafe": restrictedMember(
      ["Metric"],
      ["snapshotUnsafe"],
      "Use Metric.snapshot and handle the result.",
    ),
    "no-effect-request-unsafe": restrictedMember(
      ["Effect"],
      ["requestUnsafe"],
      "Use Effect.request and handle the result.",
    ),
    "no-fiber-poll-unsafe": restrictedMember(
      ["Fiber"],
      ["pollUnsafe"],
      "Observe completion with Fiber.await or addObserver.",
      true,
    ),
    "no-fiber-interrupt-unsafe": restrictedMember(
      ["Fiber"],
      ["interruptUnsafe"],
      "Interrupt fibers with Fiber.interrupt or a scoped cancellation signal.",
      true,
    ),
    "no-clock-current-time-millis-unsafe": restrictedMember(
      ["Clock"],
      ["currentTimeMillisUnsafe"],
      "Read Clock.currentTimeMillis in an Effect.",
      true,
    ),
    "no-random-next-double-unsafe": restrictedMember(
      ["Random"],
      ["nextDoubleUnsafe"],
      "Use Random.next in an Effect.",
      true,
    ),
    "no-reactivity-register-unsafe": restrictedMember(
      ["Reactivity"],
      ["registerUnsafe"],
      "Use a scoped Reactivity query or stream.",
      true,
    ),
    "no-latch-make-unsafe": restrictedMember(
      ["Latch"],
      ["makeUnsafe"],
      "Use Latch.make and handle the result.",
    ),
    "no-latch-open-unsafe": restrictedMember(
      ["Latch"],
      ["openUnsafe"],
      "Use Latch.open and handle the result.",
    ),
    "no-latch-close-unsafe": restrictedMember(
      ["Latch"],
      ["closeUnsafe"],
      "Use Latch.close and handle the result.",
    ),
    "no-fiber-map-has-unsafe": restrictedMember(
      ["FiberMap"],
      ["hasUnsafe"],
      "Use FiberMap.has and handle the result.",
    ),
    "no-fiber-map-get-unsafe": restrictedMember(
      ["FiberMap"],
      ["getUnsafe"],
      "Use FiberMap.get and handle the result.",
    ),
    "no-ref-make-unsafe": restrictedMember(
      ["Ref"],
      ["makeUnsafe"],
      "Use Ref.make and handle the result.",
    ),
    "no-ref-get-unsafe": restrictedMember(
      ["Ref"],
      ["getUnsafe"],
      "Use Ref.get and handle the result.",
    ),
    "no-synchronized-ref-make-unsafe": restrictedMember(
      ["SynchronizedRef"],
      ["makeUnsafe"],
      "Use SynchronizedRef.make and handle the result.",
    ),
    "no-scope-fork-unsafe": restrictedMember(
      ["Scope"],
      ["forkUnsafe"],
      "Use Scope.fork and handle the result.",
    ),
    "no-scope-close-unsafe": restrictedMember(
      ["Scope"],
      ["closeUnsafe"],
      "Use Scope.close and handle the result.",
    ),
    "no-deferred-is-done-unsafe": restrictedMember(
      ["Deferred"],
      ["isDoneUnsafe"],
      "Use Deferred.isDone and handle the result.",
    ),
    "no-queue-size-unsafe": restrictedMember(
      ["Queue"],
      ["sizeUnsafe"],
      "Use Queue.size and handle the result.",
    ),
    "no-queue-is-full-unsafe": restrictedMember(
      ["Queue"],
      ["isFullUnsafe"],
      "Use Queue.isFull and handle the result.",
    ),
    "no-pub-sub-publish-unsafe": restrictedMember(
      ["PubSub"],
      ["publishUnsafe"],
      "Use PubSub.publish and handle the result.",
    ),
    "no-pub-sub-size-unsafe": restrictedMember(
      ["PubSub"],
      ["sizeUnsafe"],
      "Use PubSub.size and handle the result.",
    ),
    "no-date-time-zone-make-named-unsafe": restrictedMember(
      ["DateTime"],
      ["zoneMakeNamedUnsafe"],
      "Use DateTime.zoneMakeNamed and handle the result.",
    ),
    "no-date-time-is-future-unsafe": restrictedMember(
      ["DateTime"],
      ["isFutureUnsafe"],
      "Use DateTime.isFuture and handle the result.",
    ),
    "no-date-time-is-past-unsafe": restrictedMember(
      ["DateTime"],
      ["isPastUnsafe"],
      "Use DateTime.isPast and handle the result.",
    ),
    "no-duration-divide-unsafe": restrictedMember(
      ["Duration"],
      ["divideUnsafe"],
      "Use Duration.divide and handle the result.",
    ),
    "no-duration-to-nanos-unsafe": restrictedMember(
      ["Duration"],
      ["toNanosUnsafe"],
      "Use Duration.toNanos and handle the result.",
    ),
    "no-secure-random-uuid-v7-unsafe": restrictedMember(
      ["SecureRandom"],
      ["uuidV7Unsafe"],
      "Use SecureRandom.uuidV7 and handle the result.",
    ),
    "no-secure-random-ulid-unsafe": restrictedMember(
      ["SecureRandom"],
      ["ulidUnsafe"],
      "Use SecureRandom.ulid and handle the result.",
    ),
    "no-scope-make-unsafe": restrictedMember(
      ["Scope"],
      ["makeUnsafe"],
      "Use a scoped Effect or allocate the scope with Scope.make.",
    ),
    "no-promise-all": restrictedMember(
      ["Promise"],
      ["all"],
      "Compose concurrent work with Effect.all or Effect.forEach and set concurrency explicitly.",
    ),
    "no-promise-any": restrictedMember(
      ["Promise"],
      ["any"],
      "Use Effect.raceAll to race effects for the first success.",
    ),
    "no-promise-race": restrictedMember(
      ["Promise"],
      ["race"],
      "Race scoped effects so losing work can be interrupted.",
    ),
    "no-promise-all-settled": restrictedMember(
      ["Promise"],
      ["allSettled"],
      "Collect Effect outcomes with explicit concurrency.",
    ),
    "no-throw-on-error": {
      ...rule(
        "Disallow throwOnError options",
        "Handle the returned error instead of requesting a rejection.",
      ),
      /** @param {RuleContext} context */
      create: (context) => ({
        /** @param {{computed: boolean, key: {name?: string, value?: unknown}, value: {value?: unknown, expression?: {value?: unknown}, type: string}}} node */
        Property: (node) => {
          const key = node.computed ? node.key.value : (node.key.name ?? node.key.value);
          if (key !== "throwOnError") return;
          const value = node.value;
          const literal =
            value.type === "TSAsExpression" || value.type === "TSSatisfiesExpression"
              ? value.expression
              : value;
          if (literal?.value === true) context.report({ node, messageId: "forbidden" });
        },
      }),
    },
    "no-throw-option": {
      ...rule(
        "Disallow explicit throw options",
        "Return a routing outcome or handle the failure explicitly instead of setting throw to true.",
      ),
      /** @param {RuleContext} context */
      create: (context) => ({
        /** @param {{computed: boolean, key: {name?: string, value?: unknown}, value: {value?: unknown, expression?: {value?: unknown}, type: string}}} node */
        Property: (node) => {
          const key = node.computed ? node.key.value : (node.key.name ?? node.key.value);
          if (key !== "throw") return;
          const value = node.value;
          const literal =
            value.type === "TSAsExpression" || value.type === "TSSatisfiesExpression"
              ? value.expression
              : value;
          if (literal?.value === true) context.report({ node, messageId: "forbidden" });
        },
      }),
    },
    "no-throw": {
      ...rule(
        "Disallow throw statements",
        "Fail with a tagged error (Effect.fail, Schema.TaggedError) instead of throwing.",
      ),
      /** @param {RuleContext} context */
      create: (context) => ({
        /** @param {unknown} node */
        ThrowStatement: (node) => {
          context.report({ node, messageId: "forbidden" });
        },
      }),
    },
    "no-try": {
      ...rule(
        "Disallow try statements",
        "Use Effect.try, Effect.tryPromise or Effect.ensuring instead of try/catch/finally.",
      ),
      /** @param {RuleContext} context */
      create: (context) => ({
        /** @param {unknown} node */
        TryStatement: (node) => {
          context.report({ node, messageId: "forbidden" });
        },
      }),
    },
  },
};

export default plugin;
