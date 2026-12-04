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

type TokenKind = "word" | "quoted" | "string" | "lparen" | "rparen" | "dot" | "other";

interface Token {
  kind: TokenKind;
  text: string;
  start: number;
  end: number;
}

/** A condition of the filter: its text span and its tokens [from, to). */
interface Condition {
  start: number;
  end: number;
  from: number;
  to: number;
}

export interface QualifiedField {
  stream: string;
  field: string;
}

const WORD = /[A-Za-z_][A-Za-z0-9_$]*/y;

const isWord = (token: Token | undefined, word: string): boolean =>
  token?.kind === "word" && token.text.toUpperCase() === word;

function closingQuote(sql: string, open: number): number {
  const quote = sql[open];
  for (let i = open + 1; i < sql.length; i++) {
    if (sql[i] !== quote) continue;
    if (sql[i + 1] !== quote) return i;
    i++;
  }
  return -1;
}

// Comments are skipped like whitespace; an unterminated quote or comment gives null.
function tokenize(sql: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (/\s/.test(ch)) {
      i++;
    } else if (ch === "-" && sql[i + 1] === "-") {
      const newline = sql.indexOf("\n", i);
      i = newline === -1 ? sql.length : newline + 1;
    } else if (ch === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      if (close === -1) return null;
      i = close + 2;
    } else if (ch === "'" || ch === '"' || ch === "`") {
      const end = closingQuote(sql, i);
      if (end === -1) return null;
      const text = sql
        .slice(i + 1, end)
        .split(ch + ch)
        .join(ch);
      tokens.push({ kind: ch === "'" ? "string" : "quoted", text, start: i, end: end + 1 });
      i = end + 1;
    } else if (ch === "(" || ch === ")" || ch === ".") {
      const kind = ch === "(" ? "lparen" : ch === ")" ? "rparen" : "dot";
      tokens.push({ kind, text: ch, start: i, end: i + 1 });
      i++;
    } else {
      WORD.lastIndex = i;
      const word = WORD.exec(sql)?.[0];
      const text = word ?? ch;
      tokens.push({ kind: word ? "word" : "other", text, start: i, end: i + text.length });
      i += text.length;
    }
  }
  return tokens;
}

/** Splits a filter into its conditions, the operands of its AND, OR and NOT. */
class ConditionSplitter {
  readonly conditions: Condition[] = [];
  private i = 0;

  constructor(private readonly tokens: Token[]) {}

  split(): Condition[] | null {
    return this.parseOr() && this.i === this.tokens.length ? this.conditions : null;
  }

  private parseOr(): boolean {
    if (!this.parseAnd()) return false;
    while (isWord(this.tokens[this.i], "OR")) {
      this.i++;
      if (!this.parseAnd()) return false;
    }
    return true;
  }

  private parseAnd(): boolean {
    if (!this.parseNot()) return false;
    while (isWord(this.tokens[this.i], "AND")) {
      this.i++;
      if (!this.parseNot()) return false;
    }
    return true;
  }

  private parseNot(): boolean {
    if (!isWord(this.tokens[this.i], "NOT")) return this.parseAtom();
    this.i++;
    return this.parseNot();
  }

  private parseAtom(): boolean {
    return (this.tokens[this.i]?.kind === "lparen" && this.parseGroup()) || this.parseCondition();
  }

  // What follows the ")" tells a boolean group from a condition that opens with one, as in (a + 1) > 2.
  private parseGroup(): boolean {
    const start = this.i;
    const found = this.conditions.length;
    this.i++;
    if (this.parseOr() && this.tokens[this.i]?.kind === "rparen") {
      this.i++;
      const next = this.tokens[this.i];
      if (!next || next.kind === "rparen" || isWord(next, "AND") || isWord(next, "OR")) return true;
    }
    this.i = start;
    this.conditions.length = found;
    return false;
  }

  // The AND of a BETWEEN and the ANDs and ORs inside parentheses or a CASE belong to the condition.
  private parseCondition(): boolean {
    const from = this.i;
    let depth = 0;
    let caseDepth = 0;
    let between = false;
    for (; this.i < this.tokens.length; this.i++) {
      const token = this.tokens[this.i];
      const topLevel = depth === 0 && caseDepth === 0;
      if (token.kind === "lparen") {
        depth++;
      } else if (token.kind === "rparen") {
        if (depth === 0) break;
        depth--;
      } else if (topLevel && isWord(token, "AND") && between) {
        between = false;
      } else if (topLevel && (isWord(token, "AND") || isWord(token, "OR"))) {
        break;
      } else if (isWord(token, "CASE")) {
        caseDepth++;
      } else if (isWord(token, "END") && caseDepth > 0) {
        caseDepth--;
      } else if (topLevel && isWord(token, "BETWEEN")) {
        between = true;
      }
    }
    if (this.i === from) return false;
    const end = this.tokens[this.i - 1].end;
    this.conditions.push({ start: this.tokens[from].start, end, from, to: this.i });
    return true;
  }
}

// An unquoted qualifier matches case-insensitively, as the engine folds unquoted identifiers.
function streamOf(token: Token, streams: string[]): string | undefined {
  if (token.kind === "quoted") return streams.find((stream) => stream === token.text);
  if (token.kind !== "word") return undefined;
  const name = token.text.toLowerCase();
  return streams.find((stream) => stream.toLowerCase() === name);
}

interface QualifiedRef extends QualifiedField {
  qualifier: Token;
}

function qualifiedRefsIn(tokens: Token[], from: number, to: number, streams: string[]) {
  const refs: QualifiedRef[] = [];
  for (let j = from; j + 2 < to; j++) {
    const field = tokens[j + 2];
    if (tokens[j + 1].kind !== "dot" || (field.kind !== "word" && field.kind !== "quoted")) {
      continue;
    }
    const stream = streamOf(tokens[j], streams);
    if (stream !== undefined) refs.push({ stream, field: field.text, qualifier: tokens[j] });
  }
  return refs;
}

/** The fields a filter qualifies with one of the streams; literals and comments are skipped. */
export function streamQualifiedFields(where: string, streams: string[]): QualifiedField[] {
  const tokens = tokenize(where);
  if (!tokens) return [];
  return qualifiedRefsIn(tokens, 0, tokens.length, streams).map(({ stream, field }) => ({
    stream,
    field,
  }));
}

// NULL written against a word or a quote would join it, as in 'x'or.
const spaceBy = (ch: string | undefined): string =>
  ch !== undefined && /[\w$'"`]/.test(ch) ? " " : "";

/** One stream's copy of a multi-stream filter: a condition naming another stream's field reads as NULL. */
export function scopeFilterToStream(where: string, stream: string, streams: string[]): string {
  const tokens = tokenize(where);
  if (!tokens || tokens.length === 0) return where;
  // A filter that does not split is one condition, so it never keeps another stream's field.
  const whole = {
    start: tokens[0].start,
    end: tokens[tokens.length - 1].end,
    from: 0,
    to: tokens.length,
  };
  const conditions = new ConditionSplitter(tokens).split() ?? [whole];
  // The engine folds an unquoted qualifier to lower case, which misses a stream named in upper case.
  const quoted = stream === stream.toLowerCase() ? null : `"${stream.replace(/"/g, '""')}"`;
  const edits: { start: number; end: number; text: string }[] = [];
  for (const condition of conditions) {
    const refs = qualifiedRefsIn(tokens, condition.from, condition.to, streams);
    if (refs.some((ref) => ref.stream !== stream)) {
      const text = `${spaceBy(where[condition.start - 1])}NULL${spaceBy(where[condition.end])}`;
      edits.push({ start: condition.start, end: condition.end, text });
    } else if (quoted) {
      for (const { qualifier } of refs) {
        if (qualifier.kind === "word") {
          edits.push({ start: qualifier.start, end: qualifier.end, text: quoted });
        }
      }
    }
  }
  // Spliced from the end, so every offset still addresses the original text.
  return edits
    .sort((a, b) => b.start - a.start)
    .reduce((text, edit) => text.slice(0, edit.start) + edit.text + text.slice(edit.end), where);
}
