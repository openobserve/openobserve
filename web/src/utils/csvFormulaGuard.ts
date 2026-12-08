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

// A spreadsheet runs a cell starting with one of these as a formula.
const FORMULA_TRIGGER = /^[=+\-@\t\r]/;

const UNGUARDED_TYPES = new Set(["number", "bigint", "boolean"]);

/** Prefixes a quote to a cell whose text a spreadsheet would run as a formula; numbers and numeric text stay as they are. */
export const guardFormula = (val: unknown): string => {
  const str = String(val);
  if (UNGUARDED_TYPES.has(typeof val) || !FORMULA_TRIGGER.test(str)) return str;
  return str.trim() !== "" && Number.isFinite(Number(str)) ? str : `'${str}`;
};
