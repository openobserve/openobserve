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
    v-if="shown"
    class="rounded-default bg-surface-overlay border-border-default border"
    data-test="alert-form-autoresolve"
  >
    <div class="border-border-default flex items-center border-b px-3 py-2.5">
      <div class="rounded-default bg-theme-accent me-2 h-4 w-0.75 shrink-0" />
      <span
        class="text-compact text-text-heading font-semibold"
        data-test="alert-form-autoresolve-title"
      >
        {{ t("alerts.autoresolve.label") }}
      </span>
      <span
        v-if="target"
        class="text-text-secondary ms-2 text-xs"
        data-test="alert-form-autoresolve-saves-at-once"
      >
        {{ t("alerts.autoresolve.drawer.subtitle") }}
      </span>
    </div>

    <div class="flex flex-col gap-3 px-3 py-3">
      <p
        v-if="!target"
        class="text-text-secondary m-0 text-sm"
        data-test="alert-form-autoresolve-save-first"
      >
        {{ t("alerts.autoresolve.saveFirst") }}
      </p>
      <template v-else>
        <AlertAutoResolveBlock
          ref="block"
          :alert="target"
          can-act
          :not-attached="notAttached"
          :retrying="attach.isPending.value"
          @use-saved="openPicker(null)"
          @swap="openPicker"
          @edit="openEdit"
          @retry="retry"
        />
        <div class="flex justify-end">
          <OButton
            variant="primary"
            size="sm-action"
            :disabled="!block?.canAdd"
            :loading="block?.adding"
            data-test="alert-form-autoresolve-add"
            @click="block?.add()"
          >
            {{ t("common.add") }}
          </OButton>
        </div>

        <!-- A drawer, not in place: the saved form's submit would rise to the alert's own form. -->
        <ODrawer
          :open="mode !== 'list'"
          size="lg"
          :title="title"
          :sub-title="subTitle"
          data-test="alert-form-autoresolve-drawer"
          @update:open="toList"
        >
          <AlertAutoResolvePicker
            v-if="mode === 'pick'"
            :alert="target"
            :swapping="swapping"
            :busy="locked"
            :refusal="pickRefusal"
            @attach="onAttach"
            @cancel="toList"
            @back="toList"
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
                  editingAlerts.hidden
                    ? alertsList(editingAlerts, t)
                    : editingAlerts.names.join(', ')
                "
                :label="t('autoresolve.saved.field.startsFrom')"
                :help-text="t('alerts.autoresolve.drawer.editStartsFromHint')"
                readonly
                data-test="alert-form-autoresolve-starts-from"
              />
            </template>
          </AutoResolveSavedForm>
        </ODrawer>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useQuery } from "@tanstack/vue-query";
import OButton from "@/lib/core/Button/OButton.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import AlertAutoResolveBlock from "@/components/alerts/AlertAutoResolveBlock.vue";
import AlertAutoResolvePicker from "@/components/alerts/AlertAutoResolvePicker.vue";
import { useAlertAutoResolveAttach } from "@/components/alerts/useAlertAutoResolveAttach";
import { useAlertListAutoResolve } from "@/components/alerts/useAlertListAutoResolve";
import AutoResolveSavedForm from "@/components/autoresolve/AutoResolveSavedForm.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import { DEFAULT_MAX_CONNECTIONS } from "@/services/autoresolve";
import { autoresolveSummaryQuery } from "@/services/autoresolve.queries";
import { raw, useI18nTyped } from "@/types/i18n";
import type { AlertAutoResolveTarget } from "@/utils/autoresolve/alertAutoResolve";
import { alertsList } from "@/utils/autoresolve/autoresolveText";

const props = defineProps<{
  /** The alert as the form loaded it; one that is not saved yet has no id. */
  alert: { id?: string; name?: string; creates_incident?: boolean };
  /** The alert type the form holds now; only "false" is a scheduled alert. */
  isRealTime: string | boolean;
}>();

const { t } = useI18nTyped();
const orgId = useOrgId();

// The list locks anomaly and SLO rows only, and this section shows for neither.
const autoResolve = useAlertListAutoResolve(() => false, { value: raw("") });

const alertId = computed(() => props.alert.id ?? "");
const alertName = computed(() => props.alert.name ?? "");
const action = computed(() =>
  autoResolve.action({
    alert_id: alertId.value,
    name: alertName.value,
    // The form holds the type as text, and the text "false" would read as true.
    is_real_time: String(props.isRealTime) !== "false",
  }),
);
const shown = computed(() => autoResolve.shown && !action.value.unsupported);

const target = computed<AlertAutoResolveTarget | null>(() =>
  alertId.value
    ? {
        id: alertId.value,
        name: alertName.value,
        unsupported: action.value.unsupported,
        creates_incident: props.alert.creates_incident === true,
      }
    : null,
);

const summary = useQuery(() =>
  Object.assign(autoresolveSummaryQuery(orgId.value), {
    enabled: shown.value && !!target.value && !!orgId.value,
  }),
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
  locked,
  editingAlerts,
  title,
  subTitle,
  attach,
  toList,
  openPicker,
  openEdit,
  onAttach,
  retry,
} = useAlertAutoResolveAttach(() => ({ id: alertId.value, name: alertName.value }));
const block = ref<InstanceType<typeof AlertAutoResolveBlock> | null>(null);
</script>
