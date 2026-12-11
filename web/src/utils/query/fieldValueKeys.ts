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

/** Key of the row of missing values; it starts with NUL, which no stored text the values list keys can collide with. */
export const MISSING_VALUE_KEY = "\u0000null";

// Only the missing-value key is null; the text "null" is a value a row holds.
export const isNullValue = (value: string | null | undefined): boolean =>
  value === null || value === undefined || value === MISSING_VALUE_KEY;

export const isNumericType = (type: string | undefined): boolean =>
  typeof type === "string" && /^(u?int|float|double|decimal)/i.test(type.trim());
