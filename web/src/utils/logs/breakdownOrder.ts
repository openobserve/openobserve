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

/** Stack rank of breakdown values, least severe first; a Map so `constructor` is not an inherited rank. */
const BREAKDOWN_SEVERITY_ORDER = new Map<string, number>([
  ["trace", 0],
  ["debug", 1],
  ["info", 2],
  ["success", 3],
  ["pending", 4],
  ["cancelled", 5],
  ["warn", 6],
  ["warning", 6],
  ["timeout", 7],
  ["failure", 8],
  ["error", 9],
  ["critical", 10],
  ["fatal", 11],
]);

/** Series order of the Logs histogram breakdown; colours follow it, so every chart must sort alike. */
export const compareBreakdownCategories = (a: string, b: string): number => {
  const aRank = BREAKDOWN_SEVERITY_ORDER.get(a.toLowerCase()) ?? 100;
  const bRank = BREAKDOWN_SEVERITY_ORDER.get(b.toLowerCase()) ?? 100;
  if (aRank !== bRank) return aRank - bRank;
  return a.localeCompare(b);
};
