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
  <div ref="list" class="px-page-edge relative min-h-0 flex-1 overflow-y-auto pb-6 wrap-anywhere">
    <IncidentActivityFilters
      v-model:shown="shown"
      v-model:newest-first="newestFirst"
      :counts="counts"
      :shown-count="feed.shown"
      :zone="live.zone"
      @add-comment="commentOpen = true"
      @post-update="updateOpen = true"
    />

    <div
      v-if="activity.loading"
      class="flex justify-center py-12"
      data-test="incident-activity-loading"
    >
      <OSpinner size="md" />
    </div>
    <OEmptyState
      v-else-if="activity.failed"
      size="block"
      preset="load-error"
      :title="t('alerts.incidents.v8.activity.loadFailed')"
      data-test="incident-activity-error"
      @action="activity.refetch()"
    />
    <template v-else>
      <OInlineNotice
        v-if="activity.onCallFailed"
        class="mt-3"
        :text="t('alerts.incidents.v8.activity.onCallFailed')"
        :action-label="t('common.retry')"
        data-test="incident-activity-oncall-error"
        action-data-test="incident-activity-oncall-retry"
        @action="activity.refetchOnCall()"
      />
      <OEmptyState
        v-if="!activity.entries.length"
        size="block"
        :title="t('alerts.incidents.noActivityYet')"
        :description="t('alerts.incidents.eventsAndCommentsAppearHere')"
        data-test="incident-activity-empty"
      />
      <p
        v-else-if="!feed.days.length"
        role="status"
        class="text-text-secondary m-0 py-12 text-center text-sm"
        data-test="incident-activity-no-match"
      >
        {{ t("alerts.incidents.v8.activity.noMatch") }}
      </p>

      <section
        v-for="day in feed.days"
        :key="day.start"
        class="pt-4"
        :aria-label="dayOf(day.start)"
        data-test="incident-activity-day"
      >
        <div :class="ROW" class="items-center">
          <span class="relative col-start-2 flex justify-center self-stretch" aria-hidden="true">
            <span v-if="!day.closed" :class="RAIL" class="top-1/2" />
            <span
              class="border-border-strong bg-surface-base relative my-auto size-2.5 rounded-full border-2"
            />
          </span>
          <div class="text-text-secondary flex flex-wrap items-center gap-x-2 py-1 text-xs">
            <h2 class="text-text-heading m-0 text-sm font-semibold whitespace-nowrap">
              {{ dayOf(day.start) }}
            </h2>
            <span data-test="incident-activity-day-counts">{{ dayCounts(day) }}</span>
            <OButton
              variant="ghost-primary"
              size="xs"
              :aria-expanded="!day.closed"
              data-test="incident-activity-day-toggle"
              @click="toggleDay(day.start)"
              >{{
                day.closed
                  ? t("alerts.incidents.v8.activity.showDay")
                  : t("alerts.incidents.v8.activity.hideDay")
              }}</OButton
            >
          </div>
        </div>

        <ol v-if="!day.closed" class="m-0 flex list-none flex-col p-0">
          <li v-for="row in day.rows" :key="row.key" :class="ROW" data-test="incident-activity-row">
            <time
              class="text-text-secondary pt-2.5 text-end text-xs tabular-nums"
              :datetime="new Date(row.at / 1000).toISOString()"
              >{{ timeOf(row.at) }}<OTooltip :content="raw(live.momentOf(row.at))"
            /></time>
            <span class="relative flex justify-center" aria-hidden="true">
              <span :class="RAIL" class="top-0" />
              <span
                class="bg-surface-base relative mt-1.5 flex size-6 items-center justify-center rounded-full"
                :class="TONE[row.kind === 'entry' ? row.entry.tone : 'warning']"
              >
                <OIcon :name="row.kind === 'entry' ? row.entry.icon : 'notifications'" size="xs" />
              </span>
            </span>
            <IncidentActivityEntry
              v-if="row.kind === 'entry'"
              class="my-1"
              :entry="row.entry"
              :org-id="orgId"
              :time-of="timeOf"
            />
            <div
              v-else
              class="text-text-secondary my-1 flex min-w-0 flex-wrap items-center gap-x-2 py-1 text-sm"
              data-test="incident-activity-fold"
            >
              <span>{{ foldText(row.fold) }}</span>
              <OButton
                variant="ghost-primary"
                size="xs"
                :aria-expanded="row.fold.open"
                data-test="incident-activity-fold-toggle"
                @click="toggleFold(row.key)"
                >{{
                  row.fold.open
                    ? t("alerts.incidents.v8.activity.showLess")
                    : t("alerts.incidents.v8.activity.show")
                }}</OButton
              >
            </div>
          </li>
        </ol>
      </section>

      <div
        v-if="feed.hidden || limit > FEED_FIRST"
        class="text-text-secondary flex flex-wrap items-center gap-2 pt-4 text-xs"
        data-test="incident-activity-more"
      >
        <OButton
          v-if="feed.hidden"
          variant="outline"
          size="sm"
          data-test="incident-activity-show-more"
          @click="limit += FEED_STEP"
          >{{
            t("alerts.incidents.v8.activity.showMoreCount", {
              count: Math.min(FEED_STEP, feed.hidden),
            })
          }}</OButton
        >
        <OButton
          v-if="limit > FEED_FIRST"
          variant="ghost-primary"
          size="sm"
          data-test="incident-activity-show-less"
          @click="limit = FEED_FIRST"
          >{{ t("alerts.incidents.v8.activity.showLess") }}</OButton
        >
        <span v-if="feed.hidden">{{ hiddenText }}</span>
      </div>
    </template>

    <IncidentCommentDialog
      v-model:open="commentOpen"
      :org-id="orgId"
      :incident-id="incident.id"
      @posted="activity.refetch()"
    />
    <IncidentStatusUpdateDialog
      v-model:open="updateOpen"
      :org-id="orgId"
      :incident="incident"
      :zone="live.zone"
      :link="link"
      @posted="activity.refetch()"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onActivated, ref, useTemplateRef, watch } from "vue";
import { useRouter } from "vue-router";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { getIntlLocale } from "@/locales";
import type { IncidentAlert, IncidentWithAlerts } from "@/services/incidents";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatTimestampInTimezone } from "@/utils/date";
import type { IncidentLiveView } from "../composables/useIncidentLive";
import type { IncidentOnCallView } from "../composables/useIncidentOnCall";
import IncidentStatusUpdateDialog from "../header/IncidentStatusUpdateDialog.vue";
import { FIRST_FIRING_ANCHOR, type OpenTabEmits } from "../types";
import {
  activityFeed,
  categoryCounts,
  DEFAULT_SHOWN,
  FEED_FIRST,
  FEED_STEP,
  type FeedDay,
  type FeedFold,
} from "./activityFeed";
import type { ActivityCategory, ActivityTone } from "./activityTypes";
import IncidentActivityEntry from "./IncidentActivityEntry.vue";
import IncidentActivityFilters from "./IncidentActivityFilters.vue";
import IncidentCommentDialog from "./IncidentCommentDialog.vue";
import { useIncidentActivity } from "./useIncidentActivity";

const ROW =
  "grid grid-cols-[3.75rem_1.5rem_minmax(0,1fr)] gap-x-2 max-md:grid-cols-[2.75rem_1.5rem_minmax(0,1fr)]";
const RAIL = "bg-border-default absolute bottom-0 w-px";
const TONE: Record<ActivityTone, string> = {
  neutral: "text-icon-color",
  critical: "text-status-error-text",
  warning: "text-status-warning-text",
  info: "text-status-info-text",
  ok: "text-status-success-text",
  ai: "text-badge-purple-soft-text",
  accent: "text-accent",
};

const props = defineProps<{
  orgId: string;
  incident: IncidentWithAlerts;
  triggers: IncidentAlert[];
  live: IncidentLiveView;
  /** The incident's pages; without them the list says nothing about on-call. */
  onCall?: IncidentOnCallView;
  /** Goes up when something happened that the events should show. */
  refreshTrigger: number;
  /** Where to open the list: `FIRST_FIRING_ANCHOR` or as it was left. */
  anchor?: string;
}>();

defineEmits<OpenTabEmits>();

const { t } = useI18nTyped();
const router = useRouter();
const locale = getIntlLocale();
const activity = useIncidentActivity(props);

const shown = ref<ReadonlySet<ActivityCategory>>(new Set(DEFAULT_SHOWN));
const newestFirst = ref(true);
const limit = ref(FEED_FIRST);
const openFolds = ref<ReadonlySet<string>>(new Set());
const closedDays = ref<ReadonlySet<number>>(new Set());
watch(
  () => props.incident.id,
  () => {
    shown.value = new Set(DEFAULT_SHOWN);
    limit.value = FEED_FIRST;
    openFolds.value = new Set();
    closedDays.value = new Set();
  },
);

const list = useTemplateRef<HTMLElement>("list");
// The tab is kept alive, so a second click on the same link only activates it again.
onActivated(() => {
  if (props.anchor !== FIRST_FIRING_ANCHOR) return;
  newestFirst.value = false;
  shown.value = new Set([...shown.value, "status"]);
  closedDays.value = new Set();
  if (list.value) list.value.scrollTop = 0;
});

const counts = computed(() => categoryCounts(activity.entries));
const feed = computed(() =>
  activityFeed(activity.entries, {
    shown: shown.value,
    newestFirst: newestFirst.value,
    limit: limit.value,
    openFolds: openFolds.value,
    closedDays: closedDays.value,
    zone: props.live.zone,
  }),
);

const toggled = <T,>(set: ReadonlySet<T>, key: T): ReadonlySet<T> => {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
};
const toggleFold = (key: string) => (openFolds.value = toggled(openFolds.value, key));
const toggleDay = (start: number) => (closedDays.value = toggled(closedDays.value, start));

const timeOf = (us: number) => raw(formatTimestampInTimezone(us, "HH:mm", props.live.zone));
const dayOf = (us: number) => {
  const thisYear =
    formatTimestampInTimezone(us, "YYYY", props.live.zone) ===
    formatTimestampInTimezone(props.live.now, "YYYY", props.live.zone);
  return raw(formatTimestampInTimezone(us, thisYear ? "MMM D" : "MMM D, YYYY", props.live.zone));
};

const counted = (key: "keyEvents" | "firingCount" | "firingsHidden", count: number) => {
  const params = { count: count.toLocaleString(locale) };
  if (key === "firingCount") return t("alerts.incidents.v8.alerts.firingCount", params, count);
  return t(`alerts.incidents.v8.activity.${key}`, params, count);
};
const joined = (...parts: string[]) => raw(parts.join(" · "));
const dayCounts = ({ keyEvents, firings }: FeedDay) =>
  joined(counted("keyEvents", keyEvents), ...(firings ? [counted("firingCount", firings)] : []));
const foldText = ({ count, open, from, to }: FeedFold) => {
  if (open) return counted("firingCount", count);
  const span =
    timeOf(from) === timeOf(to)
      ? []
      : [t("alerts.incidents.v8.activity.timeSpan", { from: timeOf(from), to: timeOf(to) })];
  return joined(counted("firingsHidden", count), ...span);
};
const hiddenText = computed(() => {
  const { hidden } = feed.value;
  const params = { count: hidden.toLocaleString(locale) };
  return newestFirst.value
    ? t("alerts.incidents.v8.activity.olderHidden", params, hidden)
    : t("alerts.incidents.v8.activity.newerHidden", params, hidden);
});

const commentOpen = ref(false);
const updateOpen = ref(false);
const link = computed(() => {
  const { href } = router.resolve({
    name: "incidentDetail",
    params: { id: props.incident.id },
    query: { org_identifier: props.orgId },
  });
  return new URL(href, window.location.origin).toString();
});
</script>
