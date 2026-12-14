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
  <OEmptyState
    v-if="loadFailed"
    preset="load-error"
    :description="t('alerts.incidents.activityLoadError')"
    data-test="incident-timeline-load-error"
    @action="fetchEvents"
  />
  <ActivityTimeline
    v-else
    ref="activityRef"
    :events="events"
    :loading="loading"
    :submitting="submitting"
    v-model:comment-text="commentText"
    :is-comment-event="isCommentEvent"
    :get-user-id="getUserId"
    :get-avatar-color="getAvatarColor"
    :get-timestamp="(event: any) => event.timestamp"
    :format-relative-time="formatTime ?? formatRelativeTime"
    :get-event-icon="getEventIcon"
    :get-event-badge-color="getEventBadgeColor"
    :get-event-badge-text="getEventBadgeText"
    :get-event-layout="getEventLayout"
    :is-ai-labelled="isAiLabelled"
    :ai-sre-badge-text="t('alerts.incidents.aiSreBadge')"
    :get-tooltip="getFailureTooltip"
    :get-inline-html="getSanitizedInlineHtml"
    :get-comment-body="getCommentBody"
    :get-run-key="getRunKey"
    :get-run-badge-text="getRunBadgeText"
    :get-run-text="getRunText"
    :format-span="formatSpan"
    :show-steps-label="t('alerts.incidents.timeline.showSteps')"
    :hide-steps-label="t('alerts.incidents.timeline.hideSteps')"
    :current-user-id="getCurrentUserId()"
    :empty-title="t('alerts.incidents.noActivityYet')"
    :empty-subtitle="t('alerts.incidents.eventsAndCommentsAppearHere')"
    :comment-placeholder="t('alerts.incidents.commentPlaceholder')"
    :commented-prefix="t('alerts.incidents.commentedPrefix')"
    :send-tooltip="t('alerts.incidents.sendComment')"
    :scroll-top-tooltip="t('alerts.incidents.scrollToTop')"
    :scroll-bottom-tooltip="t('alerts.incidents.scrollToBottom')"
    data-test-scroll-top="incident-timeline-scroll-top"
    data-test-scroll-bottom="incident-timeline-scroll-bottom"
    data-test-comment-input="incident-timeline-comment-input"
    data-test-comment-send="incident-timeline-comment-send"
    @submit="submitComment"
  >
    <template #inline-text="{ event, html }">
      <span
        v-if="event.type === 'SplitFrom'"
        class="text-text-body text-sm"
        data-test="incident-timeline-split-from"
      >
        <i18n-t keypath="alerts.incidents.timeline.splitFrom" tag="span">
          <template #alert>
            <span class="text-text-heading font-semibold">{{
              raw(event.data?.alert_name || t("alerts.incidents.timeline.unnamedAlert"))
            }}</span>
          </template>
          <template #incident>
            <router-link
              :to="splitFromLink(event)"
              class="text-text-link underline"
              data-test="incident-timeline-split-from-link"
              >{{
                event.data?.from_title
                  ? raw(event.data.from_title)
                  : t("alerts.incidents.timeline.splitFromUntitled")
              }}</router-link
            >
          </template>
        </i18n-t>
        <span v-if="splitSource(event)" class="text-text-secondary ms-1 text-xs">{{
          splitSource(event)
        }}</span>
      </span>
      <i18n-t
        v-else-if="SEVERITY_TYPES.includes(event.type)"
        :keypath="severityKey(event)"
        tag="span"
        class="text-text-body text-sm"
        data-test="incident-timeline-severity-change"
      >
        <template #from><OTag type="severity" :value="event.data?.from" size="sm" /></template>
        <template #to><OTag type="severity" :value="event.data?.to" size="sm" /></template>
        <template #reason>{{ raw(event.data?.reason ?? "") }}</template>
      </i18n-t>
      <span v-else class="text-text-body text-sm" v-html="html"></span>
    </template>
  </ActivityTimeline>
</template>

<script lang="ts" setup>
import { computed, ref, onMounted, watch, nextTick } from "vue";
import { useStore } from "vuex";
import { useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped, type I18nKey, type I18nText } from "@/types/i18n";
import incidentsService from "@/services/incidents";
import { incidentEventsQuery } from "@/services/incidents.queries";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import DOMPurify from "dompurify";
import ActivityTimeline from "@/components/shared/ActivityTimeline.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { getActivityAvatarColor } from "@/utils/activityTimeline";
import { formatToDateOnly } from "@/utils/date";
import {
  RESPONSE_EVENT_TYPES,
  responseEvent,
  withoutUnranApprovals,
} from "@/utils/autoresolve/responseText";

interface Props {
  orgId: string;
  incidentId: string;
  visible: boolean;
  refreshTrigger?: number;
  // Per-page option: how a page names an actor, such as the server's own account.
  actorLabel?: (userId: string) => string;
  // Per-page options: absolute times so same-day events keep their order, and names in body ink.
  formatTime?: (timestampUs: number) => string;
  // How a page writes a run's first-to-last time; without it both times go through the clock.
  formatSpan?: (fromUs: number, toUs: number) => string;
  plainNames?: boolean;
}

const props = defineProps<Props>();

const store = useStore();
const { t } = useI18nTyped();

// The page's observer of this key polls; this one reads the shared cache and refetches on demand.
const eventsQuery = useQuery(() =>
  Object.assign(incidentEventsQuery(props.orgId, props.incidentId), {
    enabled: props.visible && !!props.incidentId,
  }),
);
const events = computed<any[]>(() =>
  withoutUnranApprovals(eventsQuery.data.value ?? []),
);
const loading = computed(() => eventsQuery.isLoading.value);
// A failed read must not read as an incident with no activity.
const loadFailed = computed(
  () => eventsQuery.isError.value && eventsQuery.data.value === undefined,
);
const commentText = ref("");
const submitting = ref(false);
const activityRef = ref<InstanceType<typeof ActivityTimeline> | null>(null);

const scrollToBottom = async () => {
  await nextTick();
  activityRef.value?.scrollToBottom();
};

const fetchEvents = async () => {
  if (!props.incidentId) return;
  // Before the first answer a refetch joins the running read, which began before this change.
  if (eventsQuery.data.value === undefined && eventsQuery.isFetching.value) {
    await eventsQuery.refetch();
  }
  await eventsQuery.refetch();
};

// Fetches only when the shared cache is stale, so opening the tab does not double the page's read.
const loadEvents = async () => {
  try {
    await eventsQuery.suspense();
  } catch (e: any) {
    console.error("[IncidentTimeline] Failed to fetch events:", e);
  }
};

const submitComment = async () => {
  const text = commentText.value.trim();
  if (!text || submitting.value) return;

  submitting.value = true;
  try {
    await incidentsService.postComment(props.orgId, props.incidentId, text);
    commentText.value = "";
    await fetchEvents();
    toast({
      variant: "success",
      message: t("toastMessages.alerts.commentPostedSuccessfully"),
    });
  } catch (e: any) {
    toast({
      variant: "error",
      message: t("toastMessages.alerts.failedToPostComment"),
    });
  } finally {
    submitting.value = false;
  }
};

// Determine if event should be displayed as a comment card
const isCommentEvent = (event: any): boolean => {
  return event.type === "Comment";
};

// Get user ID from event. `SYSTEM_USER_ID` is a stable sentinel, never display
// text — the guards below and getAvatarColor() compare against it.
const SYSTEM_USER_ID = "System";

const getUserId = (event: any): string => {
  const id = event.data?.user_id;
  return id ? (props.actorLabel?.(id) ?? id) : SYSTEM_USER_ID;
};

// Event `user_id` is the full email, so the own-comment match compares the full email too.
const getCurrentUserId = (): string => {
  return store.state.userInfo?.email || "User";
};

const getAvatarColor = getActivityAvatarColor;

// The wording each source of a move-out verdict carries wherever the source is named.
const SPLIT_SOURCE_KEY: Record<string, I18nKey> = {
  ai: "alerts.incidents.timeline.inferredByAi",
  alert_history: "alerts.incidents.timeline.inferredFromAlertHistory",
  service_graph: "alerts.incidents.timeline.inferredFromServiceGraph",
  workload: "alerts.incidents.timeline.inferredFromWorkload",
};

const splitSource = (event: any): I18nText | null => {
  const key = SPLIT_SOURCE_KEY[event.data?.inferred_by];
  return key ? t(key) : null;
};

const splitFromLink = (event: any) => ({
  name: "incidentDetail",
  params: { id: event.data?.from_incident_id ?? "" },
  query: { org_identifier: store.state.selectedOrganization?.identifier },
});

// Get event icon
const getEventIcon = (event: any): string => {
  if (RESPONSE_EVENT_TYPES.has(event.type)) return responseEvent(event).icon;
  switch (event.type) {
    case "Created":
      return "add-circle";
    case "SplitFrom":
      return "alt-route";
    case "Alert":
      return "notifications";
    case "SeverityUpgrade":
    case "SeverityOverride":
      return "warning";
    case "Acknowledged":
      return "check-circle";
    case "Resolved":
      return "check";
    case "Reopened":
      return "replay";
    case "AckEndedByPageResolve":
      return "check";
    case "DimensionsUpgraded":
      return "arrow-upward";
    case "TitleChanged":
      return "edit";
    case "AssignmentChanged":
      return "person";
    case "ai_analysis_begin":
      return "psychology";
    case "ai_analysis_complete":
      return "check";
    case "ai_analysis_failed":
      return "error-outline";
    case "ai_analysis_cancelled":
      return "cancel";
    case "ai_analysis_steered":
      return "chat";
    case "ai_analysis_needs_input":
      return "help-outline";
    default:
      return "circle";
  }
};

// Event badge color — resolves to a design token (var()) per event type.
// Semantic reuse: error/warning/success/info map to status primitives; AI +
// dimension events use the shared AI accent; the rest use categorical hues.
const RESPONSE_COLOR = {
  warning: "var(--color-amber-500)",
  error: "var(--color-error-500)",
  success: "var(--color-blue-500)",
  neutral: "var(--color-grey-500)",
} as const;

const getEventBadgeColor = (event: any): string => {
  if (RESPONSE_EVENT_TYPES.has(event.type)) return RESPONSE_COLOR[responseEvent(event).tone];
  switch (event.type) {
    case "Created":
    case "SplitFrom":
      return "var(--color-indigo-500)";
    case "Alert":
      return "var(--color-amber-500)";
    case "SeverityUpgrade":
    case "SeverityOverride":
      return "var(--color-error-500)";
    case "Acknowledged":
      return "var(--color-blue-500)";
    case "Resolved":
      return "var(--color-success-600)";
    case "Reopened":
      return "var(--color-orange-500)";
    case "AckEndedByPageResolve":
      return "var(--color-blue-500)";
    case "DimensionsUpgraded":
      return "var(--color-ai-accent)";
    case "TitleChanged":
      return "var(--color-indigo-500)";
    case "AssignmentChanged":
      return "var(--color-cyan-500)";
    case "ai_analysis_begin":
    case "ai_analysis_complete":
    case "ai_analysis_steered":
      return "var(--color-ai-accent)";
    case "ai_analysis_failed":
      return "var(--color-error-500)";
    case "ai_analysis_needs_input":
      return "var(--color-orange-500)";
    case "ai_analysis_cancelled":
      return "var(--color-grey-500)";
    default:
      return "var(--color-grey-500)";
  }
};

// Get event badge text
const getEventBadgeText = (event: any): string => {
  if (RESPONSE_EVENT_TYPES.has(event.type)) return t("autoresolve.title");
  switch (event.type) {
    case "Created":
      return t("alerts.incidents.timeline.badgeCreated");
    case "SplitFrom":
      return t("alerts.incidents.timeline.badgeOpenedOnItsOwn");
    case "Alert":
      return t("alerts.incidents.timeline.badgeAlert");
    case "SeverityUpgrade":
      return severityLowered(event.data)
        ? t("alerts.incidents.timeline.badgeSeverityLowered")
        : t("alerts.incidents.timeline.badgeSeverityUpgraded");
    case "SeverityOverride":
      return t("alerts.incidents.timeline.badgeSeverityChanged");
    case "Acknowledged":
      return t("alerts.incidents.timeline.badgeAcknowledged");
    case "Resolved":
      return t("alerts.incidents.timeline.badgeResolved");
    case "Reopened":
      return t("alerts.incidents.timeline.badgeReopened");
    case "AckEndedByPageResolve":
      return t("alerts.incidents.timeline.badgeAckEnded");
    case "DimensionsUpgraded":
      return t("alerts.incidents.timeline.badgeDimensionsUpgraded");
    case "TitleChanged":
      return t("alerts.incidents.timeline.badgeTitleChanged");
    case "AssignmentChanged":
      return t("alerts.incidents.timeline.badgeAssignment");
    case "ai_analysis_begin":
      return t("alerts.incidents.timeline.badgeAiAnalysis");
    case "ai_analysis_complete":
      return t("alerts.incidents.timeline.badgeAiComplete");
    case "ai_analysis_failed":
      return t("alerts.incidents.timeline.badgeAiFailed");
    case "ai_analysis_cancelled":
      return t("alerts.incidents.timeline.badgeAiCancelled");
    case "ai_analysis_steered":
      return t("alerts.incidents.timeline.badgeAiSteered");
    case "ai_analysis_needs_input":
      return t("alerts.incidents.timeline.badgeAiNeedsInput");
    default:
      // An event type the UI does not know yet — echo the server token verbatim.
      return raw(event.type);
  }
};

const AI_TYPES = [
  "ai_analysis_begin",
  "ai_analysis_complete",
  "ai_analysis_failed",
  "ai_analysis_cancelled",
  "ai_analysis_steered",
  "ai_analysis_needs_input",
];
const SEVERITY_TYPES = ["SeverityUpgrade", "SeverityOverride"];
const RUN_END_TYPES = ["ai_analysis_complete", "ai_analysis_failed", "ai_analysis_cancelled"];

// Each analysis run, from its begin to its end, folds into one row; a step with no open run starts one.
// A begin while a run is open marks that run replaced: the server ends it without an end event.
const runs = computed(() => {
  const keys = new Map<any, string>();
  const replaced = new Set<string>();
  let open: string | null = null;
  for (const event of events.value) {
    if (!AI_TYPES.includes(event.type)) continue;
    if (event.type === "ai_analysis_begin" && open !== null) replaced.add(open);
    if (event.type === "ai_analysis_begin" || open === null) open = `run-${event.timestamp}`;
    keys.set(event, open);
    if (RUN_END_TYPES.includes(event.type)) open = null;
  }
  return { keys, replaced };
});

const getRunKey = (event: any): string | null => runs.value.keys.get(event) ?? null;

const getRunBadgeText = (steps: any[]): I18nText =>
  t(
    "alerts.incidents.timeline.runSteps",
    { badge: t("alerts.incidents.aiSreBadge"), count: steps.length },
    steps.length,
  );

// The run reads by how it ended; one still going reads as in progress.
const RUN_TEXT: Record<string, I18nKey> = {
  ai_analysis_failed: "alerts.incidents.timeline.analysisFailed",
  ai_analysis_cancelled: "alerts.incidents.timeline.analysisCancelled",
  ai_analysis_needs_input: "alerts.incidents.timeline.analysisNeedsInputNoNeed",
};

const getRunText = (steps: any[], ordinal: number): I18nText => {
  const last = steps[steps.length - 1]?.type;
  if (runs.value.replaced.has(getRunKey(steps[0]) ?? ""))
    return t("alerts.incidents.timeline.runReplaced");
  if (last === "ai_analysis_complete")
    return t(
      ordinal === 0
        ? "alerts.incidents.timeline.runAnalyzed"
        : "alerts.incidents.timeline.runAnalyzedAgain",
    );
  return t(RUN_TEXT[last] ?? "alerts.incidents.timeline.runAnalyzing");
};

// P1 is the most urgent; a SeverityUpgrade to a less urgent level is a put-back.
const severityLowered = (data: any): boolean => {
  const rank = (s: unknown) => Number(String(s ?? "").replace(/^P/, ""));
  return rank(data?.to) > rank(data?.from);
};

// True only for the fixed investigation badge treatment: a system-authored AI
// event. A user-cancelled AI event goes through the normal badge instead.
const isAiLabelled = (event: any): boolean => {
  return getUserId(event) === "System" && AI_TYPES.includes(event.type);
};

// Where the badge sits relative to the inline text, mirroring the previous
// inline template branches: severity changes render their own chips inline
// and carry no separate badge; AI/Alert system events lead with the badge;
// every other system event trails it; user-authored events always lead.
const getEventLayout = (event: any): "no-badge" | "before" | "after" => {
  if (SEVERITY_TYPES.includes(event.type)) return "no-badge";
  const isSystemEvent = getUserId(event) === "System";
  if (!isSystemEvent) return "before";
  if (isAiLabelled(event) || event.type === "Alert" || event.type === "SplitFrom") return "before";
  return "after";
};

const severityKey = (event: any): I18nKey => {
  const data = event.data;
  const isSystemEvent = getUserId(event) === SYSTEM_USER_ID;
  if (event.type === "SeverityOverride") {
    return isSystemEvent
      ? "alerts.incidents.timeline.severityChanged"
      : "alerts.incidents.timeline.userChangedSeverity";
  }
  if (isSystemEvent && severityLowered(data)) {
    return data?.reason
      ? "alerts.incidents.timeline.severityLoweredWithReason"
      : "alerts.incidents.timeline.severityLowered";
  }
  if (isSystemEvent) {
    return data?.reason
      ? "alerts.incidents.timeline.severityUpgradedWithReason"
      : "alerts.incidents.timeline.severityUpgraded";
  }
  return data?.reason
    ? "alerts.incidents.timeline.userChangedSeverityWithReason"
    : "alerts.incidents.timeline.userChangedSeverity";
};

// Get inline event text for status/label changes
const getInlineEventText = (event: any): string => {
  const data = event.data;
  const eventColor = getEventBadgeColor(event);
  // Escape user-controlled strings before embedding in HTML (XSS prevention)
  const esc = (s: string) =>
    String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  const bold = (text: string) =>
    `<span style="font-weight: 600; color: ${props.plainNames ? "var(--color-text-heading)" : eventColor};">${esc(text)}</span>`;
  const isSystemEvent = getUserId(event) === SYSTEM_USER_ID;
  if (RESPONSE_EVENT_TYPES.has(event.type)) {
    const r = responseEvent(event);
    const params = Object.fromEntries(Object.entries(r.params).map(([k, v]) => [k, esc(v)]));
    return r.reason ? t("autoresolve.response.event.declinedWithReason", params) : t(r.key, params);
  }

  // The badge sits next to this text (before it for system events, after the
  // username for user events), so several branches are deliberately sentence
  // fragments — "Incident was" + [Resolved], "alice" + [Resolved] + "the incident".
  switch (event.type) {
    case "Created":
    case "Acknowledged":
    case "Resolved":
    case "Reopened":
      return isSystemEvent
        ? t("alerts.incidents.timeline.incidentWas")
        : t("alerts.incidents.timeline.theIncident");

    case "AckEndedByPageResolve":
      return t("alerts.incidents.timeline.ackEndedByPageResolve");

    case "Alert": {
      const alertName = bold(data.alert_name || t("alerts.incidents.timeline.unnamedAlert"));
      const count = Number(data.count ?? 0);
      return t("alerts.incidents.timeline.alertTriggered", { alert: alertName, count }, count);
    }

    case "SeverityUpgrade":
    case "SeverityOverride":
      return t(severityKey(event), {
        from: esc(data.from),
        to: esc(data.to),
        reason: esc(data.reason ?? ""),
      });

    case "TitleChanged":
      return t("alerts.incidents.timeline.renamedFromTo", {
        from: bold(data.from),
        to: bold(data.to),
      });

    case "AssignmentChanged":
      return data.to
        ? t("alerts.incidents.timeline.assignedTo", { user: bold(data.to) })
        : t("alerts.incidents.timeline.assignmentRemoved");

    case "DimensionsUpgraded":
      return t("alerts.incidents.timeline.correlationKeyUpgraded");

    case "ai_analysis_begin":
      return t("alerts.incidents.timeline.aiStarted");

    case "ai_analysis_complete":
      return t("alerts.incidents.timeline.aiFinished");

    case "ai_analysis_failed":
      return bold(data.reason || t("alerts.incidents.timeline.analysisFailed"));

    // A user-cancelled event carries user_id, so it renders through the user-event
    // branch which already prefixes the username — don't repeat it here.
    case "ai_analysis_cancelled":
      return data.user_id
        ? t("alerts.incidents.timeline.userCancelledAnalysis")
        : t("alerts.incidents.timeline.analysisCancelled");

    // A steered event carries user_id, so the user-event branch prefixes the
    // username; an answer to a question reads "answered".
    case "ai_analysis_steered":
      return data.kind === "answer"
        ? t("alerts.incidents.timeline.userAnsweredAnalysis")
        : t("alerts.incidents.timeline.userSteeredAnalysis");

    // The need is agent text: bold() escapes it.
    case "ai_analysis_needs_input":
      return data.need
        ? t("alerts.incidents.timeline.analysisNeedsInput", { need: bold(data.need) })
        : t("alerts.incidents.timeline.analysisNeedsInputNoNeed");

    default:
      return "";
  }
};

const getSanitizedInlineHtml = (event: any): string =>
  DOMPurify.sanitize(getInlineEventText(event));

const getCommentBody = (event: any): string => event.data?.comment || "";

const getFailureTooltip = (event: any): I18nText | undefined => {
  if (event.type === "SplitFrom") return event.data?.reason ? raw(event.data.reason) : undefined;
  return event.data?.error_details ? raw(event.data.error_details) : undefined;
};

// Format relative time
const formatRelativeTime = (timestamp: number): string => {
  const now = Date.now();
  const diff = now - timestamp / 1000; // Convert microseconds to milliseconds

  if (diff < 60000) return t("alerts.incidents.timeline.justNow");

  const minutes = Math.floor(diff / 60000);
  if (diff < 3600000) return t("alerts.incidents.timeline.minuteAgo", { count: minutes });

  const hours = Math.floor(diff / 3600000);
  if (diff < 86400000) return t("alerts.incidents.timeline.hourAgo", { count: hours });

  const days = Math.floor(diff / 86400000);
  if (diff < 604800000) return t("alerts.incidents.timeline.dayAgo", { count: days });

  return formatToDateOnly(timestamp);
};

watch(
  () => props.visible,
  async (visible) => {
    if (visible && props.incidentId) {
      await loadEvents();
      await scrollToBottom();
    }
  },
);

// Watch for refresh trigger from parent component
watch(
  () => props.refreshTrigger,
  async (newVal, oldVal) => {
    if (newVal !== oldVal && props.visible && props.incidentId) {
      await fetchEvents();
      await scrollToBottom();
    }
  },
);

onMounted(async () => {
  if (props.visible && props.incidentId) {
    await loadEvents();
    await scrollToBottom();
  }
});

// Expose fetchEvents method so parent component can call it
defineExpose({
  fetchEvents,
});
</script>
