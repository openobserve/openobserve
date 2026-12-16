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

export interface FilterField {
  name: string;
  type: "number" | "string";
}

type TokenKind = "word" | "str" | "dstr" | "op" | "lp" | "rp" | "comma";

interface Token {
  t: TokenKind;
  text: string;
  start: number;
  end: number;
  open?: boolean;
}

export interface Ref {
  name: string;
  start: number;
  end: number;
}

export interface Value {
  text: string;
  start: number;
  end: number;
  quoted: boolean;
}

export interface Join {
  op: "AND" | "OR";
  start: number;
  end: number;
  implicit?: boolean;
}

export type Node =
  | {
      k: "cond";
      start: number;
      end: number;
      field: Ref;
      op: { text: string; start: number; end: number };
      values: Value[];
      list: boolean;
      noValue?: boolean;
    }
  | {
      k: "fn";
      start: number;
      end: number;
      name: string;
      field?: Ref;
      values: Value[];
      open: boolean;
    }
  | { k: "text"; start: number; end: number; text: string; negated: boolean }
  | { k: "label"; start: number; end: number; field: Ref }
  | { k: "sql"; start: number; end: number }
  | { k: "not"; start: number; end: number; child: Node }
  | {
      k: "group";
      start: number;
      end: number;
      items: Node[];
      joins: Join[];
      closed: boolean;
    };

export type Group = Extract<Node, { k: "group" }>;
export type Cond = Extract<Node, { k: "cond" }>;

export interface WhereClause {
  /** Where the WHERE keyword starts, so a clause left with no condition can take it out too. */
  keyword: number;
  /** Right after the keyword. */
  start: number;
  /** Where the next clause, a closing bracket or a semicolon starts, else the end of the text. */
  end: number;
}

const OPS = [">=", "<=", "!=", "<>", "==", "=", ">", "<"];
const TEXT_FNS = new Set([
  "match_all",
  "match_all_raw",
  "match_all_raw_ignore_case",
  "fuzzy_match_all",
]);
export const FIELD_FNS = new Set([
  "str_match",
  "str_match_ignore_case",
  "re_match",
  "re_not_match",
  "fuzzy_match",
]);
const OP_WORDS = ["IN", "LIKE", "ILIKE", "IS"];
const SINGLE: Record<string, TokenKind> = { "(": "lp", ")": "rp", ",": "comma" };
const CLAUSE_AFTER_WHERE =
  /(?:group|order)\s+by\b|(?:having|limit|offset|union|intersect|except|window|qualify)\b/iy;
const WORD = /[A-Za-z_]\w*/y;

export const startsStatement = (text: string): boolean =>
  /^\s*\(*\s*(select|with|explain)[\s(]/i.test(text);

/** Where a quoted run that opens at `at` ends; a doubled quote stays inside it. */
function quotedEnd(text: string, at: number): { end: number; closed: boolean } {
  const ch = text[at];
  let end = at + 1;
  while (end < text.length) {
    if (text[end] === ch && text[end + 1] === ch) {
      end += 2;
      continue;
    }
    end++;
    if (text[end - 1] === ch) return { end, closed: true };
  }
  return { end, closed: false };
}

/** The end of a comment that opens at `at`, or -1 when none does. */
function commentEnd(text: string, at: number): number {
  if (text.startsWith("--", at)) {
    const line = text.indexOf("\n", at);
    return line < 0 ? text.length : line + 1;
  }
  if (!text.startsWith("/*", at)) return -1;
  const close = text.indexOf("*/", at + 2);
  return close < 0 ? text.length : close + 2;
}

/** The WHERE clauses of a statement outside brackets; a sub-query's own WHERE stays with the SQL menus. */
export function whereClauses(text: string): WhereClause[] {
  const out: WhereClause[] = [];
  let open: { keyword: number; start: number } | null = null;
  const close = (end: number) => {
    if (open) out.push({ ...open, end });
    open = null;
  };
  let depth = 0;
  let at = 0;
  while (at < text.length) {
    const ch = text[at];
    const comment = commentEnd(text, at);
    if (comment >= 0) {
      at = comment;
      continue;
    }
    if (ch === "'" || ch === '"') {
      at = quotedEnd(text, at).end;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if ((ch === ")" || ch === ";") && depth === 0) close(at);
    else if (/[A-Za-z_]/.test(ch) && !/[\w$.]/.test(text[at - 1] ?? "")) {
      WORD.lastIndex = at;
      const word = WORD.exec(text)![0];
      CLAUSE_AFTER_WHERE.lastIndex = at;
      if (depth === 0 && word.toLowerCase() === "where") {
        close(at);
        open = { keyword: at, start: at + word.length };
      } else if (depth === 0 && CLAUSE_AFTER_WHERE.test(text)) close(at);
      at += word.length;
      continue;
    }
    at++;
  }
  close(text.length);
  return out;
}

function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let at = 0;
  while (at < text.length) {
    const ch = text[at];
    if (/\s/.test(ch)) {
      at++;
      continue;
    }
    const start = at;
    if (ch === "'" || ch === '"') {
      const { end, closed } = quotedEnd(text, at);
      const kind = ch === "'" ? "str" : "dstr";
      out.push({ t: kind, text: text.slice(start, end), start, end, open: !closed });
      at = end;
      continue;
    }
    if (SINGLE[ch]) {
      out.push({ t: SINGLE[ch], text: ch, start, end: at + 1 });
      at++;
      continue;
    }
    const op = OPS.find((one) => text.startsWith(one, at));
    if (op) {
      out.push({ t: "op", text: op, start, end: at + op.length });
      at += op.length;
      continue;
    }
    let end = at;
    while (end < text.length && !/[\s()'",=<>!]/.test(text[end])) end++;
    if (end === at) end = at + 1;
    out.push({ t: "word", text: text.slice(at, end), start, end });
    at = end;
  }
  return out;
}

const asValue = (tok: Token): Value => {
  if (tok.t !== "str" && tok.t !== "dstr")
    return { text: tok.text, start: tok.start, end: tok.end, quoted: false };
  const inner = tok.text
    .slice(1, tok.open ? undefined : -1)
    .replace(/''/g, "'")
    .replace(/""/g, '"');
  return { text: inner, start: tok.start, end: tok.end, quoted: true };
};

/** A lenient reader of the logs filter: it never fails, so half-typed text still gets colours and menus. */
export function makeReader(fields: FilterField[]) {
  const byLower = new Map(fields.map((field) => [field.name.toLowerCase(), field]));
  const known = (name: string) => byLower.get(name.toLowerCase());

  /** Reads from `from` to the end of `raw`: the whole filter, or a statement cut after its WHERE clause. */
  function parse(raw: string, from = 0): Group {
    const where = /^\s*where\s+/i.exec(raw.slice(from));
    const offset = from + (where ? where[0].length : 0);
    const toks = tokenize(raw.slice(offset)).map((tok) => ({
      ...tok,
      start: tok.start + offset,
      end: tok.end + offset,
    }));
    let at = 0;
    const peek = (ahead = 0): Token | undefined => toks[at + ahead];
    const isKw = (tok: Token | undefined, ...words: string[]) =>
      tok?.t === "word" && words.includes(tok.text.toUpperCase());

    function expr(nested: boolean, start: number): Group {
      const items: Node[] = [];
      const joins: Join[] = [];
      while (at < toks.length) {
        const tok = toks[at];
        if (tok.t === "rp") {
          at++;
          if (nested) return { k: "group", start, end: tok.end, items, joins, closed: true };
          items.push({ k: "sql", start: tok.start, end: tok.end });
          continue;
        }
        if (items.length) {
          const last = items[items.length - 1];
          if (isKw(tok, "AND", "OR")) {
            const op = tok.text.toUpperCase() as "AND" | "OR";
            joins.push({ op, start: tok.start, end: tok.end });
            at++;
            // A bracket right after AND/OR closes the group, leaving the join dangling.
            if (at >= toks.length || toks[at].t === "rp") continue;
          } else joins.push({ op: "AND", start: last.end, end: last.end, implicit: true });
        }
        items.push(term());
      }
      const itemsEnd = items.length ? items[items.length - 1].end : start;
      const joinsEnd = joins.length ? joins[joins.length - 1].end : itemsEnd;
      return { k: "group", start, end: Math.max(itemsEnd, joinsEnd), items, joins, closed: false };
    }

    function restOfComparison(): number {
      let end = toks[at]?.end ?? 0;
      let depth = 0;
      while (at < toks.length) {
        const tok = toks[at];
        if (depth === 0 && (isKw(tok, "AND", "OR") || tok.t === "rp")) break;
        if (tok.t === "lp") depth++;
        if (tok.t === "rp") depth--;
        end = tok.end;
        at++;
      }
      return end;
    }

    function call(name: Token): Node {
      at++;
      const args: Token[][] = [[]];
      let depth = 1;
      let end = name.end + 1;
      while (at < toks.length) {
        const tok = toks[at++];
        end = tok.end;
        if (tok.t === "lp") depth++;
        if (tok.t === "rp" && --depth === 0) break;
        if (tok.t === "comma" && depth === 1) args.push([]);
        else args[args.length - 1].push(tok);
      }
      const lower = name.text.toLowerCase();
      if (!TEXT_FNS.has(lower) && !FIELD_FNS.has(lower)) {
        // Any other call is SQL, kept with what it is compared to.
        const compared = peek()?.t === "op" || isKw(peek(), "LIKE", "ILIKE", "IN", "IS", "NOT");
        return { k: "sql", start: name.start, end: compared ? restOfComparison() : end };
      }
      const single = (arg: Token[]) => (arg.length === 1 ? arg[0] : null);
      const withField = FIELD_FNS.has(lower);
      const fieldTok = withField ? single(args[0]) : null;
      const values = (withField ? args.slice(1) : args)
        .map(single)
        .filter((tok): tok is Token => !!tok && tok.t !== "comma")
        .map(asValue);
      const field = fieldTok
        ? { name: fieldTok.text, start: fieldTok.start, end: fieldTok.end }
        : undefined;
      return { k: "fn", start: name.start, end, name: name.text, field, values, open: depth > 0 };
    }

    function valueList(): { values: Value[]; end: number } {
      const values: Value[] = [];
      let end = toks[at].end;
      at++;
      while (at < toks.length) {
        const tok = toks[at];
        if (tok.t === "rp") {
          at++;
          return { values, end: tok.end };
        }
        if (isKw(tok, "AND", "OR")) break;
        at++;
        end = tok.end;
        if (tok.t !== "comma") values.push(asValue(tok));
      }
      return { values, end };
    }

    function valueAfter(field: Ref, op: Cond["op"]): Node {
      const tok = peek();
      const base = { k: "cond" as const, start: field.start, field, op, list: false };
      if (!tok || tok.t === "rp" || tok.t === "op" || isKw(tok, "AND", "OR"))
        return { ...base, end: op.end, values: [], noValue: true };
      // A sub-query or an expression is SQL.
      if (tok.t === "lp") return { k: "sql", start: field.start, end: restOfComparison() };
      at++;
      return { ...base, end: tok.end, values: [asValue(tok)] };
    }

    function wordOperator(field: Ref, first: Token): Node {
      const words = [first];
      const head = first.text.toUpperCase();
      if ((head === "NOT" || head === "IS") && isKw(peek(1), "IN", "LIKE", "ILIKE", "NOT", "NULL"))
        words.push(peek(1)!);
      if (words.length === 2 && words[1].text.toUpperCase() === "NOT" && isKw(peek(2), "NULL"))
        words.push(peek(2)!);
      at += words.length;
      const op = {
        text: words.map((word) => word.text.toUpperCase()).join(" "),
        start: words[0].start,
        end: words[words.length - 1].end,
      };
      const base = { k: "cond" as const, start: field.start, field, op };
      if (/NULL$/.test(op.text)) return { ...base, end: op.end, values: [], list: false };
      if (!/IN$/.test(op.text)) return valueAfter(field, op);
      if (peek()?.t !== "lp")
        return { ...base, end: op.end, values: [], list: true, noValue: true };
      const list = valueList();
      const noValue = !list.values.length;
      return { ...base, end: list.end, values: list.values, list: true, noValue };
    }

    function comparison(fieldTok: Token): Node {
      const name = fieldTok.t === "dstr" ? fieldTok.text.slice(1, -1) : fieldTok.text;
      const field: Ref = { name, start: fieldTok.start, end: fieldTok.end };
      const opTok = toks[at];
      if (opTok.t === "word") return wordOperator(field, opTok);
      at++;
      return valueAfter(field, { text: opTok.text, start: opTok.start, end: opTok.end });
    }

    function wordTerm(tok: Token): Node {
      const next = peek(1);
      if (next?.t === "lp" && next.start === tok.end) {
        at++;
        return call(tok);
      }
      const notOp = isKw(next, "NOT") && isKw(peek(2), "IN", "LIKE", "ILIKE");
      if (next?.t === "op" || isKw(next, ...OP_WORDS) || notOp) {
        at++;
        return comparison(tok);
      }
      at++;
      if (known(tok.text)) {
        const field = { name: tok.text, start: tok.start, end: tok.end };
        return { k: "label", start: tok.start, end: tok.end, field };
      }
      const negated = tok.text.startsWith("-") && tok.text.length > 1;
      const text = negated ? tok.text.slice(1) : tok.text;
      return { k: "text", start: tok.start, end: tok.end, text, negated };
    }

    function term(): Node {
      const tok = toks[at];
      if (isKw(tok, "NOT") && peek(1)?.t !== "op") {
        at++;
        if (at >= toks.length || toks[at].t === "rp") {
          const field = { name: "NOT", start: tok.start, end: tok.end };
          return { k: "label", start: tok.start, end: tok.end, field };
        }
        const child = term();
        return { k: "not", start: tok.start, end: child.end, child };
      }
      if (tok.t === "lp") {
        at++;
        return expr(true, tok.start);
      }
      if (tok.t === "dstr") {
        const next = peek(1);
        if (next?.t === "op" || isKw(next, ...OP_WORDS, "NOT")) {
          at++;
          return comparison(tok);
        }
      }
      if (tok.t === "str" || tok.t === "dstr") {
        at++;
        return {
          k: "text",
          start: tok.start,
          end: tok.end,
          text: asValue(tok).text,
          negated: false,
        };
      }
      if (tok.t === "word") return wordTerm(tok);
      // An operator or a comma with nothing before it stays SQL.
      at++;
      return { k: "sql", start: tok.start, end: tok.end };
    }

    return expr(false, offset);
  }

  return { parse, known, fields };
}

export type Reader = ReturnType<typeof makeReader>;

/** A search function still missing its field or its text. */
export function fnOpen(node: Extract<Node, { k: "fn" }>): boolean {
  if (node.open || !node.values.length || node.values.every((one) => !one.text)) return true;
  return FIELD_FNS.has(node.name.toLowerCase()) && !node.field?.name;
}
