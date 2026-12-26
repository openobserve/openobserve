// Copyright 2026 OpenObserve Inc.

const PLAIN_NAME = /^[a-z_][a-z0-9_]*$/;

type SqlNode = Record<string, unknown>;

const isNode = (value: unknown): value is SqlNode => !!value && typeof value === "object";

const joinerOf = (node: unknown): string | null => {
  if (!isNode(node) || node.type !== "binary_expr") return null;
  const operator = String(node.operator).toUpperCase();
  return operator === "AND" || operator === "OR" ? operator : null;
};

/** The conditions of an un-parenthesised chain, each inner list joined by AND and the lists by OR. */
const chainOf = (node: unknown): unknown[][] => {
  const joiner = joinerOf(node);
  if (!isNode(node) || !joiner) return [[node]];
  const side = (child: unknown) =>
    isNode(child) && child.parentheses ? [[child]] : chainOf(child);
  const left = side(node.left);
  const right = side(node.right);
  if (joiner === "OR") return [...left, ...right];
  // The parser reads the two joiners left to right, so AND's tighter binding is put back here.
  return [...left.slice(0, -1), [...(left.at(-1) ?? []), ...(right[0] ?? [])], ...right.slice(1)];
};

const canonicalWhere = (node: unknown): unknown => {
  if (!joinerOf(node)) return node;
  const any = chainOf(node).flatMap((list) => {
    const all = list.map(canonicalWhere).flatMap((item) => (isNode(item) && item.AND) || [item]);
    const only = all[0];
    if (all.length > 1) return [{ AND: all }];
    return isNode(only) && Array.isArray(only.OR) ? only.OR : [only];
  });
  return any.length > 1 ? { OR: any } : any[0];
};

const columnNameOf = (value: unknown): unknown => {
  const expr = isNode(value) ? value.expr : undefined;
  if (!isNode(expr) || !PLAIN_NAME.test(String(expr.value))) return value;
  // The server reads a plain lower-case name the same with or without its quotes.
  return expr.type === "default" || expr.type === "double_quote_string" ? expr.value : value;
};

/** One text for every spelling of a parsed query that asks the same: spacing, wrapping parentheses and AND/OR case are dropped, literals stay exact. */
export const canonicalSql = (ast: unknown): string =>
  JSON.stringify(ast, (key, value: unknown) => {
    if (key === "parentheses" || value === null) return undefined;
    if (key === "column") return columnNameOf(value);
    return canonicalWhere(value);
  }) ?? "";
