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

import { maskedSpanEnd } from "@/utils/query/sqlComments";

/** Strips outer brackets only when one pair wraps the whole text; `(a) > 0` and unclosed text stay as they are. */
export function unwrapStatement(raw: string): string {
  let text = raw;
  for (;;) {
    const open = skipSpaceAndComments(text, 0);
    if (open === null || text[open] !== "(") return text;
    const close = matchingBracket(text, open);
    if (close === null || !onlyTriviaAfter(text, close + 1)) return text;
    text = text.slice(open + 1, close);
  }
}

export function skipLeadingBrackets(raw: string): string {
  let i = 0;
  for (;;) {
    const next = skipSpaceAndComments(raw, i);
    if (next === null) return raw.slice(i);
    if (raw[next] !== "(") return raw.slice(next);
    i = next + 1;
  }
}

function matchingBracket(raw: string, open: number): number | null {
  let depth = 0;
  let i = open;
  while (i < raw.length) {
    const end = maskedSpanEnd(raw, i);
    if (end !== null) {
      i = end;
      continue;
    }
    if (raw[i] === "(") depth++;
    else if (raw[i] === ")" && --depth === 0) return i;
    i++;
  }
  return null;
}

function onlyTriviaAfter(raw: string, i: number): boolean {
  let j = skipSpaceAndComments(raw, i);
  if (j !== null && raw[j] === ";") j = skipSpaceAndComments(raw, j + 1);
  return j === raw.length;
}

// An unclosed block comment gives null, so no bracket pair is taken as closed after it.
function skipSpaceAndComments(raw: string, i: number): number | null {
  let j = i;
  while (j < raw.length) {
    if (/\s/.test(raw[j])) {
      j++;
    } else if (raw.startsWith("--", j) || raw.startsWith("/*", j)) {
      if (raw.startsWith("/*", j) && raw.indexOf("*/", j + 2) < 0) return null;
      j = maskedSpanEnd(raw, j) ?? raw.length;
    } else {
      break;
    }
  }
  return j;
}
