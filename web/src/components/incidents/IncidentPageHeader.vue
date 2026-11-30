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
  <div ref="header" class="bg-surface-base tabular-nums" data-test="incident-page-header">
    <OPageHeader
      class="border-b-0! px-4!"
      heading-tag="h1"
      title-overflow="visible"
      subtitle-on-mobile
    >
      <template #back>
        <FeatureLockExempt as="span" class="contents">
          <RouterLink v-slot="{ href, navigate }" :to="back" custom>
            <OButton
              as="a"
              variant="outline"
              size="icon-sm"
              class="max-[47.5rem]:size-11!"
              :href="href"
              :aria-label="t('alerts.incidents.v2.back')"
              icon-left="arrow-back"
              @click="navigate"
            />
          </RouterLink>
        </FeatureLockExempt>
      </template>
      <template #title>
        <span class="flex min-w-0 items-center gap-2" data-respond-duplicates>
          <OInlineEdit
            v-if="incident"
            :model-value="incident.title ?? ''"
            :placeholder="t('alerts.incidents.v2.untitled')"
            :aria-label="t('alerts.incidents.v2.rename')"
            :edit-hint="t('alerts.incidents.v2.rename')"
            :disabled="saving"
            focusable-unavailable
            class="max-[47.5rem]:[&_button]:min-h-11"
            @commit="emit('rename', $event)"
          />
          <span v-else>{{ t("alerts.incidents.title") }}</span>
          <OTruncatedText
            v-if="incident"
            class="text-text-secondary text-compact pe-1 font-normal tracking-normal max-[47.5rem]:hidden"
          >
            <span :title="utc(declaredAt ?? incident.created_at)">{{ identity }}</span>
          </OTruncatedText>
          <OTag
            v-if="respondLayout?.headerChip"
            variant="warning-outline"
            size="sm"
            :label="formatMessage(respondLayout.headerChip.label)"
          />
        </span>
      </template>
      <template #subtitle>
        <div
          v-if="incident"
          class="text-compact flex min-w-0 items-center gap-2 max-[47.5rem]:flex-wrap"
          data-test="incident-meta"
        >
          <ODropdown align="start">
            <template #trigger>
              <OTag
                type="severity"
                :value="incident.severity"
                :label="raw(incident.severity)"
                :dot="false"
                shape="rounded"
                size="md"
                class="min-h-6 px-2! py-0.5! max-[47.5rem]:min-h-11"
                clickable
                :disabled="saving"
                :aria-label="
                  t('alerts.incidents.v2.changeSeverity', { severity: incident.severity })
                "
              />
            </template>
            <ODropdownItem
              v-for="severity in severities"
              :key="severity"
              @select="emit('change-severity', severity)"
            >
              <OTag
                type="severity"
                :value="severity"
                :label="raw(severity)"
                :dot="false"
                shape="rounded"
              />
            </ODropdownItem>
          </ODropdown>
          <OTag
            :variant="phaseTone"
            :label="phaseLabel"
            size="md"
            class="px-2! py-0.5!"
            dot
            data-test="incident-phase"
          />
          <OTag
            variant="default-soft"
            :label="impactLabel"
            size="md"
            class="bg-surface-subtle! text-text-body! px-2! py-0.5! ring-0!"
            icon="timer"
            :title="impactEnd === undefined ? undefined : utc(impactEnd)"
          />
          <OTruncatedText v-if="service" class="text-text-body">
            {{ service }}
          </OTruncatedText>
        </div>
      </template>
      <template #actions>
        <ODropdown v-if="incident" align="end">
          <template #trigger>
            <OButton
              variant="outline"
              size="icon-sm"
              class="max-[47.5rem]:size-11!"
              :aria-label="t('alerts.incidents.v2.more')"
              icon-left="more-horiz"
            />
          </template>
          <ODropdownItem icon-left="link" @select="copy(windowLocation())">
            {{ t("alerts.incidents.v2.copyLink") }}
          </ODropdownItem>
          <ODropdownItem icon-left="content-copy" @select="copy(incident.id)">
            {{ t("alerts.incidents.v2.copyId") }}
          </ODropdownItem>
          <RouterLink v-if="onCall" v-slot="{ href, navigate }" :to="onCall" custom>
            <ODropdownItem as="a" :href="href" icon-left="group" @click="navigate">
              {{ t("alerts.incidents.v2.openOnCall") }}
            </ODropdownItem>
          </RouterLink>
          <ODropdownSeparator />
          <ODropdownItem @select="emit('show-all')">
            {{ t("alerts.incidents.v2.showAll") }}
          </ODropdownItem>
          <ODropdownItem v-if="canReset" @select="emit('reset-view')">
            {{ t("alerts.incidents.v2.resetView") }}
          </ODropdownItem>
        </ODropdown>
      </template>
    </OPageHeader>

    <div
      class="text-text-body text-compact flex min-h-0 items-center gap-2 px-4 max-[47.5rem]:flex-wrap"
    >
      <span
        v-if="incident"
        class="text-text-secondary hidden max-[47.5rem]:inline"
        :title="utc(declaredAt ?? incident.created_at)"
      >
        {{ identity }}
      </span>
    </div>

    <div
      class="mx-4 mt-0.5 h-7.5 max-[68.75rem]:h-12"
      data-test="incident-status-line"
      data-respond-status
    >
      <div
        v-if="statusText"
        class="text-compact rounded-default flex h-full items-center gap-2 px-2.5 ring-1 ring-inset"
        :class="statusClasses"
      >
        <OIcon v-if="statusIcon" :name="statusIcon" size="sm" />
        <RouterLink v-if="downtime" v-slot="{ href, navigate }" :to="downtime" custom>
          <OButton as="a" variant="link" size="sm" :href="href" @click="navigate">
            {{ statusText }}
          </OButton>
        </RouterLink>
        <span v-else>{{ statusText }}</span>
        <OButton
          v-if="staleInStatus"
          data-respond-retry
          variant="link"
          size="sm"
          class="text-inherit! max-[47.5rem]:min-h-11"
          @click="emit('retry')"
        >
          {{ t("alerts.incidents.v2.retry") }}
        </OButton>
      </div>
    </div>
    <span class="sr-only" role="status" aria-atomic="true">
      <span :key="politeAnnouncement.revision">{{ politeAnnouncement.text }}</span>
    </span>
    <span class="sr-only" aria-live="assertive" aria-atomic="true">
      <span v-if="urgentAnnouncement" :key="urgentAnnouncement.identity">
        {{ urgentAnnouncement.text }}
      </span>
    </span>

    <div
      class="border-border-default mt-1 flex h-9.5 items-center gap-2 border-b ps-3.25 pe-4 max-[47.5rem]:h-12"
    >
      <OTabs
        model-value="respond"
        class="self-stretch"
        role="group"
        :aria-label="t('alerts.incidents.v2.views')"
      >
        <OTab
          id="incident-respond-tab"
          name="respond"
          :label="t('alerts.incidents.v2.respond.tab')"
          aria-controls="incident-respond"
          class="h-8.5! px-2.5! font-medium! max-[47.5rem]:h-11!"
          @click="emit('respond')"
        />
      </OTabs>
      <div class="flex min-w-0 items-center gap-1" data-test="incident-findings">
        <template v-if="pendingCount">
          <span class="text-text-secondary text-xs">{{ findingsText }}</span>
          <OButton variant="link" size="xs" @click="emit('show-findings', $event.detail === 0)">
            {{ t("alerts.incidents.v2.respond.show") }}
          </OButton>
        </template>
        <span v-else-if="rankChangedText" class="text-text-secondary text-xs">{{
          rankChangedText
        }}</span>
      </div>
      <div
        v-if="staleInFreshness"
        class="text-badge-warning-soft-text ms-auto flex items-center gap-1 text-xs"
        data-test="incident-freshness"
      >
        <OIcon name="warning" size="xs" />
        <span>{{ staleText }}</span>
        <OButton
          data-respond-retry
          variant="link"
          size="xs"
          class="text-inherit!"
          @click="emit('retry')"
        >
          {{ t("alerts.incidents.v2.retry") }}
        </OButton>
      </div>
      <time
        v-else-if="!staleInStatus && updatedAt !== undefined"
        class="text-text-secondary ms-auto text-right text-xs"
        data-test="incident-freshness"
        :datetime="new Date(updatedAt).toISOString()"
        :title="utc(updatedAt * 1_000)"
      >
        {{ t("alerts.incidents.v2.updated", { time: updatedClock(updatedAt) }) }}
      </time>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import type { RouteLocationRaw } from "vue-router";
import { DateTime } from "luxon";
import FeatureLockExempt from "@/components/common/FeatureLockExempt.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import OPageHeader from "@/lib/core/PageHeader/OPageHeader.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import type { BadgeVariant } from "@/lib/core/Badge/OBadge.types";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OInlineEdit from "@/lib/forms/InlineEdit/OInlineEdit.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import type { Incident } from "@/services/incidents";
import { raw, useI18nTyped } from "@/types/i18n";
import { copyToClipboard } from "@/utils/clipboard";
import { downtimeLink } from "@/utils/downtimes/link";
import { incidentDisplayId } from "@/utils/incidents/incidentNumber";
import {
  currentFailure,
  formatRespondMessage,
  respondMessage,
} from "@/utils/incidents/respondRules";
import type {
  RespondLayout,
  RespondMessage,
  RespondStatusLine,
} from "@/utils/incidents/respondRules.types";
import { formatIncidentElapsed } from "./useIncidentPoll";

const props = defineProps<{
  incident?: Incident;
  now: number;
  timezone: string;
  back: RouteLocationRaw;
  updatedAt?: number;
  staleAge?: string;
  respondLayout?: RespondLayout;
  pendingCount?: number;
  pendingIdentity?: string;
  changedRankAt?: number;
  onCall?: RouteLocationRaw;
  declaredAt?: number;
  declaredBy?: string;
  declaredSource?: string;
  saving?: boolean;
  canReset?: boolean;
}>();

const emit = defineEmits<{
  rename: [title: string];
  "change-severity": [severity: Incident["severity"]];
  retry: [];
  respond: [];
  "show-all": [];
  "show-findings": [keyboard: boolean];
  "reset-view": [];
}>();

const { t } = useI18nTyped();
const header = ref<HTMLElement | null>(null);
const severities = ["P1", "P2", "P3", "P4"] as const;

const phase = computed(() => {
  const incident = props.incident;
  if (!incident) return "open";
  const status = props.respondLayout?.statusLine?.kind;
  if (status === "relapse") return incident.fix_attempt_id ? "fixApplied" : "open";
  if (incident.phase !== "open") return incident.phase;
  if (typeof incident.mitigated_at === "number") return "open";
  if (
    status === "notRecovering" ||
    currentFailure({
      phase: incident.phase,
      fixApplied: incident.fix_attempt_id,
      mitigatedAt: incident.mitigated_at,
      notRecoveringAt: incident.not_recovering_at,
    }) !== undefined
  )
    return "notRecovering";
  if (incident.fix_attempt_id) return "fixApplied";
  return "open";
});
const phaseTones: Record<typeof phase.value, BadgeVariant> = {
  open: "error-soft",
  fixApplied: "blue-soft",
  notRecovering: "error-soft",
  mitigated: "blue-soft",
  resolved: "success-soft",
  merged_away: "default-soft",
};
const phaseTone = computed(() => phaseTones[phase.value]);
const phaseLabel = computed(() => t(`alerts.incidents.v2.phase.${phase.value}`));
const clock = (us: number) =>
  DateTime.fromMillis(us / 1_000, { zone: props.timezone }).toFormat("HH:mm");
const updatedClock = (ms: number) => {
  const time = DateTime.fromMillis(ms, { zone: props.timezone });
  const zone =
    time.zoneName === "Asia/Kolkata" || time.zoneName === "Asia/Calcutta"
      ? t("alerts.incidents.v2.indiaStandardTime")
      : time.offsetNameShort;
  return [time.toFormat("HH:mm"), zone].filter(Boolean).join(" ");
};
const utc = (us: number) =>
  DateTime.fromMillis(us / 1_000, { zone: "UTC" }).toFormat("yyyy-MM-dd HH:mm:ss 'UTC'");
const service = computed(() => {
  const dimensions = props.incident?.group_values;
  return [
    props.incident?.group_values_display?.service || dimensions?.service,
    dimensions?.env || dimensions?.environment,
  ]
    .filter(Boolean)
    .join(" · ");
});
const identity = computed(() => {
  const incident = props.incident;
  if (!incident) return "";
  const id = incidentDisplayId(incident);
  const time = clock(props.declaredAt ?? incident.created_at);
  if (!props.declaredBy) return t("alerts.incidents.v2.openedAt", { id, time });
  const named = { id, time, actor: props.declaredBy, source: props.declaredSource };
  return props.declaredSource
    ? t("alerts.incidents.v2.declaredFrom", named)
    : t("alerts.incidents.v2.declared", named);
});
const impactEnd = computed(() => {
  const incident = props.incident;
  if (!incident || incident.phase === "open" || props.respondLayout?.statusLine?.kind === "relapse")
    return;
  return incident.impact_end_at ?? incident.mitigated_at ?? incident.resolved_at;
});
const impactLabel = computed(() => {
  const incident = props.incident;
  if (!incident) return;
  const start = incident.impact_start_at ?? incident.first_alert_at;
  const end = impactEnd.value;
  const age = formatIncidentElapsed(((end ?? props.now * 1_000) - start) / 1_000, t);
  if (phase.value === "resolved") return t("alerts.incidents.v2.lasted", { age });
  if (end !== undefined) return t("alerts.incidents.v2.impactEnded", { age, time: clock(end) });
  return t("alerts.incidents.v2.impact", { age });
});
const formatMessage = (message: RespondMessage) => formatRespondMessage(t, message, props.timezone);
const status = computed(() => props.respondLayout?.statusLine);
const staleInStatus = computed(
  () => status.value?.kind === "stale" || (!props.respondLayout && Boolean(props.staleAge)),
);
const staleText = computed(() =>
  props.staleAge ? t("alerts.incidents.v2.respond.status.stale", { age: props.staleAge }) : "",
);
const statusText = computed(() =>
  staleInStatus.value ? staleText.value : status.value ? formatMessage(status.value.message) : "",
);
const statusTone = computed(() => status.value?.tone ?? "warning");
const statusIcon = computed<IconName | undefined>(() => {
  if (statusTone.value !== "neutral") return "warning";
  return status.value?.kind === "recovery" ? "task-alt" : undefined;
});
const downtime = computed(() => {
  const id = status.value?.downtimeId;
  return id && props.incident ? downtimeLink({ id }, props.incident.org_id) : undefined;
});
const statusClasses = computed(
  () =>
    ({
      danger: "bg-badge-error-soft-bg text-badge-error-soft-text ring-badge-error-ol-border/30",
      warning:
        "bg-badge-warning-soft-bg text-badge-warning-soft-text ring-badge-warning-ol-border/30",
      neutral: "bg-surface-subtle text-text-body ring-border-subtle",
    })[statusTone.value],
);
const staleInFreshness = computed(() =>
  Boolean(props.respondLayout?.staleInFreshnessSlot && staleText.value),
);
const retryLocation = computed(() =>
  staleInFreshness.value
    ? "freshness"
    : staleInStatus.value && staleText.value
      ? "status"
      : undefined,
);
watch(retryLocation, (location, previous, onCleanup) => {
  if (!location || !previous) return;
  const oldRetry = header.value?.querySelector("[data-respond-retry]");
  if (!oldRetry || document.activeElement !== oldRetry) return;
  let movedAgain = false;
  onCleanup(() => {
    movedAgain = true;
  });
  void nextTick(() => {
    const active = document.activeElement;
    if (!movedAgain && (!active || active === document.body || active === oldRetry)) {
      header.value
        ?.querySelector<HTMLElement>("[data-respond-retry]")
        ?.focus({ preventScroll: true });
    }
  });
});

function announcementIdentity(notice: RespondStatusLine | undefined) {
  return notice
    ? JSON.stringify([
        notice.kind,
        notice.message.key,
        Object.entries(notice.message.times ?? {}).sort(),
      ])
    : "";
}

const urgentStatus = computed(() => {
  const notice = status.value;
  return notice?.kind === "relapse" || notice?.kind === "notRecovering" ? notice : undefined;
});
const recoveryStatus = computed(
  () =>
    props.respondLayout?.recoveryNotice ??
    (status.value?.kind === "recovery" ? status.value : undefined),
);
const otherStatus = computed(() => {
  const notice = status.value;
  return notice?.kind === "downtime" || notice?.kind === "analysisOff" ? notice : undefined;
});
const urgentIdentity = computed(() => announcementIdentity(urgentStatus.value));
const urgentAnnouncement = ref<{ identity: string; text: string }>();
watch(
  urgentIdentity,
  (identity) => {
    const message = urgentStatus.value?.message;
    urgentAnnouncement.value = message ? { identity, text: formatMessage(message) } : undefined;
  },
  { immediate: true, flush: "post" },
);

const newChangesText = computed(() => {
  const reason = props.respondLayout?.panels.changed.reason;
  return reason?.key === "alerts.incidents.v2.respond.why.newChanges" ? formatMessage(reason) : "";
});
const rankChangedText = computed(() =>
  props.changedRankAt === undefined
    ? ""
    : formatMessage(respondMessage("next.rankChanged", { times: { time: props.changedRankAt } })),
);
const findingsText = computed(() =>
  t("alerts.incidents.v2.respond.findings", props.pendingCount ?? 0),
);
const politeAnnouncement = ref({ revision: 0, text: "" });
watch(
  [
    phase,
    () => Boolean(props.staleAge),
    urgentIdentity,
    () => announcementIdentity(recoveryStatus.value),
    () => announcementIdentity(otherStatus.value),
    newChangesText,
    () => props.pendingIdentity,
    rankChangedText,
  ],
  (
    [nextPhase, stale, urgent, recovery, other, newChanges, findings, rankChanged],
    [
      previousPhase,
      wasStale,
      ,
      previousRecovery,
      previousOther,
      previousChanges,
      previousFindings,
      previousRankChanged,
    ],
  ) => {
    const messages: string[] = [];
    if (nextPhase !== previousPhase && !urgent) {
      messages.push(t("alerts.incidents.v2.phaseAnnouncement", { phase: phaseLabel.value }));
    }
    if (stale && !wasStale) {
      messages.push(t("alerts.incidents.v2.staleAnnouncement", { status: staleText.value }));
    }
    if (recovery && recovery !== previousRecovery && recoveryStatus.value) {
      messages.push(formatMessage(recoveryStatus.value.message));
    }
    if (other && other !== previousOther && otherStatus.value) {
      messages.push(formatMessage(otherStatus.value.message));
    }
    if (newChanges && newChanges !== previousChanges) messages.push(newChanges);
    if (rankChanged && rankChanged !== previousRankChanged) messages.push(rankChanged);
    if (findings && findings !== previousFindings && props.pendingCount) {
      messages.push(
        t("alerts.incidents.v2.respond.findingsAnnouncement", {
          findings: findingsText.value,
        }),
      );
    }
    politeAnnouncement.value = {
      revision: politeAnnouncement.value.revision + Number(messages.length > 0),
      text: messages.join(" "),
    };
  },
  { flush: "post" },
);
const windowLocation = () => window.location.href;
function copy(value: string) {
  return copyToClipboard(value, t, {
    successMessage: t("common.copySuccess"),
    errorMessage: t("alerts.incidents.v2.copyFailed"),
  });
}
</script>
