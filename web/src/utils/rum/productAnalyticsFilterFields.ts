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

// The filter-field rules the shared filter bar needs, kept apart so it does not load the analytics model.
import type { SessionField } from "./productAnalyticsModel";

export const MAX_KEY_LENGTH = 1024 as const;
export const MAX_REGEX_LENGTH = 256;

/** Session fields Filter all steps can use; env and version stay page-wide. */
export const FILTER_FIELDS: readonly SessionField[] = [
  "geo_info_country",
  "geo_info_city",
  "user_agent_user_agent_family",
  "user_agent_os_family",
  "user_agent_device_family",
  "usr_id",
  "usr_email",
  "usr_anonymous_id",
];
export const MAX_ATTRIBUTE_LENGTH = 128;
// Mirrors the server: what ingest's flattening writes; `_` columns are internal.
const FILTER_COLUMN = /^[a-z0-9][a-z0-9_]*$/;
const PAGE_WIDE_FIELDS = ["env", "version"];

const RUST_ESCAPE_LETTERS = new Set("dDwWsSbBAznrtfvaxuUpP");
const RUST_CLASS_BAD_ESCAPES = new Set("bBAz");
const RUST_FLAGS = /^[imsxuUR]*(-[imsxuUR]+)?$/;
const GROUP_OPEN = /^\(\?(P?<\w+>|[imsxuUR-]*[:)])?/;
const COUNTED_REPETITION = /^\{\d+(,\d*)?\}/;
// The only one-letter Unicode classes are the general categories, in either case.
const PROPERTY_LETTER = /^[CLMNPSZ]$/i;
const HEX_ESCAPE_DIGITS: Record<string, number> = { x: 2, u: 4, U: 8 };

type RustProblem = "backreference" | "unsupported" | "invalid";

// The engine accepts only literals as class range bounds, so `[\d-z]` fails there while JS compiles it.
interface ClassRange {
  from: "literal" | "class" | null;
  dash: boolean;
}

const escapeProblem = (n: string, depth: number): RustProblem | null => {
  if (/[1-9]/.test(n) || n === "k") return "backreference";
  if (/[0-9A-Za-z]/.test(n) && !RUST_ESCAPE_LETTERS.has(n)) return "unsupported";
  return depth > 0 && RUST_CLASS_BAD_ESCAPES.has(n) ? "unsupported" : null;
};

const flagProblem = (open: string): RustProblem | null => {
  if (!open.startsWith("(?") || open.includes("<")) return null;
  const flags = open.slice(2, -1);
  if (!flags && open.endsWith(":")) return null;
  const letters = flags.replace("-", "");
  return RUST_FLAGS.test(flags) && letters && new Set(letters).size === letters.length
    ? null
    : "invalid";
};

const classRangeProblem = (range: ClassRange, bound: "literal" | "class"): RustProblem | null => {
  if (!range.dash) {
    range.from = bound;
    return null;
  }
  const bad = range.from === "class" || bound === "class";
  range.from = null;
  range.dash = false;
  return bad ? "unsupported" : null;
};

// Rust reads `]` right after `[` or `[^` as a literal, and `[` inside a class opens a nested class.
const classOpenLength = (value: string, i: number): number => {
  const neg = value[i + 1] === "^" ? 1 : 0;
  return 1 + neg + (value[i + 1 + neg] === "]" ? 1 : 0);
};

// The engine takes a hex escape only when it names a Unicode scalar value, so surrogates and values past U+10FFFF fail.
const isScalarHex = (hex: string): boolean => {
  if (!/^[0-9a-f]+$/i.test(hex)) return false;
  const cp = parseInt(hex, 16);
  return cp <= 0x10ffff && (cp < 0xd800 || cp > 0xdfff);
};

// Length of the escape at `i`, or 0 when the engine cannot parse it: a bad brace or hex body, or `\p` without a class.
const escapeLength = (value: string, i: number): number => {
  const n = value[i + 1] ?? "";
  if (/[pPxuU]/.test(n) && value[i + 2] === "{") {
    const close = value.indexOf("}", i + 3);
    if (close <= i + 3) return 0;
    return n in HEX_ESCAPE_DIGITS && !isScalarHex(value.slice(i + 3, close)) ? 0 : close - i + 1;
  }
  if (/[pP]/.test(n)) return PROPERTY_LETTER.test(value[i + 2] ?? "") ? 3 : 0;
  const digits = HEX_ESCAPE_DIGITS[n];
  if (!digits) return 2;
  const hex = value.slice(i + 2, i + 2 + digits);
  return hex.length === digits && isScalarHex(hex) ? digits + 2 : 0;
};

// Returns where a pattern breaks the engine's Rust regex syntax, which lacks lookaround, backreferences and many JS escapes.
const rustSyntaxProblem = (value: string): RustProblem | null => {
  let depth = 0;
  let atom = false;
  const range: ClassRange = { from: null, dash: false };
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    const rest = value.slice(i);
    if (c === "\\") {
      const n = value[i + 1] ?? "";
      const bad =
        escapeProblem(n, depth) ??
        (depth > 0 ? classRangeProblem(range, /[dDwWsSpP]/.test(n) ? "class" : "literal") : null);
      if (bad) return bad;
      const step = escapeLength(value, i);
      if (!step) return "invalid";
      i += step - 1;
      atom = true;
      continue;
    }
    if (depth > 0) {
      const posix = rest.startsWith("[:") ? rest.indexOf(":]") : -1;
      if (posix > 0 || c === "]" || c === "[") Object.assign(range, { from: null, dash: false });
      if (posix > 0) i += posix + 1;
      else if (c === "]") depth--;
      else if (c === "[") {
        depth++;
        i += classOpenLength(value, i) - 1;
      } else if (c === "-" && range.from && !range.dash && value[i + 1] !== "]") range.dash = true;
      else {
        const bad = classRangeProblem(range, "literal");
        if (bad) return bad;
      }
      atom = true;
      continue;
    }
    if (c === "[") {
      i += classOpenLength(value, i) - 1;
      depth = 1;
      Object.assign(range, { from: null, dash: false });
    } else if (c === "(") {
      if (/^\(\?<?[=!]/.test(rest)) return "unsupported";
      const open = GROUP_OPEN.exec(rest)?.[0] ?? "(";
      const bad = flagProblem(open);
      if (bad) return bad;
      i += open.length - 1;
    } else if (c === "{" && (!atom || !COUNTED_REPETITION.test(rest))) return "unsupported";
    atom = c !== "(" && c !== "|";
  }
  return depth > 0 ? "invalid" : null;
};

export function regexProblem(
  value: string,
): "length" | "backreference" | "unsupported" | "invalid" | null {
  if (!value || value.length > MAX_REGEX_LENGTH) return "length";
  const rust = rustSyntaxProblem(value);
  if (rust) return rust;
  try {
    new RegExp(
      value
        .replace(/\(\?[imsxuUR-]+\)/g, "")
        .replace(/\(\?[imsxuUR-]+:/g, "(?:")
        .replace(/\(\?P</g, "(?<"),
    );
  } catch {
    return "invalid";
  }
  return null;
}

/** A stream column Filter all steps can use beyond the built-in fields; env and version stay page-wide. */
export function isFilterColumn(name: string): boolean {
  return (
    name.length <= MAX_ATTRIBUTE_LENGTH &&
    FILTER_COLUMN.test(name) &&
    !FILTER_FIELDS.includes(name as SessionField) &&
    !PAGE_WIDE_FIELDS.includes(name)
  );
}
