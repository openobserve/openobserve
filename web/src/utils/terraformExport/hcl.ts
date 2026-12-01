// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { alignedLines, quote } from "@/utils/terraform/hcl";

/** An object to name: `name` is its display name, `id` breaks ties and stands in for an unusable name. */
export interface NameSource {
  id: string;
  name: string;
}

/** HCL source written as is: a reference, a variable or a function call. */
export class HclExpr {
  constructor(readonly text: string) {}
}

/** `fn(arg)`, with `arg` rendered at the call's indentation. */
export class HclCall {
  constructor(
    readonly fn: string,
    readonly arg: HclValue,
  ) {}
}

/** A quoted string mixing literal text and `${...}` interpolations. */
export class HclTemplate {
  constructor(readonly parts: readonly (string | HclExpr)[]) {}
}

export type HclValue =
  | string
  | number
  | boolean
  | HclExpr
  | HclCall
  | HclTemplate
  | readonly HclValue[]
  | { readonly [key: string]: HclValue };

export type HclEntry =
  | { kind: "attr"; name: string; value: HclValue }
  | { kind: "block"; name: string; labels: readonly string[]; body: HclBody };

/** Attributes and nested blocks in the order they are added. */
export class HclBody {
  readonly entries: HclEntry[] = [];

  get empty(): boolean {
    return this.entries.length === 0;
  }

  /** Sets `name` unless the value is absent, empty, or equal to `fallback`, the provider's default. */
  attr(name: string, value: HclValue | null | undefined, fallback?: HclValue): this {
    if (isAbsent(value) || (fallback !== undefined && sameValue(value, fallback))) return this;
    this.entries.push({ kind: "attr", name, value });
    return this;
  }

  /** Sets `name` whenever the value is defined, an empty string included. */
  keep(name: string, value: HclValue | undefined): this {
    if (value !== undefined) this.entries.push({ kind: "attr", name, value });
    return this;
  }

  /** Adds a nested block; a block left empty is dropped. */
  block(name: string, build: (body: HclBody) => void, labels: readonly string[] = []): this {
    const body = new HclBody();
    build(body);
    if (!body.empty) this.entries.push({ kind: "block", name, labels, body });
    return this;
  }
}

/** A double-quoted HCL string literal holding `value` verbatim; shared with the alert and SLO exports. */
export const hclString = quote;

/** A single-quoted POSIX shell word holding `value` verbatim. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** `value` reduced to `[a-z0-9_]`, starting with a letter or `_`; empty when nothing usable is left. */
export function sanitizeName(value: string): string {
  const base = value
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!base) return "";
  return /^[0-9]/.test(base) ? `r_${base}` : base;
}

const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const INDENT = "  ";
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]*$/;
// A bare `for` opens a for expression and the others read as values, so these keys stay quoted.
const KEYWORDS = new Set(["for", "in", "if", "true", "false", "null"]);
const INLINE_LIST_WIDTH = 80;

const isPlainObject = (value: unknown): value is { readonly [key: string]: HclValue } =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  !(value instanceof HclExpr) &&
  !(value instanceof HclCall) &&
  !(value instanceof HclTemplate);

function isAbsent(value: HclValue | null | undefined): value is null | undefined {
  if (value === null || value === undefined || value === "") return true;
  if (typeof value === "number") return !Number.isFinite(value);
  if (Array.isArray(value)) return value.length === 0;
  return isPlainObject(value) && Object.keys(value).length === 0;
}

function sameValue(a: HclValue, b: HclValue): boolean {
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((v, i) => sameValue(v, b[i]));
  return a === b;
}

/** Address names keyed by `id`; sorting by name then id keeps the `_2`, `_3`… suffixes stable. */
export function assignNames(sources: readonly NameSource[]): Map<string, string> {
  const ordered = [...sources].sort((a, b) => compare(a.name, b.name) || compare(a.id, b.id));
  const used = new Set<string>();
  const names = new Map<string, string>();
  for (const source of ordered) {
    const base = sanitizeName(source.name) || sanitizeName(source.id) || "r";
    let candidate = base;
    for (let n = 2; used.has(candidate); n++) candidate = `${base}_${n}`;
    used.add(candidate);
    names.set(source.id, candidate);
  }
  return names;
}

/** Plain JSON as an HCL value; `null` becomes the `null` keyword and an embedded HclExpr stays as is. */
export function fromJson(value: unknown): HclValue {
  if (value === null || value === undefined) return new HclExpr("null");
  if (value instanceof HclExpr) return value;
  if (Array.isArray(value)) return value.map(fromJson);
  if (typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fromJson(v)]));
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "string")
    return value;
  return String(value);
}

/** `jsonencode(...)` of a JSON document, so the document stays editable as HCL. */
export function jsonencode(value: unknown): HclCall {
  return new HclCall("jsonencode", fromJson(value));
}

function renderTemplate(template: HclTemplate): string {
  const body = template.parts
    .map((part) => (part instanceof HclExpr ? `\${${part.text}}` : hclString(part).slice(1, -1)))
    .join("");
  return `"${body}"`;
}

function renderKey(key: string): string {
  return IDENTIFIER.test(key) && !KEYWORDS.has(key) ? key : hclString(key);
}

function renderList(values: readonly HclValue[], indent: string): string {
  if (values.length === 0) return "[]";
  const items = values.map((value) => renderValue(value, indent + INDENT));
  const inline = `[${items.join(", ")}]`;
  if (!items.some((item) => item.includes("\n")) && inline.length <= INLINE_LIST_WIDTH)
    return inline;
  return `[\n${items.map((item) => `${indent}${INDENT}${item},`).join("\n")}\n${indent}]`;
}

function renderObject(value: { readonly [key: string]: HclValue }, indent: string): string {
  const keys = Object.keys(value);
  if (keys.length === 0) return "{}";
  const lines = keys.map((key) => [renderKey(key), renderValue(value[key], indent + INDENT)]);
  return `{\n${alignLines(lines, indent + INDENT).join("\n")}\n${indent}}`;
}

/** One HCL value at `indent`; nested lists and objects open on this line and close at `indent`. */
export function renderValue(value: HclValue, indent = ""): string {
  if (typeof value === "string") return hclString(value);
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (typeof value === "boolean") return String(value);
  if (value instanceof HclExpr) return value.text;
  if (value instanceof HclCall) return `${value.fn}(${renderValue(value.arg, indent)})`;
  if (value instanceof HclTemplate) return renderTemplate(value);
  if (Array.isArray(value)) return renderList(value, indent);
  return renderObject(value as { readonly [key: string]: HclValue }, indent);
}

const alignLines = (pairs: readonly string[][], indent: string): string[] =>
  alignedLines(
    pairs.map(([left, right]) => ({ left, right })),
    indent,
  );

function renderEntries(body: HclBody, indent: string): string[] {
  const out: string[] = [];
  let attrs: string[][] = [];
  const flushAttrs = () => {
    if (attrs.length) out.push(...alignLines(attrs, indent));
    attrs = [];
  };
  for (const entry of body.entries) {
    if (entry.kind === "attr") {
      attrs.push([entry.name, renderValue(entry.value, indent)]);
      continue;
    }
    flushAttrs();
    if (out.length) out.push("");
    out.push(renderBlock(entry.name, entry.labels, entry.body, indent));
  }
  flushAttrs();
  return out;
}

/** `name "label" { ... }` at `indent`, with a blank line before each nested block. */
export function renderBlock(
  name: string,
  labels: readonly string[],
  body: HclBody,
  indent = "",
): string {
  const head = [name, ...labels.map(hclString)].join(" ");
  if (body.empty) return `${indent}${head} {}`;
  return [`${indent}${head} {`, ...renderEntries(body, indent + INDENT), `${indent}}`].join("\n");
}
