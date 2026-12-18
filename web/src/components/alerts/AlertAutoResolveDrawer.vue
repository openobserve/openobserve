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
  <ODrawer
    :open="open"
    size="lg"
    :title="title"
    :sub-title="subTitle"
    title-data-test="alert-autoresolve-drawer-title"
    sub-title-data-test="alert-autoresolve-drawer-subtitle"
    :secondary-button-label="mode === 'list' ? t('common.close') : undefined"
    :primary-button-label="mode === 'list' && canAct ? t('common.add') : undefined"
    primary-button-data-test="alert-autoresolve-drawer-add"
    :primary-button-disabled="!block?.canAdd"
    :primary-button-loading="block?.adding"
    :close-guard="() => !busy"
    data-test="alert-autoresolve-drawer"
    @update:open="setOpen"
    @click:secondary="setOpen(false)"
    @click:primary="block?.add()"
  >
    <div v-if="!target" class="flex flex-col gap-2" data-test="alert-autoresolve-drawer-loading">
      <OSkeleton class="h-4 w-24" />
      <OSkeleton class="h-24 w-full" />
    </div>
    <template v-else>
      <!-- Kept mounted behind the other modes, so text typed in the box is there on the way back. -->
      <AlertAutoResolveBlock
        v-show="mode === 'list'"
        ref="block"
        :alert="target"
        :can-act="canAct"
        nested
        :not-attached="notAttached"
        :retrying="attach.isPending.value"
        @use-saved="openPicker(null)"
        @swap="openPicker"
        @edit="openEdit"
        @retry="retry"
      />
      <AlertAutoResolvePicker
        v-if="mode === 'pick'"
        :alert="target"
        :swapping="swapping"
        :busy="locked"
        :refusal="pickRefusal"
        @attach="onAttach"
        @cancel="leave"
        @back="leave"
      />
      <AutoResolveSavedForm
        v-else-if="mode === 'edit' && editing"
        :key="editing.id"
        :saved="editing"
        :max-connections="maxConnections"
        @saved="toList"
        @cancel="toList"
      >
        <template #before-impact>
          <OInput
            :model-value="
              editingAlerts.hidden ? alertsList(editingAlerts, t) : editingAlerts.names.join(', ')
            "
            :label="t('autoresolve.saved.field.startsFrom')"
            :help-text="t('alerts.autoresolve.drawer.editStartsFromHint')"
            readonly
            data-test="alert-autoresolve-drawer-starts-from"
          />
        </template>
      </AutoResolveSavedForm>
    </template>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useQuery } from "@tanstack/vue-query";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import AlertAutoResolveBlock from "@/components/alerts/AlertAutoResolveBlock.vue";
import AlertAutoResolvePicker from "@/components/alerts/AlertAutoResolvePicker.vue";
import { useAlertAutoResolveAttach } from "@/components/alerts/useAlertAutoResolveAttach";
import AutoResolveSavedForm from "@/components/autoresolve/AutoResolveSavedForm.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import { alertDetailQuery } from "@/services/alerts.queries";
import { DEFAULT_MAX_CONNECTIONS } from "@/services/autoresolve";
import { autoresolveSummaryQuery } from "@/services/autoresolve.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type { AlertAutoResolveTarget } from "@/utils/autoresolve/alertAutoResolve";
import { alertsList } from "@/utils/autoresolve/autoresolveText";

const props = withDefaults(
  defineProps<{
    open: boolean;
    /** A saved alert; without `creates_incident` the drawer reads it from the alert. */
    alert: Omit<AlertAutoResolveTarget, "creates_incident"> & {
      creates_incident?: boolean;
      folderId?: string;
    };
    /** The person may change the alert. */
    canAct?: boolean;
  }>(),
  { canAct: true },
);

const emit = defineEmits<{ "update:open": [value: boolean] }>();

const { t } = useI18nTyped();
const orgId = useOrgId();

// The alert list does not carry whether an alert opens incidents, so one read of the alert says.
const needsDetail = computed(
  () => props.alert.creates_incident === undefined && !props.alert.unsupported,
);
const detail = useQuery(() =>
  Object.assign(
    alertDetailQuery(orgId.value, props.alert.id, props.alert.folderId, { silentForbidden: true }),
    { enabled: props.open && needsDetail.value && !!orgId.value },
  ),
);
const target = computed<AlertAutoResolveTarget | null>(() => {
  if (needsDetail.value && detail.isPending.value) return null;
  return {
    id: props.alert.id,
    name: props.alert.name,
    unsupported: props.alert.unsupported,
    // An unread alert counts as one that opens none: the server still refuses a second runner.
    creates_incident: props.alert.creates_incident ?? detail.data.value?.creates_incident === true,
  };
});

const summary = useQuery(() =>
  Object.assign(autoresolveSummaryQuery(orgId.value), { enabled: props.open && !!orgId.value }),
);
const maxConnections = computed(
  () => summary.data.value?.max_connections || DEFAULT_MAX_CONNECTIONS,
);

const {
  mode,
  swapping,
  editing,
  pickRefusal,
  notAttached,
  busy,
  locked,
  editingAlerts,
  title: pickTitle,
  subTitle: pickSubTitle,
  attach,
  toList,
  leave,
  openPicker,
  openEdit,
  onAttach,
  retry,
} = useAlertAutoResolveAttach(() => props.alert);
const block = ref<InstanceType<typeof AlertAutoResolveBlock> | null>(null);
// Closing mid-write would let the late failure show on, and retry onto, the next alert opened.
const setOpen = (open: boolean) => {
  if (open || !busy.value) emit("update:open", open);
};

// A failed swap's Retry is kept per alert, so opening or closing leaves it in place.
watch(
  () => [props.open, props.alert.id],
  () => toList(),
);

const title = computed<I18nText>(() =>
  mode.value === "list"
    ? t("alerts.autoresolve.drawer.title", { alert: raw(props.alert.name) })
    : pickTitle.value,
);
const subTitle = computed<I18nText>(() =>
  mode.value === "list" ? t("alerts.autoresolve.drawer.subtitle") : pickSubTitle.value,
);
</script>
