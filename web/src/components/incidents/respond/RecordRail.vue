<template>
  <div data-test="incident-record-rail" class="flex flex-col gap-2">
    <RespondCardState
      :loading="loading"
      :error="error"
      skeleton-class="h-90"
      @retry="emit('retry')"
    >
      <div
        class="flex-1"
        :class="phone ? '' : ['max-h-96 overflow-y-auto', visible.length ? 'min-h-56' : '']"
      >
        <OButton
          v-if="earlier && !phone"
          variant="ghost-primary"
          size="xs"
          @click="showEarlier = true"
        >
          {{ t("alerts.incidents.v2.respond.timeline.earlier", { count: earlier }, earlier) }}
        </OButton>
        <OButton v-if="pending.length" variant="secondary" size="xs" @click="reveal">
          {{
            t("alerts.incidents.v2.respond.timeline.new", { count: pending.length }, pending.length)
          }}
        </OButton>
        <ol v-if="visible.length" class="flex flex-col gap-1 text-xs">
          <li
            v-for="row in visible"
            :key="row.key"
            class="rounded-default grid grid-cols-[2.5rem_auto_minmax(0,1fr)] items-baseline gap-2 px-1 py-1"
            :class="fresh.has(row.key) ? 'bg-surface-subtle border-accent border-s' : ''"
          >
            <time
              :datetime="new Date(row.timestamp / 1000).toISOString()"
              :title="respondTime(row.timestamp, 'UTC', 'yyyy-MM-dd HH:mm ZZZZ')"
              class="text-text-secondary tabular-nums"
            >
              {{ timelineTime(row.timestamp) }}
            </time>
            <span
              aria-hidden="true"
              class="size-1.5 self-center rounded-full"
              :class="dots[row.category]"
            />
            <span class="wrap-anywhere whitespace-pre-wrap">{{ row.text }}</span>
          </li>
        </ol>
        <p v-else class="text-text-secondary text-xs">
          {{ t("alerts.incidents.v2.respond.timeline.empty") }}
        </p>
        <OButton
          v-if="phone && earlier"
          variant="ghost-primary"
          class="min-h-11 w-full"
          @click="showEarlier = true"
        >
          {{ t("alerts.incidents.v2.showAll") }}
        </OButton>
      </div>
      <form class="grid gap-1" @submit.prevent="post">
        <OTextarea
          v-model="note"
          :input-attrs="{ 'aria-label': t('alerts.incidents.v2.respond.timeline.note') }"
          :placeholder="t('alerts.incidents.v2.respond.timeline.placeholder')"
          autogrow
          :max-rows="5"
          size="sm"
        >
          <template #footer>
            <p v-if="postFailed" class="text-badge-error-soft-text px-3 text-xs" role="status">
              {{ t("alerts.incidents.v2.respond.timeline.postFailed") }}
            </p>
            <div class="flex justify-end px-2 pb-1.5">
              <OButton
                type="submit"
                variant="secondary"
                size="xs"
                :class="{ 'min-h-11! w-full': phone }"
                :loading="posting"
                :disabled="!note.trim()"
              >
                {{ t("alerts.incidents.v2.respond.timeline.post") }}
              </OButton>
            </div>
          </template>
        </OTextarea>
      </form>
    </RespondCardState>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useStore } from "vuex";
import OButton from "@/lib/core/Button/OButton.vue";
import OTextarea from "@/lib/forms/Input/OTextarea.vue";
import incidents, {
  type IncidentChat,
  type IncidentEvent,
  type RcaRunSummary,
  type RcaSummary,
} from "@/services/incidents";
import type { EscalationProgressEntry } from "@/ts/interfaces/oncall";
import { resolveBadgeLabel } from "@/lib/core/Badge/badgeGroups";
import { useI18nTyped } from "@/types/i18n";
import {
  eventText,
  incidentChatEventText,
  incidentEventIs,
  respondTime,
} from "@/utils/incidents/respondAdapter";
import { HUMAN_STATE_EVENTS } from "@/utils/incidents/respondRules";
import RespondCardState from "./RespondCardState.vue";

type TimelineFilter = "all" | "human" | "ai" | "alerts";

const props = defineProps<{
  events?: readonly IncidentEvent[];
  chat?: readonly IncidentChat[];
  escalations?: readonly EscalationProgressEntry[];
  openedAt: number;
  startedAt?: number;
  nameOf: (email: string) => string;
  run?: RcaSummary | null;
  runSummary?: RcaRunSummary | null;
  filter: TimelineFilter;
  org: string;
  incident: string;
  timezone: string;
  phone?: boolean;
  loading?: boolean;
  error?: boolean;
}>();
const emit = defineEmits<{ retry: []; posted: [] }>();
const { t } = useI18nTyped();
const store = useStore();
const viewer = computed<{ email?: string; id?: string | number } | undefined>(
  () => store?.state?.userInfo,
);
const startDay = computed(() =>
  props.startedAt === undefined
    ? undefined
    : respondTime(props.startedAt, props.timezone, "yyyy-MM-dd"),
);

function timelineTime(timestamp: number) {
  const otherDay =
    startDay.value !== undefined &&
    respondTime(timestamp, props.timezone, "yyyy-MM-dd") !== startDay.value;
  return respondTime(timestamp, props.timezone, otherDay ? "d LLL" : "HH:mm");
}

const dots = {
  human: "bg-text-secondary",
  ai: "bg-badge-purple-soft-text",
  alerts: "bg-badge-warning-soft-text",
};
const eventLabels = {
  Created: "Created",
  TeamPaged: "TeamPaged",
  OwnerTeamChanged: "OwnerTeamChanged",
  TitleChanged: "TitleChanged",
  DimensionsUpgraded: "DimensionsUpgraded",
  EventAttached: "EventAttached",
  DetectionJoined: "DetectionJoined",
  RecoveryConditionChanged: "RecoveryConditionChanged",
  CauseReviewed: "CauseReviewed",
  ResolutionRecorded: "ResolutionRecorded",
  ai_analysis_steered: "AnalysisSteered",
  FixRetracted: "FixRetracted",
  FixSuperseded: "FixSuperseded",
  HomeRegionMoved: "HomeRegionMoved",
  AssignmentChanged: "AssignmentChanged",
  Resolved: "Resolved",
  Reopened: "Reopened",
  FeedbackGiven: "FeedbackGiven",
  ContextAttached: "ContextAttached",
  SeverityOverride: "SeverityChanged",
  SeverityUpgrade: "SeverityChanged",
} as const;

function description(event: IncidentEvent, author?: string) {
  const unknownActor = t("alerts.incidents.v2.respond.timeline.unknownActor");
  const actor = author ?? unknownActor;
  const data = event.data;
  switch (event.type) {
    case "ChatRoomCreated":
    case "ChatRoomArchived":
      return incidentChatEventText(event, props.chat, t);
    case "Archived":
    case "Restored":
      return t(
        event.type === "Archived"
          ? "alerts.incidents.archive.timelineArchived"
          : "alerts.incidents.archive.timelineRestored",
        { name: author ? props.nameOf(author) : unknownActor },
      );
    case "Merged":
    case "Unmerged": {
      if (!incidentEventIs(event, "Merged") && !incidentEventIs(event, "Unmerged")) return;
      return t(
        event.type === "Merged"
          ? "alerts.incidents.moves.mergedEvent"
          : "alerts.incidents.moves.unmergedEvent",
        {
          actor: author ? props.nameOf(author) : unknownActor,
          source: event.data.source,
          target: event.data.target,
        },
      );
    }
    case "SplitFrom": {
      if (
        !incidentEventIs(event, "SplitFrom") ||
        event.data.inferred_by !== "person" ||
        !event.data.from_incident_id
      ) {
        return t("alerts.incidents.v2.respond.timeline.event.SplitFrom");
      }
      return t("alerts.incidents.moves.splitEvent", {
        actor: author ? props.nameOf(author) : unknownActor,
        alert: event.data.alert_name,
        source: event.data.from_title || event.data.from_incident_id,
      });
    }
    case "Comment":
      return t("alerts.incidents.v2.respond.timeline.comment", {
        actor,
        comment: eventText(event, "comment") ?? "",
      });
    case "Alert":
      return t("alerts.incidents.v2.respond.timeline.alert", {
        name: eventText(event, "alert_name") ?? "",
      });
    case "Declared":
      return t("alerts.incidents.v2.respond.timeline.declared", { actor });
    case "Acknowledged": {
      const source = incidentEventIs(event, "Acknowledged") ? event.data.source : undefined;
      return source && source !== "ui"
        ? t("alerts.incidents.v2.respond.timeline.ackSource", {
            actor,
            source: t(`alerts.incidents.v2.respond.timeline.ackSources.${source}`),
          })
        : t("alerts.incidents.v2.respond.timeline.ack", { actor });
    }
    case "FixApplied":
      if (incidentEventIs(event, "FixApplied") && event.data.provenance?.source === "autoresolve") {
        return t("alerts.incidents.v2.autoresolve.timeline.fix", {
          actor: props.nameOf(event.data.actor),
          summary: event.data.summary,
        });
      }
      return t("alerts.incidents.v2.respond.timeline.fixApplied", {
        actor,
        summary: eventText(event, "summary") ?? "",
      });
    case "AutoResolveStarted":
      return t("alerts.incidents.v2.autoresolve.timeline.started");
    case "AutoResolveApproved": {
      if (!incidentEventIs(event, "AutoResolveApproved")) return;
      const { by, option_id } = event.data;
      const index = ["A", "B", "C", "D"].indexOf(option_id);
      return t("alerts.incidents.v2.autoresolve.timeline.approved", {
        actor: props.nameOf(by),
        option: index < 0 ? option_id : index + 1,
      });
    }
    case "AutoResolveApplying":
      return t("alerts.incidents.v2.autoresolve.timeline.applying", {
        title: eventText(event, "title") ?? t("alerts.incidents.v2.autoresolve.timeline.change"),
      });
    case "AutoResolveEnded":
      if (!incidentEventIs(event, "AutoResolveEnded")) return;
      return event.data.reason
        ? t("alerts.incidents.v2.autoresolve.timeline.endedWithReason", {
            reason: event.data.reason,
          })
        : t("alerts.incidents.v2.autoresolve.timeline.ended", {
            state: resolveBadgeLabel("autoresolveRunState", event.data.state),
          });
    case "AutoResolveVerdict":
      if (!incidentEventIs(event, "AutoResolveVerdict")) return;
      return t("alerts.incidents.v2.autoresolve.timeline.verdict", {
        verdict: t(`alerts.incidents.v2.autoresolve.verdict.${event.data.verdict}`),
      });
    case "RecoveryWorse":
      return t("alerts.incidents.v2.autoresolve.timeline.worse");
    case "AutoResolveLaterStepFailed":
      return t("alerts.incidents.v2.autoresolve.timeline.laterStepFailed");
    case "AutoResolveLateResult":
      if (!incidentEventIs(event, "AutoResolveLateResult")) return;
      return t("alerts.incidents.v2.autoresolve.timeline.lateResult", {
        outcome: t(`alerts.incidents.v2.autoresolve.verdict.${event.data.outcome}`),
      });
    case "RecoveryHeld":
      if (incidentEventIs(event, "RecoveryHeld") && event.data.prompt_reason)
        return t("alerts.incidents.v2.autoresolve.timeline.heldPrompt");
      return t("alerts.incidents.v2.respond.timeline.event.RecoveryHeld");
    case "FixClaimed":
      return t("alerts.incidents.record.claimTimeline", {
        actor,
        summary: eventText(event, "summary") ?? "",
      });
    case "RollbackObserved":
      return t("alerts.incidents.v2.respond.timeline.rollback");
    case "RecoveryVerified":
      return t("alerts.incidents.v2.respond.timeline.recovered");
    case "RecoveryFailed":
      return t("alerts.incidents.v2.respond.timeline.recoveryFailed");
    case "RecoveryRelapsed":
      return t(
        incidentEventIs(event, "RecoveryRelapsed") && event.data.phase === "held_watch"
          ? "alerts.incidents.v2.autoresolve.timeline.heldRelapse"
          : "alerts.incidents.v2.respond.timeline.relapsed",
      );

    case "ai_analysis_begin":
      return t("alerts.incidents.v2.respond.timeline.started");
    case "ai_analysis_failed":
      return t("alerts.incidents.v2.respond.timeline.failed");
    case "ai_analysis_cancelled":
      return t("alerts.incidents.v2.respond.timeline.cancelled");
    case "ai_analysis_needs_input":
      return t("alerts.incidents.v2.respond.timeline.needsInput");
    case "ai_analysis_complete": {
      const card = props.runSummary?.card;
      const time = props.run?.current_run?.ended_at ?? props.run?.report_run?.ended_at;
      if (
        time &&
        props.run?.run_id === props.runSummary?.run_id &&
        event.timestamp >= time &&
        event.timestamp - time < 60_000_000
      ) {
        if (card?.outcome === "inconclusive")
          return t("alerts.incidents.v2.respond.timeline.inconclusive");
        const claim = card?.headline ?? card?.leading?.statement;
        if (claim && card?.band)
          return t("alerts.incidents.v2.respond.timeline.verdict", {
            claim,
            band: t(`alerts.incidents.v2.respond.cause.band.${card.band}`),
          });
      }
      return t("alerts.incidents.v2.respond.timeline.finished");
    }
    case "AnalysisSkipped": {
      const time = respondTime(event.timestamp, props.timezone);
      const number = data?.covering_run_number;
      return typeof number === "number"
        ? t("alerts.incidents.v2.respond.timeline.skipped", { time, number })
        : t("alerts.incidents.v2.respond.timeline.skippedUnknown", { time });
    }
    case "CauseTheoryChanged": {
      if (!incidentEventIs(event, "CauseTheoryChanged")) return undefined;
      const { was, theory, unconfirmed } = event.data;
      if (!was || !theory) return undefined;
      const text = t("alerts.incidents.v2.respond.timeline.theoryChanged", { was, theory });
      return unconfirmed
        ? t("alerts.incidents.v2.respond.join", {
            first: text,
            second: t("alerts.incidents.v2.respond.timeline.unconfirmed"),
          })
        : text;
    }
    case "PageEscalated":
      return typeof data?.level === "number"
        ? t("alerts.incidents.v2.respond.timeline.escalated", { level: data.level })
        : undefined;
    default: {
      const label = Object.entries(eventLabels).find(([name]) => name === event.type)?.[1];
      return label ? t(`alerts.incidents.v2.respond.timeline.event.${label}`) : undefined;
    }
  }
}

const rows = computed(() => {
  const email = viewer.value?.email?.toLowerCase();
  const id = String(viewer.value?.id ?? "");
  const events = (props.events ?? []).flatMap((event, index) => {
    const author =
      eventText(event, "user_id") ??
      eventText(event, "actor") ??
      eventText(event, "declared_by") ??
      (event.type === "AutoResolveApproved" ? eventText(event, "by") : undefined);
    const text = description(event, author);
    if (!text) return [];
    const ai =
      event.type.startsWith("ai_analysis_") ||
      (event.type.startsWith("AutoResolve") && event.type !== "AutoResolveApproved") ||
      ["AnalysisSkipped", "CauseTheoryChanged"].includes(event.type);
    const alert = ["Alert", "SeverityUpgrade", "PageEscalated", "RecoveryWorse"].includes(
      event.type,
    );
    const category: Exclude<TimelineFilter, "all"> = ai ? "ai" : alert ? "alerts" : "human";
    return [
      {
        key: String(event.seq ?? `${event.type}:${event.timestamp}:${index}`),
        timestamp: event.timestamp,
        text,
        category,
        human: category === "human" || HUMAN_STATE_EVENTS.has(event.type),
        own: Boolean(author && (author === id || author.toLowerCase() === email)),
      },
    ];
  });
  const pages = (props.escalations ?? []).flatMap(({ response_id, fired }) =>
    [...fired]
      .sort((a, b) => a.after_micros - b.after_micros)
      .flatMap((step, index) => {
        if (step.reached_nobody || !step.reached?.length) return [];
        const text =
          index === 0
            ? t("alerts.incidents.v2.respond.timeline.paged", { people: step.reached.join(", ") })
            : t("alerts.incidents.v2.respond.timeline.escalated", { level: index + 1 });
        return [
          {
            key: `page:${response_id}:${step.at}`,
            timestamp: step.at,
            text,
            category: "alerts" as const,
            human: index === 0,
            own: false,
          },
        ];
      }),
  );
  return [...events, ...pages].sort((a, b) => a.timestamp - b.timestamp);
});
const seen = ref<Set<string>>();
const fresh = ref(new Set<string>());
const showEarlier = ref(false);
const note = ref("");
const posting = ref(false);
const postFailed = ref(false);

watch(
  rows,
  (current) => {
    if (props.events === undefined) return;
    if (!seen.value) {
      seen.value = new Set(current.map((row) => row.key));
      return;
    }
    for (const row of current) {
      if (row.own) seen.value.add(row.key);
    }
  },
  { immediate: true },
);
const filtered = computed(() =>
  rows.value.filter(
    (row) =>
      props.filter === "all" ||
      (props.filter === "human" ? row.human : row.category === props.filter),
  ),
);
const isNew = (row: (typeof rows.value)[number]) =>
  Boolean(
    seen.value &&
    !row.own &&
    !seen.value.has(row.key) &&
    (!row.key.startsWith("page:") || row.timestamp > props.openedAt),
  );
const pending = computed(() => filtered.value.filter(isNew));
const shown = computed(() => filtered.value.filter((row) => !isNew(row)));
const earlier = computed(() =>
  showEarlier.value ? 0 : Math.max(0, shown.value.length - (props.phone ? 5 : 14)),
);
const visible = computed(() => shown.value.slice(earlier.value));

function reveal() {
  fresh.value = new Set(pending.value.map((row) => row.key));
  const keys = seen.value ?? new Set<string>();
  fresh.value.forEach((id) => keys.add(id));
  seen.value = keys;
}

async function post() {
  const text = note.value.trim();
  if (!text || posting.value) return;
  posting.value = true;
  postFailed.value = false;
  try {
    await incidents.postComment(props.org, props.incident, text);
    if (note.value.trim() === text) note.value = "";
    emit("posted");
  } catch {
    postFailed.value = true;
  } finally {
    posting.value = false;
  }
}
</script>
