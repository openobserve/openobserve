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
  <ODialog
    :open="open"
    size="sm"
    :title="t('autoresolve.saved.removeLink.title', { name: raw(name) })"
    :secondary-button-label="t('common.cancel')"
    :primary-button-label="t('common.remove')"
    primary-button-variant="destructive"
    primary-button-data-test="autoresolve-remove-link-confirm"
    initial-focus="secondary"
    :nested="nested"
    data-test="autoresolve-remove-link-dialog"
    @update:open="(value) => emit('update:open', value)"
    @click:secondary="emit('update:open', false)"
    @click:primary="onConfirm"
  >
    <div class="flex flex-col gap-2 text-left" data-test="autoresolve-remove-link-body">
      <p class="m-0 wrap-anywhere">
        <template v-if="alertName === null">
          {{ t("autoresolve.saved.removeLink.deleted") }}
        </template>
        <i18n-t v-else keypath="autoresolve.saved.removeLink.stops" tag="span" scope="global">
          <template #alert>
            <span class="text-text-heading font-semibold">{{ alertName }}</span>
          </template>
        </i18n-t>
        <template v-if="others.length || othersHidden">
          {{ " " }}
          <i18n-t keypath="autoresolve.saved.removeLink.still" tag="span" scope="global">
            <template #alerts>
              <span class="text-text-heading font-semibold">{{
                alertsList({ names: others, hidden: othersHidden }, t)
              }}</span>
            </template>
          </i18n-t>
        </template>
      </p>
      <p class="text-text-secondary m-0">{{ t("autoresolve.saved.removeLink.stays") }}</p>
    </div>
  </ODialog>
</template>

<script setup lang="ts">
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { alertsList } from "@/utils/autoresolve/autoresolveText";

withDefaults(
  defineProps<{
    open: boolean;
    /** The AutoResolve the link belongs to. */
    name: string;
    /** The alert the link is removed from; null when that alert was deleted. */
    alertName: string | null;
    /** The other alerts it keeps starting from. */
    others?: readonly string[];
    /** How many more of them the person cannot see. */
    othersHidden?: number;
    /** Opened from a drawer that already dims the page. */
    nested?: boolean;
  }>(),
  { others: () => [], othersHidden: 0, nested: false },
);

const emit = defineEmits<{ "update:open": [value: boolean]; confirm: [] }>();

const { t } = useI18nTyped();

const onConfirm = () => {
  emit("update:open", false);
  emit("confirm");
};
</script>
