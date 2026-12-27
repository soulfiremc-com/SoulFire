// Source: AlexProgrammerDE/ai-env, tools/effect/v1/promise-chain.mjs.
// Check the nearest binding. A parameter can shadow an imported operator.
/**
 * @typedef {{ type: string, name?: string, value?: unknown, computed?: boolean, object?: Expression, property?: Expression }} Expression
 * @typedef {{ type: string, node: {type: string, importKind?: string, imported?: {name?: string}}, parent?: {source?: {value: string}, importKind?: string} }} Definition
 * @typedef {{set: Map<string, {defs: Definition[]}>, upper: Scope | null}} Scope
 * @typedef {{ sourceCode: {getScope: (node: Expression) => Scope}, report: (problem: {node: unknown, messageId: string}) => void }} Context
 */

/** @param {Expression} member */
function propertyName(member) {
  return member.computed === true ? member.property?.value : member.property?.name;
}

/** @param {Context} context @param {Expression} receiver */
function isRecoveryOperator(context, receiver) {
  const nested = receiver.type === "MemberExpression";
  const target = nested ? receiver.object : receiver;
  if (target?.type !== "Identifier" || target.name === undefined) return false;
  /** @type {Scope | null} */
  let scope = context.sourceCode.getScope(target);
  while (scope !== null) {
    const binding = scope.set.get(target.name);
    if (binding === undefined) {
      scope = scope.upper;
      continue;
    }
    return binding.defs.some(({ type, node, parent }) => {
      if (type !== "ImportBinding" || node.importKind === "type" || parent?.importKind === "type")
        return false;
      const source = parent?.source?.value;
      if (node.type === "ImportNamespaceSpecifier") {
        if (!nested) return source === "effect/Effect" || source === "effect/Stream";
        const owner = propertyName(receiver);
        return source === "effect" && (owner === "Effect" || owner === "Stream");
      }
      const imported = node.imported?.name;
      return !nested && source === "effect" && (imported === "Effect" || imported === "Stream");
    });
  }
  return false;
}

/** @param {Context} context */
export function promiseChain(context) {
  return {
    /** @param {{callee: Expression}} node */
    CallExpression(node) {
      const member = node.callee;
      if (member.type !== "MemberExpression") return;
      const method = propertyName(member);
      if (method !== "then" && method !== "catch" && method !== "finally") return;
      if (
        method === "catch" &&
        member.object !== undefined &&
        isRecoveryOperator(context, member.object)
      )
        return;
      context.report({ node, messageId: "forbidden" });
    },
  };
}
