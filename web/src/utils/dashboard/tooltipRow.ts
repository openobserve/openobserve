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

import { escapeHtml } from "@/utils/html";

interface TooltipRow {
  /** ECharts' own colour mark, already HTML. */
  marker?: string;
  name: unknown;
  value: unknown;
  strong?: boolean;
}

/** How a row's value starts, for code that appends a note to a row it did not build. */
export const tooltipValueStart = (value: unknown): string =>
  `<span class="shrink-0 whitespace-nowrap ps-4 text-end tabular-nums">${escapeHtml(String(value ?? ""))}`;

/** One series of a chart tooltip: the value keeps its right-hand column and a long name wraps beside it. */
export const tooltipRow = ({ marker, name, value, strong = false }: TooltipRow): string => {
  // Inline, because callers join rows with <br/> and a block row would leave a blank line.
  const row =
    `<span class="inline-flex w-full items-baseline gap-1 align-top">` +
    (marker ? `<span class="shrink-0">${marker}</span>` : "") +
    `<span class="min-w-0 flex-1">${escapeHtml(String(name ?? ""))}</span>` +
    `${tooltipValueStart(value)}</span></span>`;
  return strong ? `<strong>${row}</strong>` : row;
};
