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
  <div class="flex flex-col gap-1 ps-9 pe-3 pb-2" :data-test="`terraform-export-objects-${type}`">
    <OSearchInput
      v-if="items.length > SEARCH_FROM"
      v-model="query"
      :placeholder="t('terraformExport.objects.search')"
      size="sm"
      clearable
      class="my-1"
      :data-test="`terraform-export-objects-${type}-search`"
    />
    <p v-if="shown.length === 0" class="text-text-secondary py-2 text-xs">
      {{ t("terraformExport.objects.noMatch") }}
    </p>
    <OVirtualScroll
      v-else-if="shown.length > VIRTUAL_FROM"
      :items="shown"
      :estimate-size="ROW_HEIGHT_PX"
      height="16rem"
      :data-test="`terraform-export-objects-${type}-virtual`"
    >
      <template #default="{ item }">
        <TerraformObjectRow
          :item="item"
          :picked="isPicked(item.id)"
          :dependency="isDependency(item.id)"
          :type="type"
          @toggle="emit('toggle', [item.id], $event)"
        />
      </template>
    </OVirtualScroll>
    <ul v-else class="flex flex-col">
      <li v-for="item in shown" :key="item.id">
        <TerraformObjectRow
          :item="item"
          :picked="isPicked(item.id)"
          :dependency="isDependency(item.id)"
          :type="type"
          @toggle="emit('toggle', [item.id], $event)"
        />
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import OVirtualScroll from "@/lib/core/VirtualScroll/OVirtualScroll.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import TerraformObjectRow from "./TerraformObjectRow.vue";
import { useI18nTyped } from "@/types/i18n";
import type { ExportItem } from "@/utils/terraformExport/resourceTypes";

const props = defineProps<{
  type: string;
  items: readonly ExportItem[];
  isPicked: (id: string) => boolean;
  isDependency: (id: string) => boolean;
}>();

const emit = defineEmits<{ toggle: [ids: string[], value: boolean] }>();

const { t } = useI18nTyped();

const SEARCH_FROM = 10;
const VIRTUAL_FROM = 100;
const ROW_HEIGHT_PX = 36;

const query = ref("");

const shown = computed(() => {
  const needle = query.value.trim().toLowerCase();
  const list = [...props.items];
  return needle
    ? list.filter(
        (item) =>
          item.name.toLowerCase().includes(needle) || item.id.toLowerCase().includes(needle),
      )
    : list;
});
</script>
