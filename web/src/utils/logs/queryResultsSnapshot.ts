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
import { shallowReactive, toRaw } from "vue";

/** Copy of the results that shares the row objects, which are never edited in place, so megabytes of hits skip a JSON round-trip. */
export function snapshotQueryResults(results: any): any {
  const { hits, filteredHit, ...rest } = toRaw(results) ?? {};
  const snapshot = JSON.parse(JSON.stringify(rest));
  if (hits) snapshot.hits = shallowReactive([...toRaw(hits)]);
  if (filteredHit) snapshot.filteredHit = shallowReactive([...toRaw(filteredHit)]);
  return snapshot;
}
