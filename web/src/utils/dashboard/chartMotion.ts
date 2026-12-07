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

const NO_ENTRANCE = { animationDuration: 0, animationDurationUpdate: 0 };

/** Zeroes the entrance and update durations at the root and on each series, leaving hover state animation alone.
 * Trees keep a 1 ms update and treemaps switch animation off, as noted below. */
export const withoutEntrance = (options: Record<string, unknown>): Record<string, unknown> => {
  const { series } = options;
  // A series' own duration overrides the root one, so each series is zeroed too.
  const still = (entry: unknown) => {
    if (!entry || typeof entry !== "object") return entry;
    // A treemap stuck at a 0 update duration never lands a zoom; switched off, it draws every render and zoom at once.
    if ((entry as { type?: unknown }).type === "treemap") {
      return { ...entry, ...NO_ENTRANCE, animation: false };
    }
    // ECharts' tree throws when a removed parent leaves at 0 ms, before its child edges, and stops the redraw.
    if ((entry as { type?: unknown }).type === "tree") {
      return { ...entry, ...NO_ENTRANCE, animationDurationUpdate: 1 };
    }
    return { ...entry, ...NO_ENTRANCE };
  };
  return {
    ...options,
    ...NO_ENTRANCE,
    ...(series === undefined
      ? {}
      : { series: Array.isArray(series) ? series.map(still) : still(series) }),
  };
};
