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

import { ref, watch, type Ref } from "vue";

/** When the rows on screen arrived; a page still loading reports 0, so the last time stays. */
export function useUpdatedAt(dataUpdatedAt: Ref<number>) {
  const updatedAt = ref<number | null>(null);
  watch(
    dataUpdatedAt,
    (at) => {
      if (at) updatedAt.value = at;
    },
    { immediate: true },
  );
  return updatedAt;
}
