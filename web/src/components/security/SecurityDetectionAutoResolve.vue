<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- A detection opens cases, so it runs one AutoResolve and its runs show on those cases. -->
<template>
  <div class="flex flex-col gap-4" data-test="security-detection-autoresolve">
    <div
      v-if="attached.isPending.value"
      class="flex flex-col gap-2"
      data-test="security-detection-autoresolve-loading"
    >
      <OSkeleton class="h-4 w-24" />
      <OSkeleton class="h-24 w-full" />
    </div>

    <OInlineNotice
      v-else-if="attached.isError.value"
      variant="error"
      wrap
      :text="loadError"
      :action-label="t('common.retry')"
      action-data-test="security-detection-autoresolve-retry"
      data-test="security-detection-autoresolve-load-error"
      @action="attached.refetch()"
    />

    <template v-else-if="attached.data.value?.length || notAttached">
      <AlertAutoResolveBlock
        ref="block"
        :alert="alert"
        :can-act="canAct"
        nested
        single
        hide-runs
        :not-attached="notAttached"
        :retrying="attach.isPending.value"
        @swap="openPicker"
        @edit="openEdit"
        @retry="retry"
        @use-saved="openPicker(null)"
      />
      <div v-if="block?.offersAdd && !blocked" class="flex justify-end">
        <OButton
          variant="primary"
          size="sm-action"
          :disabled="!block.canAdd"
          :loading="block.adding"
          data-test="security-detection-autoresolve-add"
          @click="block.add()"
        >
          {{ t("common.add") }}
        </OButton>
      </div>
      <p
        v-if="!canAct"
        class="text-text-secondary m-0 flex items-center gap-1.5 text-xs"
        data-test="security-detection-autoresolve-read-only"
      >
        <OIcon name="lock" size="xs" class="shrink-0" />
        {{ t("siem.access.needsAuthor") }}
      </p>
      <p
        class="text-text-secondary m-0 flex flex-wrap items-center gap-x-1.5 text-xs"
        data-test="security-detection-autoresolve-runs"
      >
        <span>{{ t("alerts.autoresolve.detection.runsOnCases") }}</span>
        <OButton
          variant="link"
          size="xs"
          data-test="security-detection-autoresolve-open-cases"
          @click="openCases"
        >
          {{ t("alerts.autoresolve.detection.openCases") }}
        </OButton>
      </p>
    </template>

    <div
      v-else
      class="rounded-surface border-border-default flex flex-col gap-3 border border-dashed p-4"
      data-test="security-detection-autoresolve-empty"
    >
      <div class="flex items-start gap-3">
        <OIcon name="auto-fix-high" size="md" class="text-text-secondary shrink-0" />
        <div class="flex flex-col gap-0.5">
          <p class="text-text-heading m-0 text-sm font-semibold">
            {{ t("alerts.autoresolve.detection.emptyTitle") }}
          </p>
          <p class="text-text-secondary m-0 text-xs">
            {{
              t(
                askedIn === "slack"
                  ? "alerts.autoresolve.detection.leadSlack"
                  : "alerts.autoresolve.detection.lead",
              )
            }}
          </p>
        </div>
      </div>
      <template v-if="canAct">
        <AlertAutoResolveAddBox
          ref="addBox"
          :alert="alert"
          hide-lead
          @use-saved="openPicker(null)"
        />
        <div v-if="!blocked" class="flex justify-end">
          <OButton
            variant="primary"
            size="sm-action"
            :disabled="!addBox?.canAdd"
            :loading="addBox?.adding"
            data-test="security-detection-autoresolve-add"
            @click="addBox?.add()"
          >
            {{ t("common.add") }}
          </OButton>
        </div>
      </template>
      <p
        v-else
        class="text-text-secondary m-0 flex items-center gap-1.5 text-xs"
        data-test="security-detection-autoresolve-read-only"
      >
        <OIcon name="lock" size="xs" class="shrink-0" />
        {{ t("siem.access.needsAuthor") }}
      </p>
    </div>

    <!-- Mounted with the tab, so it stacks above the detection drawer it opens from. -->
    <ODrawer
      :open="mode !== 'list'"
      size="lg"
      :title="title"
      :sub-title="subTitle"
      :close-guard="() => !busy"
      data-test="security-detection-autoresolve-drawer"
      @update:open="leave"
    >
      <AlertAutoResolvePicker
        v-if="mode === 'pick'"
        :alert="alert"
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
            data-test="security-detection-autoresolve-starts-from"
          />
        </template>
      </AutoResolveSavedForm>
    </ODrawer>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useQuery } from "@tanstack/vue-query";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import AlertAutoResolveAddBox from "@/components/alerts/AlertAutoResolveAddBox.vue";
import AlertAutoResolveBlock from "@/components/alerts/AlertAutoResolveBlock.vue";
import AlertAutoResolvePicker from "@/components/alerts/AlertAutoResolvePicker.vue";
import { useAlertAutoResolveAttach } from "@/components/alerts/useAlertAutoResolveAttach";
import AutoResolveSavedForm from "@/components/autoresolve/AutoResolveSavedForm.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import {
  autoresolveErrorMessage,
  autoresolveForbiddenMessage,
  DEFAULT_MAX_CONNECTIONS,
} from "@/services/autoresolve";
import { autoresolveSavedListQuery, autoresolveSummaryQuery } from "@/services/autoresolve.queries";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  alertAutoResolveBlocked,
  approvalAskedIn,
  type AlertAutoResolveTarget,
} from "@/utils/autoresolve/alertAutoResolve";
import { alertsList } from "@/utils/autoresolve/autoresolveText";

const props = defineProps<{
  /** The detection's alert; every change here is written at once. */
  alert: AlertAutoResolveTarget;
  /** The person may author Security content. */
  canAct: boolean;
}>();

const { t } = useI18nTyped();
const router = useRouter();
const orgId = useOrgId();

// The same read as the block below, so the states here cost no request of their own.
const attached = useQuery(() =>
  Object.assign(autoresolveSavedListQuery(orgId.value, props.alert.id), {
    enabled: !!orgId.value && !!props.alert.id,
  }),
);
const loadError = computed<I18nText>(() => {
  const error = attached.error.value;
  const message = autoresolveForbiddenMessage(error) ?? autoresolveErrorMessage(error);
  return message ? raw(message) : t("alerts.autoresolve.block.loadFailed");
});

const summary = useQuery(() =>
  Object.assign(autoresolveSummaryQuery(orgId.value), { enabled: !!orgId.value }),
);
const askedIn = computed(() => approvalAskedIn(summary.data.value));
const blocked = computed(() => alertAutoResolveBlocked(props.alert, summary.data.value));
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
  title,
  subTitle,
  attach,
  toList,
  leave,
  openPicker,
  openEdit,
  onAttach,
  retry,
} = useAlertAutoResolveAttach(() => props.alert);
const addBox = ref<InstanceType<typeof AlertAutoResolveAddBox> | null>(null);
const block = ref<InstanceType<typeof AlertAutoResolveBlock> | null>(null);

// The drawer steps between detections without remounting the tab; a failed attach stays with its own.
watch(
  () => props.alert.id,
  () => toList(),
);

const openCases = () =>
  void router.push({
    path: "/security/cases",
    query: { org_identifier: orgId.value, detection: props.alert.id },
  });
</script>
