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
  <div class="bg-surface-base tabular-nums" data-test="incident-page-header">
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
        <span class="flex min-w-0 items-center gap-2">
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

    <div class="mx-4 mt-0.5 h-7.5 max-[68.75rem]:h-12" data-test="incident-status-line">
      <div
        v-if="staleText"
        class="bg-badge-warning-soft-bg text-badge-warning-soft-text ring-badge-warning-ol-border/30 text-compact flex h-full items-center gap-2 rounded-lg px-2.5 ring-1 ring-inset"
      >
        <OIcon name="warning" size="sm" />
        <span>{{ staleText }}</span>
        <OButton
          variant="link"
          size="sm"
          class="text-inherit! max-[47.5rem]:min-h-11"
          @click="emit('retry')"
        >
          {{ t("alerts.incidents.v2.retry") }}
        </OButton>
      </div>
    </div>
    <span class="sr-only" role="status" aria-atomic="true">{{ politeMessage }}</span>
    <span class="sr-only" aria-live="assertive" aria-atomic="true">{{ urgentMessage }}</span>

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
          :label="t('alerts.incidents.v2.respond')"
          aria-controls="incident-respond"
          class="h-8.5! px-2.5! font-medium! max-[47.5rem]:h-11!"
          @click="emit('respond')"
        />
      </OTabs>
      <time
        v-if="updatedAt !== undefined"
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
import { computed, ref, watch } from "vue";
import type { RouteLocationRaw } from "vue-router";
import { DateTime } from "luxon";
import FeatureLockExempt from "@/components/common/FeatureLockExempt.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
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
import { formatIncidentElapsed } from "./useIncidentPoll";

const props = defineProps<{
  incident?: Incident;
  now: number;
  timezone: string;
  back: RouteLocationRaw;
  updatedAt?: number;
  staleAge?: string;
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
  "reset-view": [];
}>();

const { t } = useI18nTyped();
const severities = ["P1", "P2", "P3", "P4"] as const;

const phase = computed(() => {
  const incident = props.incident;
  if (!incident) return "open";
  if (incident.phase !== "open") return incident.phase;
  if (typeof incident.mitigated_at === "number") return "open";
  if (typeof incident.not_recovering_at === "number") return "notRecovering";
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
  const id = incident.id;
  const time = clock(props.declaredAt ?? incident.created_at);
  if (!props.declaredBy) return t("alerts.incidents.v2.openedAt", { id, time });
  const named = { id, time, actor: props.declaredBy, source: props.declaredSource };
  return props.declaredSource
    ? t("alerts.incidents.v2.declaredFrom", named)
    : t("alerts.incidents.v2.declared", named);
});
const impactEnd = computed(() => {
  const incident = props.incident;
  if (!incident || incident.phase === "open") return;
  return incident.impact_end_at ?? incident.mitigated_at ?? incident.resolved_at;
});
const impactLabel = computed(() => {
  const incident = props.incident;
  if (!incident) return;
  const start = incident.impact_start_at ?? incident.first_alert_at;
  const end = impactEnd.value;
  const age = formatIncidentElapsed(((end ?? props.now * 1_000) - start) / 1_000, t);
  if (incident.phase === "resolved") return t("alerts.incidents.v2.lasted", { age });
  if (end !== undefined) return t("alerts.incidents.v2.impactEnded", { age, time: clock(end) });
  return t("alerts.incidents.v2.impact", { age });
});
const staleText = computed(() =>
  props.staleAge ? t("alerts.incidents.v2.stale", { age: props.staleAge }) : "",
);
const politeMessage = ref("");
const urgentMessage = ref("");
watch(
  [phase, () => props.staleAge !== undefined],
  ([nextPhase, stale], [previousPhase, wasStale]) => {
    if (stale && !wasStale) {
      politeMessage.value = t("alerts.incidents.v2.staleAnnouncement", { status: staleText.value });
    } else if (!stale) {
      politeMessage.value = "";
    }
    if (nextPhase === previousPhase) return;
    const announcement = t("alerts.incidents.v2.phaseAnnouncement", { phase: phaseLabel.value });
    urgentMessage.value = nextPhase === "notRecovering" ? announcement : "";
    if (nextPhase !== "notRecovering" && !stale) politeMessage.value = announcement;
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
