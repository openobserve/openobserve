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
  <div class="flex flex-col gap-4" data-test="alert-autoresolve-block">
    <div
      v-if="attached.isPending.value"
      class="flex flex-col gap-2"
      data-test="alert-autoresolve-block-loading"
    >
      <OSkeleton class="h-4 w-24" />
      <OSkeleton class="h-24 w-full" />
    </div>

    <OInlineNotice
      v-else-if="attached.isError.value"
      variant="error"
      wrap
      :text="loadError"
      data-test="alert-autoresolve-block-load-error"
    />

    <section v-else-if="rows.length || notAttached" class="flex flex-col gap-2">
      <h3
        class="text-text-secondary m-0 text-xs font-semibold tracking-wide uppercase"
        data-test="alert-autoresolve-block-count"
      >
        {{ t("alerts.autoresolve.block.attached", { count: rows.length }) }}
      </h3>
      <AlertAutoResolveRow
        v-for="saved in rows"
        :key="saved.id"
        :saved="saved"
        :alert="alert"
        :can-act="canAct"
        :nested="nested"
        :hide-runs="hideRuns"
        @edit="(view) => emit('edit', view)"
        @swap="(view) => emit('swap', view)"
      />
      <div
        v-if="notAttached"
        class="border-border-default rounded-surface flex flex-col gap-2 border border-dashed p-3"
        data-test="alert-autoresolve-block-not-attached"
      >
        <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span class="text-text-heading font-semibold wrap-anywhere">
            {{ notAttached.saved.name }}
          </span>
          <OTag variant="error-soft" size="sm">
            {{ t("alerts.autoresolve.block.notAttached") }}
          </OTag>
          <OButton
            variant="outline"
            size="sm"
            class="ms-auto"
            :loading="retrying"
            :disabled="locked"
            data-test="alert-autoresolve-block-retry"
            @click="emit('retry')"
          >
            {{ t("common.retry") }}
          </OButton>
        </div>
        <OInlineNotice
          variant="error"
          wrap
          :text="notAttached.refusal"
          data-test="alert-autoresolve-block-not-attached-refusal"
        />
      </div>
    </section>

    <slot name="runs" />

    <section
      v-if="canAct && !(single && (runner || notAttached))"
      :class="[
        'flex flex-col gap-3',
        rows.length || notAttached || $slots.runs ? 'border-border-subtle border-t pt-4' : '',
      ]"
    >
      <h3
        v-if="rows.length || notAttached"
        class="text-text-heading m-0 text-sm font-semibold"
        data-test="alert-autoresolve-block-add-another"
      >
        {{ t("alerts.autoresolve.block.addAnother") }}
      </h3>
      <AlertAutoResolveAddBox ref="addBox" :alert="alert" @use-saved="emit('use-saved')" />
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useQuery } from "@tanstack/vue-query";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import AlertAutoResolveAddBox from "@/components/alerts/AlertAutoResolveAddBox.vue";
import AlertAutoResolveRow from "@/components/alerts/AlertAutoResolveRow.vue";
import { useAlertAutoResolveLock } from "@/components/alerts/useAlertAutoResolveAttach";
import { useOrgId } from "@/composables/query/useOrgId";
import {
  autoresolveErrorMessage,
  autoresolveForbiddenMessage,
  type AutoResolveSaved,
} from "@/services/autoresolve";
import { autoresolveSavedListQuery } from "@/services/autoresolve.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  incidentRunner,
  type AlertAutoResolveNotAttached,
  type AlertAutoResolveTarget,
} from "@/utils/autoresolve/alertAutoResolve";

const props = withDefaults(
  defineProps<{
    /** A saved alert: every change here is written at once. */
    alert: AlertAutoResolveTarget;
    /** The person may change the alert. */
    canAct: boolean;
    /** Shown inside a drawer, so a confirm does not dim the page again. */
    nested?: boolean;
    notAttached?: AlertAutoResolveNotAttached | null;
    retrying?: boolean;
    /** Passed to each row: no last run and no Run now. */
    hideRuns?: boolean;
    /** The alert runs one AutoResolve, so the add box leaves once one is attached. */
    single?: boolean;
  }>(),
  { nested: false, notAttached: null, retrying: false, hideRuns: false, single: false },
);

const emit = defineEmits<{
  "use-saved": [];
  edit: [saved: AutoResolveSaved];
  swap: [saved: AutoResolveSaved];
  retry: [];
}>();

const { t } = useI18nTyped();
const orgId = useOrgId();

const attached = useQuery(() =>
  Object.assign(autoresolveSavedListQuery(orgId.value, props.alert.id), {
    enabled: !!orgId.value && !!props.alert.id,
  }),
);
const rows = computed(() => attached.data.value ?? []);
// The server counts only enabled links toward the one AutoResolve; a paused one leaves room.
const runner = computed(() => incidentRunner(rows.value, props.alert));
const loadError = computed<I18nText>(() => {
  const error = attached.error.value;
  const message = autoresolveForbiddenMessage(error) ?? autoresolveErrorMessage(error);
  return message ? raw(message) : t("alerts.autoresolve.block.loadFailed");
});

const { locked, attached: endRetry } = useAlertAutoResolveLock(() => props.alert.id);
// Another session may fill the failed swap's place; only a fresh read, not a stale row, says so.
watch(
  () => attached.data.value,
  (now = []) => {
    const pick = props.notAttached?.saved.id;
    const landed = props.alert.creates_incident
      ? incidentRunner(now, props.alert)
      : now.some((s) => s.id === pick);
    if (pick && landed) {
      endRetry();
    }
  },
);

const addBox = ref<InstanceType<typeof AlertAutoResolveAddBox> | null>(null);

defineExpose({
  /** Saves what is typed in the text box as a new AutoResolve attached to the alert. */
  add: () => addBox.value?.add(),
  canAdd: computed(() => addBox.value?.canAdd ?? false),
  adding: computed(() => addBox.value?.adding ?? false),
  /** The text box for another AutoResolve is shown. */
  offersAdd: computed(() => !!addBox.value),
});
</script>
