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
