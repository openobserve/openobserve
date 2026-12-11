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
  <div class="flex items-center" data-test="dashboard-table-pagination-controls">
    <!-- Records per page dropdown: only when pagination is enabled -->
    <div v-if="showPagination" class="flex flex-row items-center gap-2">
      <span class="text-xs" data-test="dashboard-table-rows-per-page-label"
        >{{ t("dashboard.rowsPerPage") }}
      </span>
      <OSelect
        :model-value="pagination.rowsPerPage"
        @update:model-value="(val: SelectModelValue) => $emit('update:rowsPerPage', Number(val))"
        :options="formattedPaginationOptions"
        size="sm"
        :searchable="false"
        class="w-fit!"
        data-test="dashboard-table-rows-per-page-select"
      />
    </div>

    <!-- Count display -->
    <span class="px-2 text-xs" data-test="dashboard-table-row-count">
      {{ countDisplay }}
    </span>

    <!-- Navigation arrows: only when pagination is enabled -->
    <template v-if="showPagination">
      <OButton
        :aria-label="t('search.firstPage')"
        v-if="pagesNumber > 1"
        variant="ghost"
        size="icon"
        :disabled="isFirstPage"
        @click="$emit('firstPage')"
        icon-left="first-page"
        data-test="dashboard-table-pagination-first-page"
      >
      </OButton>
      <OButton
        :aria-label="t('common.previous')"
        v-if="pagesNumber > 1"
        variant="ghost"
        size="icon"
        :disabled="isFirstPage"
        @click="$emit('prevPage')"
        icon-left="chevron-left"
        data-test="dashboard-table-pagination-prev-page"
      >
      </OButton>
      <OButton
        :aria-label="t('common.next')"
        v-if="pagesNumber > 1"
        variant="ghost"
        size="icon"
        :disabled="isLastPage"
        @click="$emit('nextPage')"
        icon-left="chevron-right"
        data-test="dashboard-table-pagination-next-page"
      >
      </OButton>
      <OButton
        :aria-label="t('search.lastPage')"
        v-if="pagesNumber > 1"
        variant="ghost"
        size="icon"
        :disabled="isLastPage"
        @click="$emit('lastPage')"
        icon-left="last-page"
        data-test="dashboard-table-pagination-last-page"
      >
      </OButton>
    </template>
  </div>
</template>

<script lang="ts">
import { defineComponent, computed } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { getIntlLocale } from "@/locales";
import OButton from "@/lib/core/Button/OButton.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used only as a param type in a template inline handler, which eslint-plugin-vue cannot see; vue-tsc keeps it honest
import type { SelectModelValue } from "@/lib/forms/Select/OSelect.types";
export default defineComponent({
  name: "TablePaginationControls",
  components: { OButton, OSelect },
  props: {
    showPagination: {
      type: Boolean,
      default: false,
    },
    pagination: {
      type: Object as () => { rowsPerPage: number; page: number },
      required: true,
      default: () => ({ rowsPerPage: 0, page: 1 }),
    },
    paginationOptions: {
      type: Array as () => number[],
      default: () => [10, 20, 50, 100, 250, 500, 1000],
    },
    totalRows: {
      type: Number,
      required: true,
      default: 0,
    },
    pagesNumber: {
      type: Number,
      default: 1,
    },
    isFirstPage: {
      type: Boolean,
      default: true,
    },
    isLastPage: {
      type: Boolean,
      default: true,
    },
    /** Replaces the "x-y of N" text, for a caller whose total is not known yet. */
    countText: {
      type: String,
      default: "",
    },
  },
  emits: ["update:rowsPerPage", "firstPage", "prevPage", "nextPage", "lastPage"],
  setup(props) {
    const { t } = useI18nTyped();
    const countDisplay = computed(() => {
      const { showPagination, pagination, totalRows } = props;
      if (props.countText) return props.countText;
      // An empty table says so in its body; "0 of 0" under it adds nothing.
      if (totalRows === 0) return raw("");
      const n = (value: number) => new Intl.NumberFormat(getIntlLocale()).format(value);
      if (!showPagination || pagination.rowsPerPage === 0) {
        return t("dashboard.dashboards.paginationRange", {
          start: n(1),
          end: n(totalRows),
          total: n(totalRows),
        });
      }

      const start = (pagination.page - 1) * pagination.rowsPerPage + 1;
      const end = Math.min(pagination.page * pagination.rowsPerPage, totalRows);
      return t("dashboard.dashboards.paginationRange", {
        start: n(start),
        end: n(end),
        total: n(totalRows),
      });
    });

    const formattedPaginationOptions = computed(() => {
      const opts = [...props.paginationOptions];
      // Include a custom "Records per page" that isn't one of the presets, so the
      // dropdown reflects it instead of rendering blank.
      const current = props.pagination?.rowsPerPage;
      if (current != null && current > 0 && !opts.includes(current)) {
        const idx = opts.findIndex((o) => o !== 0 && o > current);
        if (idx === -1) opts.push(current);
        else opts.splice(idx, 0, current);
      }
      return opts.map((opt) => ({
        label: opt === 0 ? t("common.all") : raw(String(opt)),
        value: opt,
      }));
    });

    return {
      raw,
      countDisplay,
      formattedPaginationOptions,
      t,
    };
  },
});
</script>
