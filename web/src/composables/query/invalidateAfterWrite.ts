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

import { queryClient } from "./queryClient";

// One entry per running read, so several writes during one read lead to one more read.
const followed = new WeakSet<Promise<unknown>>();

/**
 * Marks a list stale after a write, and again once a read that was already running ends: its rows
 * may predate the write. Cancelling the read would reject a caller awaiting its first answer.
 */
export function invalidateAfterWrite(queryKey: readonly unknown[]): void {
  const running = queryClient.getQueryCache().findAll({ queryKey, fetchStatus: "fetching" });
  for (const query of running) {
    const read = query.promise;
    if (!read || followed.has(read)) continue;
    followed.add(read);
    const markStale = (refetchType: "active" | "none") =>
      void queryClient.invalidateQueries({ predicate: (other) => other === query, refetchType });
    read.then(
      () => markStale("active"),
      // A cancelled read can put back the state from before the write.
      () => markStale("none"),
    );
  }
  void queryClient.invalidateQueries({ queryKey });
}
