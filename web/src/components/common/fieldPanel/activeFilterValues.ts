// Copyright 2026 OpenObserve Inc.

import { unescapeSqlLiteral } from "@/utils/query/sqlFilterBuilder";
import { mayHoldEmptyString } from "@/utils/logs/breakdownFilter";
import { EMPTY_TEXT_KEY, NULL_CELL_KEY } from "@/utils/query/fieldValueKeys";
import { MISSING_VALUE_KEY } from "./valueFilterExpression";

export interface ActiveFilterValues {
  include: Record<string, string[]>;
  exclude: Record<string, string[]>;
}

interface WhereNode {
  operator?: string;
  left?: WhereNode & { type?: string; column?: unknown };
  right?: WhereNode & { type?: string; value?: unknown };
}

/** The left side of a parsed comparison: a column, or an expression such as a function call. */
export type WhereOperand = NonNullable<WhereNode["left"]>;

/** Names the field a comparison's left side reads, or null when it reads none. */
export type FieldOfOperand = (operand: WhereOperand) => string | null;

export const columnName = (col: unknown): string | null => {
  if (typeof col === "string") return col.replace(/^"|"$/g, "");
  const value = (col as { expr?: { value?: unknown } })?.expr?.value;
  return value === null || value === undefined ? null : String(value);
};

const plainColumn: FieldOfOperand = (operand) =>
  operand.type === "column_ref" ? columnName(operand.column) : null;

const push = (target: Record<string, string[]>, field: string, value: string) => {
  if (!target[field]) target[field] = [];
  if (!target[field].includes(value)) target[field].push(value);
};

// `f IS NULL` is the missing-value row and `f IS TRUE` (how a boolean value is filtered) its value; anything else is no row.
const isTestKey = (right: WhereNode["right"]): string | null => {
  if (right?.type === "null") return MISSING_VALUE_KEY;
  if (right?.type === "bool" && typeof right.value === "boolean") return String(right.value);
  return null;
};

// Null with '' is the missing-value row; null alone is a null cell, unless the field holds no '' and so means that row.
const readBlanks = (values: string[], fieldType: string | undefined): string[] => {
  const hasNull = values.includes(MISSING_VALUE_KEY);
  if (hasNull && values.includes(EMPTY_TEXT_KEY)) return values.filter((v) => v !== EMPTY_TEXT_KEY);
  if (!hasNull || !mayHoldEmptyString(fieldType)) return values;
  return values.map((v) => (v === MISSING_VALUE_KEY ? NULL_CELL_KEY : v));
};

/**
 * Walks a parsed WHERE tree and lists the values each field is filtered to (`=`, `IS NULL`, `IS TRUE`) or away from (`!=`, `<>`, `IS NOT NULL`, `IS NOT TRUE`).
 * With `fieldType`, a null or '' result cell's exact pick is read apart from the missing-value row.
 */
export const collectActiveValues = (
  where: unknown,
  fieldOf: FieldOfOperand = plainColumn,
  fieldType?: (field: string) => string | undefined,
): ActiveFilterValues => {
  const include: Record<string, string[]> = {};
  const exclude: Record<string, string[]> = {};
  const isNullArm = (node: WhereNode | undefined, col: string): boolean =>
    String(node?.operator ?? "").toUpperCase() === "IS" &&
    !!node?.left &&
    fieldOf(node.left) === col &&
    node.right?.type === "null";

  // `(f != x OR f IS NULL)` excludes x while keeping missing rows; it is not an include of null.
  const nullSafeExclude = (node: WhereNode): { col: string; literal: unknown } | null => {
    const match = (cmp: WhereNode | undefined, nullArm: WhereNode | undefined) => {
      const cmpOp = String(cmp?.operator ?? "").toUpperCase();
      if (cmpOp !== "!=" && cmpOp !== "<>") return null;
      const col = cmp?.left ? fieldOf(cmp.left) : null;
      const literal = cmp?.right?.value;
      if (!col || literal === null || literal === undefined) return null;
      return isNullArm(nullArm, col) ? { col, literal } : null;
    };
    return match(node.left, node.right) ?? match(node.right, node.left);
  };

  const walk = (node: WhereNode | undefined | null) => {
    if (!node) return;
    const op = String(node.operator ?? "").toUpperCase();
    if (op === "OR") {
      const excluded = nullSafeExclude(node);
      if (excluded) {
        if (excluded.literal === "") {
          if (fieldType) push(exclude, excluded.col, EMPTY_TEXT_KEY);
        } else {
          push(exclude, excluded.col, unescapeSqlLiteral(excluded.literal));
        }
        return;
      }
      walk(node.left);
      walk(node.right);
      return;
    }
    if (op === "AND") {
      walk(node.left);
      walk(node.right);
      return;
    }
    const col = node.left ? fieldOf(node.left) : null;
    if (!col) return;
    const literal = node.right?.value;
    const hasLiteral = literal !== null && literal !== undefined;
    // `f=''` is the + placeholder and `f!=''` half of the null row's exclude; no row is keyed "".
    if ((op === "=" || op === "!=" || op === "<>") && hasLiteral && literal === "") {
      if (fieldType) push(op === "=" ? include : exclude, col, EMPTY_TEXT_KEY);
      return;
    }
    if (op === "=" && hasLiteral) {
      push(include, col, unescapeSqlLiteral(literal));
    } else if ((op === "!=" || op === "<>") && hasLiteral) {
      push(exclude, col, unescapeSqlLiteral(literal));
    } else if (op === "IS" || op === "IS NOT") {
      const key = isTestKey(node.right);
      if (key !== null) push(op === "IS" ? include : exclude, col, key);
    }
  };
  walk(where as WhereNode);
  if (fieldType) {
    for (const values of [include, exclude]) {
      for (const field of Object.keys(values)) {
        values[field] = readBlanks(values[field], fieldType(field));
      }
    }
  }
  return { include, exclude };
};

/** The field's picked values after one more Include or Exclude: the value leaves the other list. */
export const pickFilterValue = (
  active: ActiveFilterValues,
  field: string,
  value: string,
  action: "include" | "exclude",
): { include: string[]; exclude: string[] } => {
  // A null or empty cell picks half of the blank row, so the row splits into its two halves first.
  const halves = (values: string[]) =>
    value === NULL_CELL_KEY || value === EMPTY_TEXT_KEY
      ? values.flatMap((v) => (v === MISSING_VALUE_KEY ? [NULL_CELL_KEY, EMPTY_TEXT_KEY] : [v]))
      : values;
  const include = halves(active.include[field] ?? []).filter((v) => v !== value);
  const exclude = halves(active.exclude[field] ?? []).filter((v) => v !== value);
  (action === "include" ? include : exclude).push(value);
  return { include, exclude };
};

type AstNode = WhereNode & { type?: string; parentheses?: boolean };

const PICK_OPERATORS = new Set(["=", "!=", "<>", "IS", "IS NOT"]);

/** Every operand under `node` that reads `field`, at any depth. */
export const fieldOperands = (
  node: unknown,
  field: string,
  fieldOf: FieldOfOperand = plainColumn,
): WhereOperand[] => {
  if (!node || typeof node !== "object") return [];
  const own = node as AstNode;
  const found =
    (own.type === "column_ref" || own.type === "function") && fieldOf(own) === field ? [own] : [];
  return [
    ...found,
    ...Object.values(node).flatMap((child) => fieldOperands(child, field, fieldOf)),
  ];
};

const readsAnyColumn = (node: unknown): boolean =>
  !!node &&
  typeof node === "object" &&
  ((node as AstNode).type === "column_ref" || Object.values(node).some(readsAnyColumn));

/**
 * True when the field's conditions are one top-level AND part that picks values of that field alone, written as one condition or one bracketed group, so replacing that part replaces them all.
 * With `whole`, a WHERE made only of such picks, unbracketed, counts too: it is swapped whole.
 */
export const isOwnFieldGroup = (
  where: unknown,
  field: string,
  fieldOf: FieldOfOperand = plainColumn,
  whole = false,
): boolean => {
  const parts: AstNode[] = [];
  const split = (node: AstNode | undefined) => {
    if (!node) return;
    if (!node.parentheses && String(node.operator ?? "").toUpperCase() === "AND") {
      split(node.left);
      split(node.right);
    } else parts.push(node);
  };
  split(where as AstNode);
  const own = parts.filter((part) => fieldOperands(part, field, fieldOf).length > 0);
  // A NOT, another field or a range in the part means it is no plain pick.
  const picksOnly = (node: AstNode | undefined): boolean => {
    const op = String(node?.operator ?? "").toUpperCase();
    if (op === "AND" || op === "OR") return picksOnly(node?.left) && picksOnly(node?.right);
    return (
      PICK_OPERATORS.has(op) &&
      !!node?.left &&
      fieldOf(node.left) === field &&
      !readsAnyColumn(node.right)
    );
  };
  if (whole && own.length === parts.length && own.every(picksOnly)) return true;
  if (own.length !== 1) return false;
  const [part] = own;
  const op = String(part.operator ?? "").toUpperCase();
  return picksOnly(part) && (!!part.parentheses || (op !== "AND" && op !== "OR"));
};
