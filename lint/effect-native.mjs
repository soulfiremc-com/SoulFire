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

const plugin = {
  meta: { name: "effect-native" },
  rules: {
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
