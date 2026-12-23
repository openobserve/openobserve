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

import store from "@/stores";
import { addSpacesToOperators } from "@/utils/queryUtils";

const SIMPLE_IDENTIFIER_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Words the UI's SQL parser cannot read as a bare name; the server's list covers only its own parser.
const UI_PARSER_KEYWORDS = new Set(
  (
    "add all alter and as asc between by call case constraint contains create current_date current_time " +
    "current_timestamp current_user delete desc distinct drop dual else end exists explain false from full " +
    "global group having ilike in inner insert intersect into is join json left like limit local not null " +
    "nulls offset on or order outer partition persist persist_only recursive rename right select session " +
    "session_user set show sql_big_result sql_buffer_result sql_cache sql_calc_found_rows sql_no_cache " +
    "sql_small_result system_user table then true truncate union update using when where window with"
  )
    .toUpperCase()
    .split(" "),
);

let cachedKeywordSource: unknown = null;
let cachedKeywordSet = new Set<string>();

const getIdentifierKeywordSet = () => {
  const keywords = store?.state?.zoConfig?.sql_reserved_keywords;
  if (keywords === cachedKeywordSource) {
    return cachedKeywordSet;
  }

  cachedKeywordSource = keywords;
  cachedKeywordSet = new Set(
    (Array.isArray(keywords) ? keywords : [])
      .filter((keyword) => typeof keyword === "string" && keyword.trim() !== "")
      .map((keyword) => keyword.toUpperCase()),
  );

  return cachedKeywordSet;
};

export const stripSqlIdentifierQuotes = (identifier: string) => {
  if (typeof identifier !== "string") {
    return "";
  }

  const trimmedIdentifier = identifier.trim();
  if (
    trimmedIdentifier.startsWith('"') &&
    trimmedIdentifier.endsWith('"') &&
    trimmedIdentifier.length >= 2
  ) {
    return trimmedIdentifier.slice(1, -1).replace(/""/g, '"');
  }

  return trimmedIdentifier;
};

export const needsSqlIdentifierQuoting = (identifier: string) => {
  const rawIdentifier = stripSqlIdentifierQuotes(identifier);

  if (!rawIdentifier || rawIdentifier === "*") {
    return false;
  }

  if (!SIMPLE_IDENTIFIER_REGEX.test(rawIdentifier)) {
    return true;
  }

  const word = rawIdentifier.toUpperCase();
  return UI_PARSER_KEYWORDS.has(word) || getIdentifierKeywordSet().has(word);
};

export const quoteSqlIdentifierIfNeeded = (identifier: string) => {
  const rawIdentifier = stripSqlIdentifierQuotes(identifier);

  if (!needsSqlIdentifierQuoting(rawIdentifier)) {
    return rawIdentifier;
  }

  return `"${rawIdentifier.replace(/"/g, '""')}"`;
};

export const buildColumnIdentifierAst = (identifier: string) => {
  const rawIdentifier = stripSqlIdentifierQuotes(identifier);

  if (rawIdentifier === "*") return "*";

  const type = needsSqlIdentifierQuoting(rawIdentifier) ? "double_quote_string" : "default";

  return { expr: { type, value: rawIdentifier } };
};

// Index just past the closing `quote` of the span opening at `start`; a doubled quote is an escape.
function spanEnd(text: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === quote) {
      if (text[i + 1] !== quote) return i + 1;
      i += 2;
    } else i++;
  }
  return text.length;
}

/** Quotes a field name found in typed filter text; a bare word only the UI parser reserves may be SQL there (`ORDER BY`, `CASE … END`), so it stays. */
export const quoteTypedFieldName = (token: string) =>
  UI_PARSER_KEYWORDS.has(token.toUpperCase()) && !getIdentifierKeywordSet().has(token.toUpperCase())
    ? token
    : quoteSqlIdentifierIfNeeded(token);

// Re-quotes known field names for the SQL toggle, adding quotes where needed; text inside a single-quoted literal is never touched.
export function requoteFilterFieldNames(filter: string, fieldNames: ReadonlySet<string>): string {
  const spaced = addSpacesToOperators(filter);
  let out = "";
  let i = 0;
  while (i < spaced.length) {
    const char = spaced[i];
    if (char === "'") {
      const end = spanEnd(spaced, i, "'");
      out += spaced.slice(i, end);
      i = end;
    } else if (char === '"') {
      const end = spanEnd(spaced, i, '"');
      const raw = spaced.slice(i, end);
      const name = stripSqlIdentifierQuotes(raw);
      out += fieldNames.has(name) ? quoteSqlIdentifierIfNeeded(name) : raw;
      i = end;
    } else if (/\s/.test(char)) {
      out += char;
      i++;
    } else {
      let end = i;
      while (end < spaced.length && !/[\s'"]/.test(spaced[end])) end++;
      const token = spaced.slice(i, end);
      out += fieldNames.has(token) ? quoteTypedFieldName(token) : token;
      i = end;
    }
  }
  return out;
}
