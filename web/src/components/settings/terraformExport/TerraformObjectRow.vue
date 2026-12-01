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
  <div
    class="hover:bg-surface-subtle-hover rounded-default flex h-9 min-w-0 items-center gap-2 px-1"
    :data-test="`terraform-export-object-${type}-${item.id}`"
  >
    <OCheckbox
      :model-value="picked"
      :aria-label="item.name || item.id"
      size="sm"
      :data-test="`terraform-export-object-${type}-${item.id}-checkbox`"
      @update:model-value="emit('toggle', $event === true)"
    />
    <div class="flex min-w-0 flex-1 flex-col">
      <OTruncatedText class="text-xs">{{ item.name || item.id }}</OTruncatedText>
      <OTruncatedText v-if="secondary" class="text-text-muted text-2xs">{{
        secondary
      }}</OTruncatedText>
    </div>
    <OBadge
      v-if="dependency && !picked"
      variant="primary-outline"
      size="xs"
      shape="pill"
      class="shrink-0"
      :data-test="`terraform-export-object-${type}-${item.id}-dependency`"
      >{{ t("terraformExport.objects.dependency") }}</OBadge
    >
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import type { ExportItem } from "@/utils/terraformExport/resourceTypes";

const props = defineProps<{
  type: string;
  item: ExportItem;
  picked: boolean;
  dependency: boolean;
}>();

const emit = defineEmits<{ toggle: [value: boolean] }>();

const { t } = useI18nTyped();

/** The folder, stream type or folder kind an object sits in. */
const secondary = computed(() => {
  const { folder, kind } = props.item;
  if (kind && folder) return raw(`${kind} · ${folder}`);
  if (kind) return raw(kind);
  if (folder) return t("terraformExport.objects.inFolder", { folder: raw(folder) });
  return null;
});
</script>
