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

// Kept apart from freeTextFilter.ts, which loads the SQL parser: the traces state needs only this check.
import { unwrapStatement } from "@/utils/query/sqlBrackets";

export function isAuthoredStatement(raw: string): boolean {
  const text = unwrapStatement(raw);
  const word = leadingWord(text);
  if (word === "select" || word === "with") return true;
  if (word !== "explain") return false;
  // A bare "explain" is a field name; only a plan keyword after it makes a statement.
  const start = skipTrivia(text, 0, false);
  return (
    start !== null && /^explain\s+(?:analyze|verbose|format|select|with)\b/i.test(text.slice(start))
  );
}

export function isLineComment(raw: string, i: number, dashWords: boolean): boolean {
  if (!raw.startsWith("--", i)) return false;
  let start = i;
  let end = i + 2;
  while (raw[start - 1] === "-") start--;
  while (raw[end] === "-") end++;
  const wordAfter = /[\p{L}\p{N}_]/u.test(raw[end] ?? "");
  if (dashWords && wordAfter && end - start === 2) return false;
  return !(/[\p{L}\p{N}_]/u.test(raw[start - 1] ?? "") && wordAfter);
}

export function skipTrivia(raw: string, i: number, dashWords: boolean): number | null {
  let j = i;
  while (j < raw.length) {
    if (/\s/.test(raw[j])) {
      j++;
    } else if (isLineComment(raw, j, dashWords)) {
      const newline = raw.indexOf("\n", j);
      j = newline < 0 ? raw.length : newline;
    } else if (raw.startsWith("/*", j)) {
      const close = raw.indexOf("*/", j + 2);
      if (close < 0) return null;
      j = close + 2;
    } else {
      break;
    }
  }
  return j;
}

function leadingWord(raw: string): string {
  const start = skipTrivia(raw, 0, false);
  if (start === null) return "";
  return (raw.slice(start).match(/^[A-Za-z_]+/)?.[0] ?? "").toLowerCase();
}
