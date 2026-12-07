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

import { FAVORITES_FOLDER_ID } from "@/composables/useFavoriteDashboards";

// Reserved pseudo-folder id for the folder-rail "Public dashboards" entry; the
// dunder name cannot collide with a generated folder id.
export const PUBLIC_LINKS_FOLDER_ID = "__public_links__";

/** Rail entries with no backend folder behind them, so they cannot be edited or deleted. */
export const isPseudoFolder = (folderId: string) =>
  folderId === FAVORITES_FOLDER_ID || folderId === PUBLIC_LINKS_FOLDER_ID;

export function dashboardFolderIdOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() && !isPseudoFolder(value) ? value : undefined;
}
