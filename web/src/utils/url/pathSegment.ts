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

// A dot-only segment is resolved by the browser even when encoded, so it is double-encoded; ":" stays literal
// because the auth layer reads the raw path and "%3A" would not match a name with a colon.
export const pathSegment = (value: string) =>
  encodeURIComponent(value)
    .replace(/%3A/g, ":")
    .replace(/^\.{1,2}$/, (dots) => dots.replace(/\./g, "%252E"));
