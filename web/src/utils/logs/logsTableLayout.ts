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

// Fits "yyyy-MM-dd HH:mm:ss.SSS" beside the 24px expand column.
export const LOGS_TIMESTAMP_COL_WIDTH = 236;

// A measured field column stops growing here so one long value cannot crowd out the rest.
export const LOGS_FIELD_COL_MAX_WIDTH = 800;

// Touch rows need a finger-sized target; pointer rows stay one dense line.
export const logsRowHeightFor = (touch: boolean): number => (touch ? 44 : 20);
