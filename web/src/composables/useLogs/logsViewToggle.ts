//  Copyright 2026 OpenObserve Inc.

// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.

// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

const URL_VIEW_TOGGLES = ["logs", "visualize", "build", "drilldown"];
export const LOGS_ONLY_VIEWS = ["patterns", "visualize"];

/** A link can name any tab, so unknown or locked tabs open Search ("logs"), and so do Patterns
 * and Timechart on a traces or metrics stream: their APIs read logs streams only. */
export const resolveUrlViewToggle = (
  value: unknown,
  patternsAllowed: boolean,
  streamType?: unknown,
): string => {
  if (typeof value !== "string") return "logs";
  if (LOGS_ONLY_VIEWS.includes(value) && streamType && streamType !== "logs") return "logs";
  if (value === "patterns") return patternsAllowed ? "patterns" : "logs";
  return URL_VIEW_TOGGLES.includes(value) ? value : "logs";
};
