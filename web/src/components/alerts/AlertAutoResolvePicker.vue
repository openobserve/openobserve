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
  <div class="flex flex-col gap-3" data-test="alert-autoresolve-picker">
    <div v-if="loading" class="flex flex-col gap-3" data-test="alert-autoresolve-picker-loading">
      <OSkeleton class="h-8.5 w-full" />
      <OSkeleton class="h-24 w-full" />
      <OSkeleton class="h-24 w-full" />
    </div>

    <OInlineNotice
      v-else-if="loadError"
      variant="error"
      wrap
      :text="loadError"
      data-test="alert-autoresolve-picker-load-error"
    />

    <div
      v-else-if="!savedAll.length"
      class="flex flex-col items-start gap-2"
      data-test="alert-autoresolve-picker-none"
    >
      <span class="text-text-heading font-semibold">
        {{ t("alerts.autoresolve.picker.noneTitle") }}
      </span>
      <p class="text-text-secondary m-0 text-sm">{{ t("alerts.autoresolve.picker.noneHint") }}</p>
      <OButton
        variant="outline"
        size="sm-action"
        data-test="alert-autoresolve-picker-back"
        @click="emit('back')"
      >
        {{ t("alerts.autoresolve.picker.back") }}
      </OButton>
    </div>

    <p
      v-else-if="!attachable.length"
      class="text-text-body m-0 text-sm"
      data-test="alert-autoresolve-picker-none-attachable"
    >
      {{ t("alerts.autoresolve.picker.noneAttachable") }}
    </p>

    <template v-else>
      <OSearchInput
        v-model="search"
        :placeholder="t('autoresolve.saved.list.search')"
        data-test="alert-autoresolve-picker-search"
      />
      <span
        class="text-text-secondary text-xs font-semibold tracking-wide uppercase"
        data-test="alert-autoresolve-picker-count"
      >
        {{ t("alerts.autoresolve.picker.count", { count: shown.length }) }}
      </span>
      <p
        v-if="!shown.length"
        class="text-text-secondary m-0 text-sm"
        data-test="alert-autoresolve-picker-no-match"
      >
        {{ t("alerts.autoresolve.picker.noMatch") }}
      </p>
      <ORadioGroup
        v-else
        :model-value="selectedId"
        :label="t('alerts.autoresolve.add.savedLabel')"
        :disabled="busy"
        orientation="vertical"
        @update:model-value="(id) => (selectedId = String(id))"
      >
        <ORadio
          v-for="row in shown"
          :key="row.saved.id"
          :value="row.saved.id"
          variant="card"
          :data-test="`alert-autoresolve-picker-option-${row.saved.id}`"
        >
          <template #label>
            <span
              class="flex flex-col gap-1"
              :data-test="`alert-autoresolve-picker-row-${row.saved.id}`"
            >
              <span
                class="text-text-heading font-semibold wrap-anywhere"
                data-test="alert-autoresolve-picker-name"
              >
                {{ row.saved.name }}
              </span>
              <span
                class="text-text-secondary text-xs font-normal wrap-anywhere"
                data-test="alert-autoresolve-picker-goal"
              >
                {{ row.saved.goal }}
              </span>
              <span
                class="text-text-secondary flex flex-wrap items-center gap-x-2 gap-y-1 text-xs font-normal"
              >
                <span>{{ t("autoresolve.saved.field.connections") }}</span>
                <OTag
                  v-for="connection in row.saved.connections"
                  :key="connection.id"
                  variant="default-soft"
                  size="sm"
                  class="max-w-full"
                  :label="raw(connection.name)"
                  data-test="alert-autoresolve-picker-mcp"
                />
              </span>
              <span
                v-if="row.others.names.length || row.others.hidden"
                class="text-text-secondary text-xs font-normal wrap-anywhere"
                data-test="alert-autoresolve-picker-also"
              >
                {{
                  t("alerts.autoresolve.picker.alsoStartsFrom", {
                    alerts: alertsList(row.others, t),
                  })
                }}
              </span>
            </span>
          </template>
        </ORadio>
      </ORadioGroup>

      <OBanner
        v-if="selected && runner"
        variant="warning"
        dense
        data-test="alert-autoresolve-picker-only-one"
      >
        <span class="wrap-anywhere">
          {{ t("alerts.autoresolve.add.onlyOne", { name: raw(runner.name) }) }}
        </span>
        <template #footer>
          <div class="flex flex-wrap items-center gap-2">
            <OButton
              variant="primary"
              size="sm"
              :loading="busy"
              data-test="alert-autoresolve-picker-swap-instead"
              @click="emit('attach', selected, runner)"
            >
              {{ t("alerts.autoresolve.add.swapInstead") }}
            </OButton>
            <OButton
              variant="outline"
              size="sm"
              :disabled="busy"
              data-test="alert-autoresolve-picker-only-one-cancel"
              @click="emit('cancel')"
            >
              {{ t("common.cancel") }}
            </OButton>
          </div>
        </template>
      </OBanner>
      <OBanner
        v-else-if="selected"
        variant="info"
        dense
        data-test="alert-autoresolve-picker-effect"
      >
        <div class="flex flex-col gap-1 wrap-anywhere">
          <template v-if="swapping">
            <span>
              {{ t("alerts.autoresolve.picker.swapRemoves", { name: raw(swapping.name) }) }}
            </span>
            <span>
              {{ t("alerts.autoresolve.picker.swapAttaches", { name: raw(selected.name) }) }}
            </span>
          </template>
          <span v-else>
            {{
              alert.creates_incident
                ? t("alerts.autoresolve.picker.attachingIncident", { alert: raw(alert.name) })
                : t("alerts.autoresolve.picker.attaching", { alert: raw(alert.name) })
            }}
          </span>
        </div>
      </OBanner>
    </template>

    <OInlineNotice
      v-if="refusal"
      variant="error"
      wrap
      :text="refusal"
      data-test="alert-autoresolve-picker-refusal"
    />

    <div
      v-if="!loading && !(selected && runner)"
      class="flex flex-wrap items-center justify-end gap-2"
      data-test="alert-autoresolve-picker-actions"
    >
      <OButton
        variant="outline"
        size="sm-action"
        :disabled="busy"
        data-test="alert-autoresolve-picker-cancel"
        @click="emit('cancel')"
      >
        {{ t("common.cancel") }}
      </OButton>
      <OButton
        v-if="attachable.length"
        variant="primary"
        size="sm-action"
        :disabled="!selected"
        :loading="busy"
        data-test="alert-autoresolve-picker-attach"
        @click="selected && emit('attach', selected, swapping)"
      >
        {{ swapping ? t("alerts.autoresolve.picker.swap") : t("alerts.autoresolve.picker.attach") }}
      </OButton>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useQuery } from "@tanstack/vue-query";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import ORadio from "@/lib/forms/Radio/ORadio.vue";
import ORadioGroup from "@/lib/forms/Radio/ORadioGroup.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import type { AutoResolveSaved } from "@/services/autoresolve";
import { autoresolveSavedListQuery, autoresolveSummaryQuery } from "@/services/autoresolve.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  attachableSaved,
  incidentRunner,
  linkedAlerts,
  type AlertAutoResolveTarget,
} from "@/utils/autoresolve/alertAutoResolve";
import { alertsList } from "@/utils/autoresolve/autoresolveText";

const props = withDefaults(
  defineProps<{
    alert: AlertAutoResolveTarget;
    /** The attached AutoResolve the pick replaces; absent when the pick is only added. */
    swapping?: AutoResolveSaved | null;
    /** The parent is writing the pick. */
    busy?: boolean;
    /** Why the parent's write of the pick was refused. */
    refusal?: I18nText | null;
  }>(),
  { swapping: null, busy: false, refusal: null },
);

const emit = defineEmits<{
  /** The pick and the attached AutoResolve it replaces; null when it is only added. */
  attach: [saved: AutoResolveSaved, replacing: AutoResolveSaved | null];
  cancel: [];
  /** With nothing saved yet, the text box is how the first one is made. */
  back: [];
}>();

const { t } = useI18nTyped();
const orgId = useOrgId();

const list = useQuery(() =>
  Object.assign(autoresolveSavedListQuery(orgId.value), { enabled: !!orgId.value }),
);
const summary = useQuery(() =>
  Object.assign(autoresolveSummaryQuery(orgId.value), { enabled: !!orgId.value }),
);
// Only an alert that opens incidents is held to one AutoResolve, so only it needs its own read.
const attached = useQuery(() =>
  Object.assign(autoresolveSavedListQuery(orgId.value, props.alert.id), {
    enabled: !!orgId.value && props.alert.creates_incident,
  }),
);

const loading = computed(
  () =>
    list.isPending.value ||
    summary.isPending.value ||
    (props.alert.creates_incident && attached.isPending.value),
);
const loadError = computed<I18nText | null>(() =>
  list.isError.value || summary.isError.value ? t("alerts.autoresolve.picker.loadFailed") : null,
);

// DR-7: a pick on an alert that already runs one can only replace it; a swap already does.
const runner = computed(() =>
  props.swapping ? null : incidentRunner(attached.data.value ?? [], props.alert),
);

const savedAll = computed(() => list.data.value ?? []);
// D29: what the person may not attach is left out, with no tag and no reason.
const attachable = computed(() =>
  attachableSaved(savedAll.value, summary.data.value, props.alert.id).map((saved) => ({
    saved,
    others: linkedAlerts(saved, props.alert.id),
  })),
);

const search = ref("");
const shown = computed(() => {
  const needle = search.value.trim().toLocaleLowerCase();
  if (!needle) return attachable.value;
  return attachable.value.filter(({ saved, others }) =>
    [saved.name, saved.goal, ...saved.connections.map((c) => c.name), ...others.names].some(
      (text) => text.toLocaleLowerCase().includes(needle),
    ),
  );
});

const selectedId = ref("");
// A pick the search hides is no longer on screen, so it cannot be attached.
const selected = computed(
  () => shown.value.find((row) => row.saved.id === selectedId.value)?.saved ?? null,
);
</script>
