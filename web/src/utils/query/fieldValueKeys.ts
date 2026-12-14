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

import { mayHoldEmptyString } from "@/utils/logs/breakdownFilter";

/** Key of the row of missing values; it starts with NUL, which no stored text the values list keys can collide with. */
export const MISSING_VALUE_KEY = "\u0000null";

// Only the missing-value key is null; the text "null" is a value a row holds.
export const isNullValue = (value: string | null | undefined): boolean =>
  value === null || value === undefined || value === MISSING_VALUE_KEY;

export const isNumericType = (type: string | undefined): boolean =>
  typeof type === "string" && /^(u?int|float|double|decimal)/i.test(type.trim());

/** Key of a null result cell, which matches null alone; the missing-value row also matches ''. */
export const NULL_CELL_KEY = "\u0000isnull";

/** Key of an empty-text result cell, which matches '' alone. */
export const EMPTY_TEXT_KEY = "\u0000empty";

/** The key a result cell picks: its exact value, so a null cell and an empty one are told apart; a field that holds no "" has the missing-value row for both. */
export const cellValueKey = (value: unknown, fieldType?: string): string => {
  if (value !== null && value !== undefined && value !== "") return String(value);
  if (!mayHoldEmptyString(fieldType)) return MISSING_VALUE_KEY;
  return value === "" ? EMPTY_TEXT_KEY : NULL_CELL_KEY;
};

/** The exact value a picked key stands for: null for a null cell, "" for an empty one, else the key itself. */
export const cellKeyValue = (key: string): string | null =>
  key === NULL_CELL_KEY ? null : key === EMPTY_TEXT_KEY ? "" : key;

/** The picks with a null or empty cell dropped where the missing-value row, which matches both, is picked too. */
export const collapseBlankRow = (keys: string[]): string[] =>
  keys.includes(MISSING_VALUE_KEY)
    ? keys.filter((key) => key !== NULL_CELL_KEY && key !== EMPTY_TEXT_KEY)
    : keys;

/** True when a picked key lets null rows through: the missing-value row or a null cell. */
export const matchesNull = (key: string): boolean => isNullValue(key) || key === NULL_CELL_KEY;
