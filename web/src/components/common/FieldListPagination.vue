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
    class="border-border-default bg-surface-panel m-0 box-border flex h-8 w-full shrink-0 items-center gap-1 border-t px-2 py-0.5"
  >
    <div v-if="showSchemaToggle" class="flex shrink-0 items-center">
      <OToggleGroup
        :model-value="useUserDefinedSchemas"
        @update:model-value="$emit('toggle-schema', $event as string)"
        :data-test="`${dataTestPrefix}-fields-list-user-defined-schema-toggle`"
        class="min-h-0! shrink-0 border-0! bg-transparent! p-0!"
      >
        <OToggleGroupItem
          v-for="opt in schemaToggleOptions"
          :key="opt.value"
          :value="opt.value"
          size="sm"
          class="border-button-outline-border! bg-button-outline-bg! text-button-outline-text! data-[state=off]:hover:bg-button-outline-hover-bg! data-[state=on]:border-border-control! data-[state=on]:bg-selected-bg! size-6! shrink-0 gap-0! border! p-0! data-[state=on]:shadow-none!"
          :aria-label="opt.slot === 'all_fields_slot' ? t('search.allFieldsLabel') : undefined"
          :data-test="
            opt.slot === 'all_fields_slot'
              ? `${dataTestPrefix}-all-fields-btn`
              : opt.slot === 'interesting_fields_slot'
                ? `${dataTestPrefix}-interesting-fields-btn`
                : `${dataTestPrefix}-user-defined-fields-btn`
          "
        >
          <template v-if="opt.slot === 'user_defined_slot'">
            <OIcon name="person" size="sm"></OIcon>
            <OTooltip
              :content="t('search.userDefinedSchemaLabel')"
              max-width="18.75rem"
              side="right"
              align="center"
            />
          </template>
          <template v-else-if="opt.slot === 'all_fields_slot'">
            <OIcon name="schema" size="sm"></OIcon>
            <OTooltip max-width="18.75rem" side="right" align="center">
              <template #content>
                <span class="font-semibold">{{ t("search.allFieldsLabel") }}</span>
                <hr class="my-1 opacity-50" />
                {{ t("search.allFieldsWarningMsg") }}
              </template>
            </OTooltip>
          </template>
          <template v-else-if="opt.slot === 'interesting_fields_slot' && showQuickMode">
            <OIcon name="info-outline" size="sm" />
            <OTooltip
              :content="t('search.showOnlyInterestingFields')"
              max-width="18.75rem"
              side="right"
              align="center"
            />
          </template>
          <template v-else>{{ opt.label }}</template>
        </OToggleGroupItem>
      </OToggleGroup>
    </div>

    <div v-else-if="showQuickMode" class="flex shrink-0 items-center">
      <OToggleGroup
        :model-value="showOnlyInterestingFields"
        @update:model-value="$emit('toggle-interesting-fields', $event as boolean)"
        :data-test="`${dataTestPrefix}-fields-list-user-defined-schema-toggle`"
        class="min-h-0! shrink-0 border-0! bg-transparent! p-0!"
      >
        <OToggleGroupItem
          v-for="opt in interestingFieldsToggleOptions"
          :key="opt.value"
          :value="opt.value"
          size="xs"
          class="border-button-outline-border! bg-button-outline-bg! text-button-outline-text! data-[state=off]:hover:bg-button-outline-hover-bg! data-[state=on]:border-border-control! data-[state=on]:bg-selected-bg! size-6! shrink-0 gap-0! border! p-0! data-[state=on]:shadow-none!"
          :aria-label="opt.slot === 'all_fields_slot' ? t('search.allFieldsLabel') : undefined"
          :data-test="
            opt.slot === 'all_fields_slot'
              ? `${dataTestPrefix}-all-fields-btn`
              : `${dataTestPrefix}-interesting-fields-btn`
          "
        >
          <template v-if="opt.slot === 'all_fields_slot'">
            <OIcon name="schema" size="sm"></OIcon>
            <OTooltip max-width="18.75rem" side="right" align="center">
              <template #content>
                <span class="font-semibold">{{ t("search.allFieldsLabel") }}</span>
                <hr class="my-1 opacity-50" />
                {{ t("search.allFieldsWarningMsg") }}
              </template>
            </OTooltip>
          </template>
          <template v-else-if="opt.slot === 'interesting_fields_slot' && showQuickMode">
            <OIcon name="info-outline" size="sm" />
            <OTooltip
              :content="t('search.showOnlyInterestingFields')"
              max-width="18.75rem"
              side="right"
              align="center"
            />
          </template>
          <template v-else>{{ opt.label }}</template>
        </OToggleGroupItem>
      </OToggleGroup>
    </div>

    <div class="ms-auto flex shrink-0 items-center justify-end gap-1">
      <div v-if="pagesNumber > 1" class="flex h-6 items-center gap-0.5">
        <OTooltip
          :content="t('common.totalFields', { count: totalFieldsCount })"
          max-width="18.75rem"
          side="left"
          align="center"
        />

        <OButton
          v-if="!allPagesVisible"
          :data-test="`${dataTestPrefix}-fields-list-pagination-firstpage-button`"
          variant="ghost"
          size="icon-chip"
          :disabled="isFirstPage"
          icon-left="fast-rewind"
          :aria-label="t('search.firstPage')"
          @click="$emit('first-page')"
        >
          <OTooltip :content="t('search.firstPage')" />
        </OButton>

        <template v-for="page in visiblePages" :key="page">
          <OButton
            variant="ghost"
            size="icon-chip"
            class="ring-1 ring-inset"
            :class="
              currentPage === page
                ? 'text-pagination-item-active-text! bg-pagination-item-active-bg! ring-transparent dark:bg-[color-mix(in_srgb,var(--color-accent)_12%,transparent)]!'
                : 'text-text-secondary! ring-transparent'
            "
            :aria-current="currentPage === page ? 'page' : undefined"
            :data-test="`${dataTestPrefix}-fields-list-pagination-page-${page}-button`"
            @click="$emit('set-page', page)"
          >
            {{ page }}
          </OButton>
        </template>

        <OButton
          v-if="!allPagesVisible"
          :data-test="`${dataTestPrefix}-fields-list-pagination-lastpage-button`"
          variant="ghost"
          size="icon-chip"
          :disabled="isLastPage"
          icon-left="fast-forward"
          :aria-label="t('search.lastPage')"
          @click="$emit('last-page')"
        >
          <OTooltip :content="t('search.lastPage')" />
        </OButton>
      </div>

      <OButton
        v-if="showReset"
        variant="ghost"
        size="icon-chip"
        :data-test="`${dataTestPrefix}-fields-list-reset-icon`"
        :aria-label="t('search.resetFields')"
        icon-left="restart-alt"
        @click="$emit('reset-fields')"
      >
        <OTooltip
          :content="t('search.resetFields')"
          max-width="18.75rem"
          side="left"
          align="center"
        />
      </OButton>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useI18nTyped } from "@/types/i18n";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";

const { t } = useI18nTyped();

interface Props {
  dataTestPrefix?: string;
  showSchemaToggle?: boolean;
  showQuickMode?: boolean;
  useUserDefinedSchemas?: string;
  showOnlyInterestingFields?: boolean;
  schemaToggleOptions?: any[];
  interestingFieldsToggleOptions?: any[];
  currentPage: number;
  pagesNumber: number;
  isFirstPage: boolean;
  isLastPage: boolean;
  totalFieldsCount: number;
  /** Pages without table columns have nothing to reset. */
  showReset?: boolean;
}

const props = withDefaults(defineProps<Props>(), {
  dataTestPrefix: "logs-page",
  showReset: true,
  showSchemaToggle: false,
  showQuickMode: false,
  useUserDefinedSchemas: "",
  showOnlyInterestingFields: false,
  schemaToggleOptions: () => [],
  interestingFieldsToggleOptions: () => [],
});

defineEmits<{
  "toggle-schema": [value: string];
  "toggle-interesting-fields": [value: boolean];
  "first-page": [];
  "last-page": [];
  "set-page": [page: number];
  "reset-fields": [];
}>();

const visiblePages = computed(() => {
  const pages: number[] = [];
  const { currentPage, pagesNumber } = props;

  if (pagesNumber <= 3) {
    for (let i = 1; i <= pagesNumber; i++) {
      pages.push(i);
    }
  } else {
    let startPage = Math.max(1, currentPage - 1);
    let endPage = Math.min(pagesNumber, startPage + 2);

    if (endPage === pagesNumber) {
      startPage = Math.max(1, endPage - 2);
    }

    for (let i = startPage; i <= endPage; i++) {
      pages.push(i);
    }
  }

  return pages;
});

// First/last only help when some pages are off-screen.
const allPagesVisible = computed(() => props.pagesNumber <= 3);
</script>
