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

import type { DrillDownStreamField } from "./types";

export const RAIL_LIMITS: [number, number] = [15, 40];

export const RAIL_DEFAULT_WIDTH = 22;

export const RAIL_SEPARATOR_STYLE = {
  width: "0.625rem",
  marginLeft: "-0.3125rem",
  marginRight: "-0.3125rem",
  zIndex: "10",
};

// Labels, the timestamp and internal "_" columns hold nothing to compare, so the rail never lists them.
export const railFieldNames = (fields: DrillDownStreamField[], timestampColumn: string): string[] =>
  fields
    .filter(
      (field) =>
        field.label !== true && field.name !== timestampColumn && !field.name.startsWith("_"),
    )
    .map((field) => field.name);
