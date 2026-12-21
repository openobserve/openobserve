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
      >
        <template #runs>
          <AutoResolveRunList
            :org="orgId"
            :on="runsOn"
            :title="t('alerts.autoresolve.runs.title')"
            :empty-text="t('alerts.autoresolve.runs.empty')"
          >
            <template v-if="canAct && !alert.unsupported" #actions>
              <OButton
                variant="outline"
                size="sm"
                icon-left="build"
                data-test="alert-autoresolve-drawer-triage"
                @click="openTriage"
              >
                {{ t("alerts.autoresolve.triage") }}
              </OButton>
            </template>
          </AutoResolveRunList>
        </template>
      </AlertAutoResolveBlock>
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
      <div
        v-else-if="mode === 'triage'"
        class="flex flex-col gap-2"
        data-test="alert-autoresolve-drawer-triage-box"
      >
        <OInlineNotice
          v-if="mcps.isError.value"
          variant="error"
          wrap
          :text="t('emptyState.loadError.description')"
        />
        <AutoResolveGoalBox
          v-else
          v-model="goal"
          v-model:connection-ids="connectionIds"
          :connections="connections"
          :max-connections="maxConnections"
          :starting="startRun.isPending.value"
          :loading="summary.isPending.value || mcps.isPending.value || lastRun.isPending.value"
          :error="startError"
          :can-add-mcps="mcps.data.value?.canCreate === true"
          cancellable
          @start="onStart"
          @edit="startError = null"
          @cancel="toList"
        />
      </div>
    </template>
  </ODrawer>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import { useRouter } from "vue-router";
import OButton from "@/lib/core/Button/OButton.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OInput from "@/lib/forms/Input/OInput.vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import AlertAutoResolveBlock from "@/components/alerts/AlertAutoResolveBlock.vue";
import AlertAutoResolvePicker from "@/components/alerts/AlertAutoResolvePicker.vue";
import { useAlertAutoResolveAttach } from "@/components/alerts/useAlertAutoResolveAttach";
import AutoResolveGoalBox from "@/components/autoresolve/AutoResolveGoalBox.vue";
import AutoResolveRunList from "@/components/autoresolve/AutoResolveRunList.vue";
import AutoResolveSavedForm from "@/components/autoresolve/AutoResolveSavedForm.vue";
import { useOrgId } from "@/composables/query/useOrgId";
import { mcpToolsetsQuery } from "@/services/ai_toolsets.queries";
import { alertDetailQuery } from "@/services/alerts.queries";
import {
  autoresolveErrorMessage,
  autoresolveErrorStatus,
  autoresolveForbiddenMessage,
  DEFAULT_MAX_CONNECTIONS,
} from "@/services/autoresolve";
import {
  autoresolveRunsQuery,
  autoresolveSummaryQuery,
  startAutoResolveRunMutation,
} from "@/services/autoresolve.queries";
import productAnalytics from "@/services/product_analytics";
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
    /** What it opens on: what is attached, or the box that starts one run on the alert now. */
    start?: "list" | "triage";
  }>(),
  { canAct: true, start: "list" },
);

const emit = defineEmits<{ "update:open": [value: boolean] }>();

const { t } = useI18nTyped();
const router = useRouter();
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

const runsOn = computed(() => ({ alert_id: props.alert.id }));

// The triage box reads the MCPs and the alert's newest run only once it opens.
const triaging = computed(() => props.open && mode.value === "triage" && !!orgId.value);
const goal = ref("");
const connectionIds = ref<string[]>([]);
const startError = ref<I18nText | null>(null);
const mcps = useQuery(() =>
  Object.assign(mcpToolsetsQuery(orgId.value), { enabled: triaging.value }),
);
const lastRun = useQuery(() =>
  Object.assign(
    autoresolveRunsQuery(orgId.value, { alert_id: props.alert.id, from_us: 0, page_size: 1 }),
    { enabled: triaging.value },
  ),
);
const connections = computed(() => mcps.data.value?.mcps ?? []);

// The newest run's MCPs are offered once per opening, and only those the org still has.
const offered = ref(false);
watch(
  [triaging, () => lastRun.data.value, () => mcps.data.value],
  ([on, last, have]) => {
    if (!on || offered.value || !last || !have) return;
    offered.value = true;
    const ids = (last.runs[0]?.connections ?? [])
      .map((connection) => connection.id)
      .filter((id) => have.mcps.some((mcp) => mcp.id === id));
    if (ids.length) connectionIds.value = ids;
  },
  { immediate: true },
);

const openTriage = () => {
  // A draft the person wrote survives a cancel; otherwise the goal names the alert.
  goal.value ||= t("alerts.autoresolve.triageGoal", { name: raw(props.alert.name) });
  startError.value = null;
  mode.value = "triage";
};

// A failed swap's Retry is kept per alert, so opening or closing leaves it in place.
watch(
  () => [props.open, props.alert.id, props.start],
  () => {
    toList();
    goal.value = "";
    connectionIds.value = [];
    offered.value = false;
    if (props.open && props.start === "triage") openTriage();
  },
  { immediate: true },
);

const startRun = useMutation(() => startAutoResolveRunMutation(orgId.value));

const onStart = (v: { goal: string; connectionIds: string[] }) => {
  startError.value = null;
  startRun.mutate(
    { goal: v.goal, connection_ids: v.connectionIds, alert_id: props.alert.id },
    {
      onSuccess: ({ run_id }) => {
        productAnalytics.track("autoresolve_run_started", { source: "alert" });
        emit("update:open", false);
        void router.push({
          name: "autoresolveRun",
          params: { id: run_id },
          query: { org_identifier: orgId.value },
        });
      },
      onError: (error: unknown) => {
        const message = autoresolveForbiddenMessage(error) ?? autoresolveErrorMessage(error);
        startError.value = message ? raw(message) : t("autoresolve.home.startFailed");
        // A refused choice may name a connection removed since the list was read.
        if (autoresolveErrorStatus(error) === 400) void mcps.refetch();
      },
    },
  );
};

const title = computed<I18nText>(() => {
  if (mode.value === "triage") {
    return t("alerts.autoresolve.drawer.triageTitle", { alert: raw(props.alert.name) });
  }
  return mode.value === "list"
    ? t("alerts.autoresolve.drawer.title", { alert: raw(props.alert.name) })
    : pickTitle.value;
});
const subTitle = computed<I18nText | undefined>(() => {
  // Its title already names the alert, and nothing is saved from it.
  if (mode.value === "triage") return undefined;
  return mode.value === "list" ? t("alerts.autoresolve.drawer.subtitle") : pickSubTitle.value;
});
</script>
