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

/** Why a page of a VRL search has no rows: its total is still being counted, or the VRL dropped them all. */
export function emptyVrlPage(searchObj: any): "counting" | "dropped" | null {
  const { queryResults, customDownloadQueryObj } = searchObj.data;
  if (searchObj.loading || queryResults?.hits?.length !== 0) return null;
  if (!customDownloadQueryObj?.query?.query_fn) return null;
  if (searchObj.loadingHistogram) return "counting";
  return queryResults.rowCount?.value > 0 ? "dropped" : null;
}
