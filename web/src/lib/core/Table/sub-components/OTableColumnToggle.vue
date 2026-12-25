<!-- Copyright 2026 OpenObserve Inc. -->

<script setup lang="ts">
import { computed } from "vue";
import { useI18nTyped } from "@/types/i18n";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { OTableColumnDef } from "../OTable.types";

const { t } = useI18nTyped();

const props = defineProps<{
  columns: OTableColumnDef[];
  columnVisibility: Record<string, boolean>;
  /** The table's own defaults, which a reset returns to; unset shows every column. */
  defaultColumnVisibility?: Record<string, boolean>;
  hasResizedColumns?: boolean;
}>();

const emit = defineEmits<{
  "update:columnVisibility": [visibility: Record<string, boolean>];
  "reset:columnSizes": [];
}>();

// Only show columns that are marked hideable (non-action columns the user can control)
const toggleableColumns = computed(() =>
  props.columns.filter((col) => col.hideable && !col.isAction),
);

// Only a column the user hid counts: one hidden by design is not "hidden", and one shown past its default is not either.
const hiddenCount = computed(
  () =>
    toggleableColumns.value.filter((col) => !isVisible(col.id) && isVisibleByDefault(col.id))
      .length,
);

const atDefault = computed(
  () =>
    !props.hasResizedColumns &&
    toggleableColumns.value.every((col) => isVisible(col.id) === isVisibleByDefault(col.id)),
);

function isVisible(columnId: string): boolean {
  return props.columnVisibility[columnId] !== false;
}

function isVisibleByDefault(columnId: string): boolean {
  return props.defaultColumnVisibility?.[columnId] !== false;
}

function toggleColumn(columnId: string): void {
  const current = props.columnVisibility[columnId] !== false;
  emit("update:columnVisibility", {
    ...props.columnVisibility,
    [columnId]: !current,
  });
}

function resetToDefault(): void {
  if (atDefault.value) return;
  const reset: Record<string, boolean> = {};
  for (const col of toggleableColumns.value) {
    reset[col.id] = isVisibleByDefault(col.id);
  }
  emit("update:columnVisibility", reset);
  if (props.hasResizedColumns) emit("reset:columnSizes");
}
</script>

<template>
  <ODropdown align="end" side="bottom" :side-offset="4">
    <template #trigger>
      <OButton
        variant="outline"
        size="icon-toolbar"
        class="relative"
        :aria-label="
          hiddenCount > 0
            ? t('common.manageColumnsHidden', { count: hiddenCount })
            : t('common.manageColumns')
        "
        data-test="o2-table-column-toggle-btn"
      >
        <template #icon-left>
          <OIcon name="view-column" size="sm" />
        </template>
        <OTooltip
          :content="
            hiddenCount > 0
              ? t('common.columnsHidden', { count: hiddenCount })
              : t('common.columns')
          "
          side="bottom"
        />
        <span
          v-if="hiddenCount > 0"
          class="bg-count-badge-bg text-2xs pointer-events-none absolute -top-1 -right-1 inline-flex h-4 w-4 items-center justify-center rounded-full leading-none font-medium text-white"
          data-test="o2-table-column-toggle-hidden-badge"
        >
          {{ hiddenCount }}
        </span>
      </OButton>
    </template>

    <!-- Column list panel -->
    <div class="min-w-44 py-1" data-test="o2-table-column-toggle-panel">
      <p class="text-text-secondary px-3 py-1 text-xs font-medium">
        {{ t("components.table.columnToggle.columns") }}
      </p>

      <ul
        role="listbox"
        :aria-label="t('components.table.columnToggle.toggleVisibilityAria')"
        aria-multiselectable="true"
      >
        <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- mouse shortcut for the checkbox inside -->
        <li
          v-for="col in toggleableColumns"
          :key="col.id"
          class="rounded-default hover:bg-surface-panel flex cursor-pointer items-center gap-2 px-3 py-1.5 transition-colors"
          :data-test="`o2-table-column-toggle-item-${col.id}`"
          @click.stop="toggleColumn(col.id)"
        >
          <OCheckbox
            :model-value="isVisible(col.id)"
            size="sm"
            :aria-label="
              t('common.toggleColumn', {
                name: typeof col.header === 'string' ? col.header : col.id,
              })
            "
            @update:model-value="toggleColumn(col.id)"
            @click.stop
          />
          <span class="text-text-body flex-1 text-sm select-none">
            {{ typeof col.header === "string" ? col.header : col.id }}
          </span>
        </li>
      </ul>

      <div class="border-border-default mt-1 border-t pt-1 pb-1">
        <span class="block">
          <button
            class="rounded-default text-text-body enabled:hover:bg-surface-panel flex w-full items-center gap-2 px-3 py-1.5 text-sm transition-colors enabled:cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
            :disabled="atDefault"
            data-test="o2-table-column-toggle-reset-btn"
            @click="resetToDefault"
          >
            <OIcon name="refresh" size="sm" class="shrink-0" />
            <span class="select-none">{{ t("components.table.columnToggle.resetToDefault") }}</span>
          </button>
          <OTooltip
            v-if="atDefault"
            :content="t('components.table.columnToggle.alreadyDefault')"
            side="left"
          />
        </span>
        <button
          v-if="props.hasResizedColumns"
          class="rounded-default hover:bg-surface-panel text-text-body flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-sm transition-colors"
          data-test="o2-table-column-resize-reset-btn"
          @click="emit('reset:columnSizes')"
        >
          <OIcon name="refresh" size="sm" class="shrink-0" />
          <span class="select-none">{{
            t("components.table.columnToggle.resetColumnWidths")
          }}</span>
        </button>
      </div>
    </div>
  </ODropdown>
</template>
