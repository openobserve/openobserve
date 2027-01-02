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
  <OButton
    v-if="showThread"
    ref="threadToggle"
    variant="outline"
    size="icon-sm"
    icon-left="target"
    :active="threadOpen"
    :aria-pressed="threadOpen"
    :aria-label="threadLabel"
    data-test="incident-thread-toggle"
    @click="$emit('toggle-thread')"
    ><OTooltip :content="threadLabel"
  /></OButton>
  <IncidentOwnerPicker
    v-if="!resolved"
    :org-id="orgId"
    :owner="incident.assigned_to ?? ''"
    :updating="updating"
    @owner="$emit('owner', $event)"
  />
  <OButton
    v-if="canTriage && !resolved && !isMobile"
    variant="ai-subtle"
    size="sm"
    icon-left="build"
    :aria-label="triageLabel"
    data-test="incident-autoresolve-triage"
    @click="$emit('triage')"
    >{{ xl2Up ? triageLabel : t("alerts.autoresolve.label")
    }}<OTooltip
      :content="triageRunLive ? triageLabel : t('alerts.incidents.v8.header.triageTooltip')"
  /></OButton>
  <OButton
    v-if="incident.status === 'open'"
    variant="primary"
    size="sm"
    :loading="updating"
    data-test="incident-detail-acknowledge"
    @click="$emit('acknowledge')"
    >{{ t("alerts.incidents.acknowledge")
    }}<OTooltip :delay="500" :content="t('alerts.incidents.v8.header.acknowledgeTooltip')"
  /></OButton>
  <OButton
    v-if="!resolved"
    :variant="incident.status === 'acknowledged' ? 'primary' : 'outline'"
    size="sm"
    icon-left="task-alt"
    :loading="updating && !resolveOpen"
    data-test="incident-detail-resolve"
    @click="openResolve"
    >{{ t("alerts.incidents.resolve")
    }}<OTooltip :delay="500" :content="t('alerts.incidents.markAsResolvedTooltip')"
  /></OButton>
  <OButton
    v-else
    variant="outline"
    size="sm"
    icon-left="refresh"
    :loading="updating"
    data-test="incident-detail-reopen"
    @click="$emit('reopen')"
    >{{ t("alerts.incidents.reopen")
    }}<OTooltip :delay="500" :content="t('alerts.incidents.reopenIncidentTooltip')"
  /></OButton>
  <IncidentMoreMenu
    :org-id="orgId"
    :incident="incident"
    :updating="updating"
    :triage-label="canTriage && !resolved && isMobile ? triageLabel : null"
    :from-case="fromCase"
    @triage="$emit('triage')"
    @reanalyze="$emit('reanalyze')"
    @unacknowledge="$emit('unacknowledge')"
    @changed="$emit('changed')"
  />

  <IncidentResolveDialog
    v-model:open="resolveOpen"
    :suggested-cause="suggestedResolveCause(incident.rca)"
    :submitting="updating"
    :is-security-case="isSecurityCase(incident)"
    @resolve="submitResolve"
    @open-case="openCase"
  />
</template>

<script setup lang="ts">
import { computed, ref, watch, type ComponentPublicInstance } from "vue";
import { useRouter } from "vue-router";
import { useStore } from "vuex";
import useBreakpoint from "@/composables/useBreakpoint";
import OButton from "@/lib/core/Button/OButton.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { IncidentResolution, IncidentWithAlerts } from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import { SYSTEM_ACTOR } from "@/utils/downtimes/quickMute";
import { usePersonName } from "./composables/usePersonName";
import { isSecurityCase, suggestedResolveCause } from "./header/incidentHeader";
import IncidentMoreMenu from "./header/IncidentMoreMenu.vue";
import IncidentOwnerPicker from "./header/IncidentOwnerPicker.vue";
import IncidentResolveDialog from "./header/IncidentResolveDialog.vue";

const props = defineProps<{
  orgId: string;
  incident: IncidentWithAlerts;
  updating: boolean;
  /** The investigation thread shows beside the tabs. */
  threadOpen: boolean;
  /** AutoResolve answered for this incident. */
  canTriage: boolean;
  /** An AutoResolve run is live, so triage opens it. */
  triageRunLive: boolean;
  /** The analysis and its thread belong to the case this incident was escalated from. */
  fromCase?: boolean;
}>();

/** The page handles every one of these, so a new control only has to emit. */
const emit = defineEmits<{
  "toggle-thread": [];
  triage: [];
  acknowledge: [];
  /** The dialog asked for the cause, so the page saves it at once. */
  resolve: [resolution: IncidentResolution];
  reopen: [];
  unacknowledge: [];
  /** An empty email removes the owner. */
  owner: [email: string];
  /** Open the dialog that starts a new analysis. */
  reanalyze: [];
  /** Something was written outside the page's own actions, so the events must be read again. */
  changed: [];
}>();

const { t } = useI18nTyped();
const store = useStore();
const router = useRouter();
const { isMobile, xl2Up } = useBreakpoint();
const personName = usePersonName();

const resolved = computed(() => props.incident.status === "resolved");
const showThread = computed(
  () =>
    store.state.zoConfig?.incidents_rca_enabled === true || !!props.incident.rca || props.fromCase,
);
const threadLabel = computed(() =>
  props.threadOpen
    ? t("alerts.incidents.v8.header.closeThread")
    : t("alerts.incidents.v8.header.openThread"),
);
const threadToggle = ref<ComponentPublicInstance | null>(null);
/** For the page, when the thread closes from its own button. */
const focusThreadToggle = () => (threadToggle.value?.$el as HTMLElement | undefined)?.focus();
defineExpose({ focusThreadToggle });

const triageLabel = computed(() =>
  props.triageRunLive ? t("autoresolve.incident.viewRun") : t("autoresolve.incident.triage"),
);

const resolveOpen = ref(false);
/** Set when this dialog sent the resolve, to tell it from someone else's. */
let sent = false;
const openResolve = () => {
  sent = false;
  resolveOpen.value = true;
};
const submitResolve = (resolution: IncidentResolution) => {
  sent = true;
  emit("resolve", resolution);
};

// A refused resolve keeps the dialog and its text, so only the new status closes it.
watch(resolved, (isResolved) => {
  if (!isResolved || !resolveOpen.value) return;
  resolveOpen.value = false;
  if (sent) return;
  const by = props.incident.resolved_by;
  toast({
    variant: "info",
    message:
      by && by !== SYSTEM_ACTOR
        ? t("alerts.incidents.v8.header.alreadyResolvedBy", { who: personName(by) })
        : t("alerts.incidents.v8.header.alreadyResolved"),
  });
});
watch(
  () => props.incident.id,
  () => (resolveOpen.value = false),
  { flush: "sync" },
);

const openCase = () => {
  resolveOpen.value = false;
  void router.push({
    name: "securityCases",
    query: { org_identifier: props.orgId, case: props.incident.id },
  });
};
</script>
