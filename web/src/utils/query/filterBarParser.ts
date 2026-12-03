// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import {
  emptyFilterGroup,
  groupAndRuns,
  newFilterId,
  type FilterCondition,
  type FilterConnector,
  type FilterGroup,
  type FilterNode,
  type FilterOperatorId,
  type FilterRawNode,
} from "@/utils/query/filterBar";

type TokenKind =
  "ident" | "string" | "number" | "op" | "concat" | "lparen" | "rparen" | "comma" | "other";

interface Token {
  kind: TokenKind;
  text: string;
  /** A double-quoted identifier, which is never a keyword, function or boolean. */
  quoted?: boolean;
  /** Offsets in the source, so a part the bar cannot draw keeps its text as typed. */
  start: number;
  end: number;
}

const COMPARISON: Record<string, FilterOperatorId> = {
  "=": "eq",
  "==": "eq",
  "!=": "neq",
  "<>": "neq",
  ">": "gt",
  ">=": "gte",
  "<": "lt",
  "<=": "lte",
};

const FUNCTION_OPERATORS: Record<string, FilterOperatorId> = {
  str_match: "contains",
  str_match_ignore_case: "contains_ci",
  re_match: "regex",
  re_not_match: "not_regex",
  regexp_like: "regex",
};

const TOKEN_PATTERN =
  /\s*(?:('(?:[^']|'')*')|("(?:[^"]|"")*")|(-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)\b|(>=|<=|!=|<>|==|=|>|<)|(\|\|)|(\()|(\))|(,)|([A-Za-z_][A-Za-z0-9_]*))/y;

const WHITESPACE = /\s*/y;

// Lenient: an unknown character is one `other` token, and an unclosed quote runs to the end.
const tokenize = (text: string, lenient = false): Token[] | null => {
  const tokens: Token[] = [];
  TOKEN_PATTERN.lastIndex = 0;
  while (TOKEN_PATTERN.lastIndex < text.length) {
    WHITESPACE.lastIndex = TOKEN_PATTERN.lastIndex;
    WHITESPACE.exec(text);
    const start = WHITESPACE.lastIndex;
    if (start >= text.length) break;
    const match = TOKEN_PATTERN.exec(text);
    if (!match) {
      if (!lenient) return null;
      const end = /['"]/.test(text[start]) ? text.length : start + 1;
      tokens.push({ kind: "other", text: text.slice(start, end), start, end });
      TOKEN_PATTERN.lastIndex = end;
      continue;
    }
    const at = { start, end: TOKEN_PATTERN.lastIndex };
    const [, str, quoted, num, op, concat, lparen, rparen, comma, ident] = match;
    if (str !== undefined)
      tokens.push({ kind: "string", text: str.slice(1, -1).replace(/''/g, "'"), ...at });
    else if (quoted !== undefined)
      tokens.push({
        kind: "ident",
        text: quoted.slice(1, -1).replace(/""/g, '"'),
        quoted: true,
        ...at,
      });
    else if (num !== undefined) tokens.push({ kind: "number", text: num, ...at });
    else if (op !== undefined) tokens.push({ kind: "op", text: op, ...at });
    else if (concat !== undefined) tokens.push({ kind: "concat", text: concat, ...at });
    else if (lparen !== undefined) tokens.push({ kind: "lparen", text: "(", ...at });
    else if (rparen !== undefined) tokens.push({ kind: "rparen", text: ")", ...at });
    else if (comma !== undefined) tokens.push({ kind: "comma", text: ",", ...at });
    else tokens.push({ kind: "ident", text: ident, ...at });
  }
  return tokens;
};

/** Splits a LIKE pattern into its literal text and edge `%`s; null when a wildcard or escape sits anywhere else. */
const likeParts = (text: string): { starts: boolean; ends: boolean; inner: string } | null => {
  const ends = text.startsWith("%");
  let inner = "";
  for (let i = ends ? 1 : 0; i < text.length; i++) {
    const char = text[i];
    if (char === "\\") {
      const next = text[++i];
      if (next !== "\\" && next !== "%" && next !== "_") return null;
      inner += next;
    } else if (char === "%") {
      return i === text.length - 1 ? { starts: true, ends, inner } : null;
    } else if (char === "_") return null;
    else inner += char;
  }
  return { starts: false, ends, inner };
};

class Parser {
  private pos = 0;

  /** With `source`, a part the bar cannot draw becomes a locked node instead of failing the whole parse. */
  constructor(
    private readonly tokens: Token[],
    private readonly source?: string,
  ) {}

  parse(): FilterGroup | null {
    const root = emptyFilterGroup();
    if (!this.tokens.length) return root;
    const items = this.expression();
    if (items && this.pos === this.tokens.length) {
      root.items = items;
      return root;
    }
    if (this.source === undefined) return null;
    root.items = [this.locked("AND", this.source)];
    return root;
  }

  private locked(connector: FilterConnector, sql: string): FilterRawNode {
    return { kind: "raw", id: newFilterId(), connector, label: sql, sql };
  }

  private peek(offset = 0): Token | undefined {
    return this.tokens[this.pos + offset];
  }

  private keyword(word: string, offset = 0): boolean {
    const token = this.peek(offset);
    return token?.kind === "ident" && !token.quoted && token.text.toUpperCase() === word;
  }

  private expression(): FilterNode[] | null {
    const items: FilterNode[] = [];
    let connector: FilterConnector = "AND";
    for (;;) {
      const node = this.term(connector);
      if (!node) return null;
      items.push(node);
      if (this.keyword("AND") || this.keyword("OR")) {
        connector = this.tokens[this.pos++].text.toUpperCase() as FilterConnector;
        continue;
      }
      return groupAndRuns(items);
    }
  }

  private term(connector: FilterConnector): FilterNode | null {
    const start = this.pos;
    const node = this.drawnTerm(connector);
    if (this.source === undefined) return node;
    const next = this.peek();
    const ends = !next || next.kind === "rparen" || this.keyword("AND") || this.keyword("OR");
    if (node && ends) return node;
    this.pos = start;
    return this.lockedTerm(connector);
  }

  private drawnTerm(connector: FilterConnector): FilterNode | null {
    if (this.peek()?.kind === "lparen") {
      this.pos++;
      const items = this.expression();
      if (!items || this.peek()?.kind !== "rparen") return null;
      this.pos++;
      if (items.length === 1 && items[0].kind !== "group") return { ...items[0], connector };
      return { kind: "group", id: newFilterId(), connector, items };
    }
    return this.predicate(connector);
  }

  // Runs to the next AND / OR at its own depth; BETWEEN's AND and a CASE … END stay inside the part.
  private lockedTerm(connector: FilterConnector): FilterRawNode | null {
    const start = this.pos;
    let depth = 0;
    let cases = 0;
    let between = false;
    for (let token = this.peek(); token; token = this.peek()) {
      const top = depth === 0 && cases === 0;
      if (top && token.kind === "rparen") break;
      const joins = this.keyword("AND") || this.keyword("OR");
      if (top && joins && this.pos > start) {
        if (!between || !this.keyword("AND")) break;
        between = false;
      } else if (top && this.keyword("BETWEEN")) between = true;
      if (token.kind === "lparen") depth++;
      else if (token.kind === "rparen") depth--;
      else if (this.keyword("CASE")) cases++;
      else if (this.keyword("END") && cases) cases--;
      this.pos++;
    }
    if (this.pos === start) return null;
    const sql = this.source!.slice(this.tokens[start].start, this.tokens[this.pos - 1].end);
    return this.locked(connector, sql);
  }

  private value(): string | null {
    const token = this.peek();
    if (!token) return null;
    if (token.kind === "number") {
      this.pos++;
      return token.text;
    }
    if (token.kind === "ident" && !token.quoted && /^(true|false)$/i.test(token.text)) {
      this.pos++;
      return token.text.toLowerCase();
    }
    return this.text();
  }

  /** A string literal, or literals joined by `||` and maybe bracketed, as `sqlLiteral` writes a `\'`. */
  private text(): string | null {
    const bracketed = this.peek()?.kind === "lparen";
    if (bracketed) this.pos++;
    let text = "";
    for (;;) {
      const token = this.peek();
      if (token?.kind !== "string") return null;
      this.pos++;
      text += token.text;
      if (this.peek()?.kind !== "concat") break;
      this.pos++;
    }
    if (!bracketed) return text;
    if (this.peek()?.kind !== "rparen") return null;
    this.pos++;
    return text;
  }

  private condition(
    connector: FilterConnector,
    field: string,
    operator: FilterOperatorId,
    values: string[],
  ): FilterCondition {
    return { kind: "condition", id: newFilterId(), connector, field, operator, values };
  }

  private functionPredicate(connector: FilterConnector): FilterCondition | null {
    const name = this.peek()!.text.toLowerCase();
    if (name === "match_all") return this.matchAllPredicate(connector);
    const operator = FUNCTION_OPERATORS[name];
    const field = this.peek(2);
    if (
      !operator ||
      this.peek(1)?.kind !== "lparen" ||
      field?.kind !== "ident" ||
      this.peek(3)?.kind !== "comma"
    )
      return null;
    this.pos += 4;
    const value = this.text();
    if (value === null || this.peek()?.kind !== "rparen") return null;
    this.pos++;
    return this.condition(connector, field.text, operator, [value]);
  }

  private matchAllPredicate(connector: FilterConnector): FilterCondition | null {
    this.pos += 2;
    const value = this.text();
    if (value === null || this.peek()?.kind !== "rparen") return null;
    this.pos++;
    return this.condition(connector, "", "match_all", [value]);
  }

  private listPredicate(connector: FilterConnector, field: string, negate: boolean) {
    if (this.peek()?.kind !== "lparen") return null;
    this.pos++;
    const values: string[] = [];
    for (;;) {
      const value = this.value();
      if (value === null) return null;
      values.push(value);
      if (this.peek()?.kind === "comma") {
        this.pos++;
        continue;
      }
      break;
    }
    if (this.peek()?.kind !== "rparen") return null;
    this.pos++;
    return this.condition(connector, field, negate ? "not_in" : "in", values);
  }

  private likePredicate(connector: FilterConnector, field: string, negate: boolean) {
    const pattern = this.text();
    if (pattern === null) return null;
    const parts = likeParts(pattern);
    if (!parts) return null;
    const { starts, ends, inner } = parts;
    if (negate) {
      if (starts && ends) return this.condition(connector, field, "not_contains", [inner]);
      if (starts) return this.condition(connector, field, "not_starts_with", [inner]);
      return ends ? this.condition(connector, field, "not_ends_with", [inner]) : null;
    }
    if (starts && ends) return this.condition(connector, field, "contains", [inner]);
    if (starts) return this.condition(connector, field, "starts_with", [inner]);
    if (ends) return this.condition(connector, field, "ends_with", [inner]);
    return this.condition(connector, field, "eq", [inner]);
  }

  private predicate(connector: FilterConnector): FilterCondition | null {
    const head = this.peek();
    if (head?.kind !== "ident") return null;
    if (this.keyword("NOT") && this.peek(1)?.text.toLowerCase() === "regexp_like") {
      this.pos++;
      const match = this.functionPredicate(connector);
      return match && { ...match, operator: "not_regex" };
    }
    if (this.peek(1)?.kind === "lparen")
      return head.quoted ? null : this.functionPredicate(connector);
    this.pos++;
    const field = head.text;
    const next = this.peek();
    if (next?.kind === "op") {
      this.pos++;
      const value = this.value();
      return value === null
        ? null
        : this.condition(connector, field, COMPARISON[next.text], [value]);
    }
    const negate = this.keyword("NOT");
    if (negate) this.pos++;
    if (this.keyword("IN")) {
      this.pos++;
      return this.listPredicate(connector, field, negate);
    }
    if (this.keyword("LIKE")) {
      this.pos++;
      return this.likePredicate(connector, field, negate);
    }
    if (!negate && this.keyword("IS")) return this.isPredicate(connector, field);
    return null;
  }

  private isPredicate(connector: FilterConnector, field: string): FilterCondition | null {
    const is = this.tokens[this.pos++].text;
    const isNot = this.keyword("NOT");
    let not = is === is.toLowerCase() ? "not" : "NOT";
    if (isNot) not = this.tokens[this.pos++].text;
    if (this.keyword("NULL")) {
      this.pos++;
      return this.condition(connector, field, isNot ? "is_not_null" : "is_null", []);
    }
    if (!this.keyword("TRUE") && !this.keyword("FALSE")) return null;
    const literal = this.tokens[this.pos++].text;
    const condition = this.condition(connector, field, isNot ? "neq" : "eq", [
      literal.toLowerCase(),
    ]);
    return { ...condition, isSpelling: { is, not, literal } };
  }
}

/** Parses a WHERE expression back into a filter tree; null when it uses anything the bar cannot draw. */
export const parseSqlFilter = (text: string): FilterGroup | null => {
  const tokens = tokenize(text.trim());
  return tokens ? new Parser(tokens).parse() : null;
};

/** Never fails: each part the bar cannot draw becomes a locked chip holding its SQL as typed. */
export const parseSqlFilterLocking = (text: string): FilterGroup => {
  const source = text.trim();
  return new Parser(tokenize(source, true) ?? [], source).parse() ?? emptyFilterGroup();
};

const SHORTHAND_PATTERN = /^\s*([A-Za-z_@][\w.@-]*)\s*(!=|>=|<=|=~|!~|=|>|<|:)\s*(.+?)\s*$/;

const SHORTHAND_OPERATORS: Record<string, FilterOperatorId> = {
  "=": "eq",
  ":": "eq",
  "!=": "neq",
  ">": "gt",
  ">=": "gte",
  "<": "lt",
  "<=": "lte",
  "=~": "regex",
  "!~": "not_regex",
};

// Only `\"` and `\\` are escapes here; a regex's `\d` or a path's `\t` keeps its backslash.
const shorthandValue = (rawValue: string): string => {
  const quoted = /^"((?:[^"\\]|\\.)*)"$/.exec(rawValue);
  if (quoted) return quoted[1].replace(/\\(["\\])/g, "$1");
  return rawValue.replace(/^(['"])(.*)\1$/, "$2");
};

/** The name ingestion stores a key under: lower-cased, with anything but letters and digits as `_`. */
export const flattenedFieldName = (name: string): string =>
  name.replace(/[^\p{L}\p{N}]/gu, "_").toLowerCase();

export interface ShorthandFilter {
  field: string;
  operator: FilterOperatorId;
  value: string;
}

/** Reads `field=value`, `field>=10` or `field:value` typed into the bar; null when the text is not that shape. */
export const parseShorthand = (text: string): ShorthandFilter | null => {
  const match = SHORTHAND_PATTERN.exec(text);
  if (!match) return null;
  const [, field, op, rawValue] = match;
  return { field, operator: SHORTHAND_OPERATORS[op], value: shorthandValue(rawValue) };
};
