<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<template>
  <OTable
    v-bind="$attrs"
    :data="data"
    :columns="tableColumns"
    :show-header="!isMobile"
    :virtual-scroll="!isMobile"
    :persist-columns="!isMobile"
    show-index
  >
    <template v-for="(_, name) in $slots" :key="name" #[name]="scope">
      <slot :name="name" v-bind="scope ?? {}" />
    </template>
    <template v-if="isMobile" #cell-card="{ row }">
      <div class="flex min-w-0 flex-col gap-2 whitespace-normal" data-test="incident-card">
        <div class="flex items-start gap-2">
          <div class="min-w-0 flex-1"><slot name="cell-title" :row="row" /></div>
          <slot name="cell-actions" :row="row" />
        </div>
        <dl class="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5">
          <template v-for="column in facts" :key="column.id">
            <dt class="text-text-secondary text-xs">{{ column.header }}</dt>
            <dd class="min-w-0" :data-test="`incident-card-${column.id}`">
              <slot :name="`cell-${column.id}`" :row="row" />
            </dd>
          </template>
        </dl>
      </div>
    </template>
  </OTable>
</template>

<script setup lang="ts">
import { computed } from "vue";
import useBreakpoint from "@/composables/useBreakpoint";
import OTable from "@/lib/core/Table/OTable.vue";
import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import { raw } from "@/types/i18n";
import type { IncidentRow } from "./useIncidentListData";

/** The incident table; on a phone each row is one card with the column names inside. */
defineOptions({ name: "IncidentListTable", inheritAttrs: false });

const props = defineProps<{ data: IncidentRow[]; columns: OTableColumnDef<IncidentRow>[] }>();

const { isMobile } = useBreakpoint();

const facts = computed(() => props.columns.filter((c) => c.id !== "title" && !c.isAction));
const tableColumns = computed<OTableColumnDef<IncidentRow>[]>(() => {
  if (!isMobile.value) return props.columns;
  const title = props.columns.find((c) => c.id === "title");
  // One column only: without a header row nothing sizes a second one.
  return [
    {
      id: "card",
      header: title?.header ?? raw(""),
      size: 200,
      meta: { align: "left", flex: true, ...title?.meta },
    },
  ];
});
</script>
