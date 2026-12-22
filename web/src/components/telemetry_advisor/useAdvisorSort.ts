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

import { ref, type Ref } from "vue";
import type { OTableSortParams } from "@/lib/core/Table/OTable.types";
import type { SortOrder } from "@/services/telemetry_advisor";

/** Header sort of a server-paged Advisor table; a new sort starts again from page 1. */
export function useAdvisorSort<T extends string>(
  page: Ref<number> | undefined,
  sort?: T,
  order?: SortOrder,
) {
  const sortBy = ref(sort) as Ref<T | undefined>;
  const sortOrder = ref(order) as Ref<SortOrder | undefined>;
  const onSortChange = ({ column, order: next }: OTableSortParams) => {
    sortBy.value = (column || undefined) as T | undefined;
    sortOrder.value = column ? next : undefined;
    if (page) page.value = 1;
  };
  return { sortBy, sortOrder, onSortChange };
}
