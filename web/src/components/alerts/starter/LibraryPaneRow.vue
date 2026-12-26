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
  <!-- eslint-disable-next-line vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/no-static-element-interactions -- the title button inside does the same from the keyboard; the row click is a mouse shortcut -->
  <div
    role="listitem"
    class="flex cursor-pointer items-start gap-2"
    :class="
      compact
        ? 'border-table-row-divider hover:bg-table-row-hover-bg border-b px-2 py-1.5'
        : [
            'rounded-default border px-2.5 py-2',
            selected
              ? 'border-accent ring-accent/40 ring-2'
              : 'in-data-pointer-moved:hover:bg-surface-subtle border-transparent',
          ]
    "
    :data-entry-id="entry.id"
    :data-test="`alert-starter-library-row-${entry.id}`"
    @click="activate"
  >
    <OCheckbox
      v-if="!pickOnly"
      size="sm"
      class="mt-0.5 shrink-0"
      :model-value="selected"
      :aria-label="t('alert_library.selectAlert', { title: entry.title })"
      :data-test="`alert-starter-library-row-select-${entry.id}`"
      @click.stop
      @update:model-value="emit('update:selected', $event === true)"
    />
    <div class="min-w-0 flex-1">
      <div class="flex items-start gap-2">
        <button
          type="button"
          class="text-text-heading focus-visible:ring-accent/40 rounded-default min-w-0 flex-1 cursor-pointer text-left text-sm leading-snug font-medium outline-none focus-visible:ring-2"
          :data-test="`alert-starter-library-row-open-${entry.id}`"
          @click.stop="activate"
        >
          {{ entry.title }}
        </button>
        <OTag
          v-if="!compact"
          type="severity"
          :value="severityBadgeValue(entry.severity)"
          :label="severityLabel(t, entry.severity)"
          class="shrink-0"
        />
        <span
          v-else
          class="text-text-secondary flex shrink-0 items-center gap-1 text-xs"
          :data-test="`alert-starter-library-row-severity-${entry.id}`"
        >
          <span
            class="size-1.5 shrink-0 rounded-full"
            :class="SEVERITY_DOT[entry.severity] ?? 'bg-text-secondary'"
            aria-hidden="true"
          />
          {{ severityLabel(t, entry.severity) }}
        </span>
      </div>
      <div
        class="text-text-secondary mt-0.5 flex min-w-0 items-center gap-x-2 text-xs"
        :class="compact ? '' : 'flex-wrap gap-y-1'"
      >
        <span
          v-if="compact"
          class="min-w-0 flex-1 truncate"
          :title="compactLine"
          :data-test="`alert-starter-library-row-when-${entry.id}`"
          ><span v-if="summary" class="text-text-body font-mono">{{ entry.stream }}</span
          >{{ compactTail }}</span
        >
        <template v-else>
          <OTag variant="default-soft" size="xs" :label="queryLabel" />
          <span class="text-text-body font-mono break-all">{{ entry.stream }}</span>
          <span v-if="streamTypeText">{{ streamTypeText }}</span>
          <template v-if="summary">
            <span v-if="summary.per.length">{{ perText }}</span>
            <span class="text-text-body">{{ summary.condition }}</span>
          </template>
          <OSkeleton
            v-else-if="summaryPending"
            animation="none"
            class="h-3 w-24"
            :aria-label="t('alertStarter.library.loading')"
          />
        </template>
        <template v-if="own.length">
          <!-- Plain text and a link keep the line one text-height tall when this lands late. -->
          <span class="text-text-body" :data-test="`alert-starter-library-row-own-${entry.id}`">{{
            t("alertStarter.library.youHave", { count: own.length }, own.length)
          }}</span>
          <ODropdown>
            <template #trigger>
              <OButton
                variant="link"
                size="xs"
                :data-test="`alert-starter-library-row-own-open-${entry.id}`"
                @click.stop
              >
                {{ t("alertStarter.library.openOwn") }}
              </OButton>
            </template>
            <ODropdownItem
              v-for="alert in own"
              :key="alert.alert_id"
              :data-test="`alert-starter-library-row-own-item-${alert.alert_id}`"
              @select="emit('open-existing', alert.alert_id)"
            >
              {{ alert.name }}
            </ODropdownItem>
          </ODropdown>
        </template>
        <OSkeleton
          v-else-if="!compact && verdict === 'pending'"
          animation="none"
          class="h-3 w-32"
          :aria-label="t('alertStarter.library.loading')"
        />
        <span
          v-else-if="!compact && verdictLine"
          :class="DAY_VERDICT_TONE_CLASS[verdictLine.tone]"
          :data-test="`alert-starter-library-row-verdict-${entry.id}`"
          >{{ verdictLine.text }}</span
        >
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";

import {
  queryTypeLabel,
  severityBadgeValue,
  severityLabel,
} from "@/components/alertLibrary/libraryFacets";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import type { AlertLibraryEntry } from "@/types/alertLibrary";
import { useI18nTyped, type I18nKey } from "@/types/i18n";
import { joinList } from "@/utils/alerts/alertCopy";
import type { AlreadySetUp } from "@/utils/alerts/librarySuggest.types";
import {
  DAY_VERDICT_TONE_CLASS,
  dayVerdictLine,
  type DayVerdict,
} from "@/utils/alerts/alertTestRun";

const props = defineProps<{
  entry: AlertLibraryEntry;
  selected: boolean;
  /** False for an alert the form cannot open prefilled: a click ticks it instead. */
  openable: boolean;
  summary: { per: string[]; condition: string } | null;
  summaryPending: boolean;
  /** `null`: no dry run for this row, so nothing is said. */
  verdict: DayVerdict | "pending" | null;
  own: AlreadySetUp[];
  /** No tick box: the host only takes one alert, by click. */
  pickOnly?: boolean;
  /** Two-line row for the drawer: title, then "subject condition · verdict". */
  compact?: boolean;
}>();

const emit = defineEmits<{
  (e: "open"): void;
  (e: "update:selected", value: boolean): void;
  (e: "open-existing", alertId: string): void;
}>();

const { t } = useI18nTyped();

const STREAM_TYPE_LABEL: Record<string, I18nKey> = {
  logs: "common.logs",
  metrics: "common.metrics",
  traces: "common.traces",
};

const SEVERITY_DOT: Record<string, string> = {
  critical: "bg-status-error-text",
  warning: "bg-status-warning-text",
  info: "bg-status-info-text",
};

const activate = () => {
  if (props.openable) emit("open");
  else emit("update:selected", !props.selected);
};

const queryLabel = computed(() =>
  props.entry.query_type === "promql" || props.entry.query_type === "sql"
    ? queryTypeLabel(props.entry.query_type)
    : t("alertStarter.library.queryFilters"),
);

const streamTypeText = computed(() =>
  Object.hasOwn(STREAM_TYPE_LABEL, props.entry.stream_type)
    ? t(STREAM_TYPE_LABEL[props.entry.stream_type])
    : null,
);

const perText = computed(() =>
  t("alertStarter.library.per", { labels: joinList(props.summary?.per ?? []) }),
);

// "{subject} {condition} per {labels} · verdict"; the subject is its own span in the template.
const compactTail = computed(() => {
  const when = props.summary
    ? [props.summary.condition, props.summary.per.length ? perText.value : ""]
        .filter(Boolean)
        .join(" ")
    : "";
  const parts = [when ? ` ${when}` : "", verdictLine.value?.text ?? ""].filter(Boolean);
  return parts.join(" · ");
});
const compactLine = computed(() =>
  props.summary ? `${props.entry.stream}${compactTail.value}` : compactTail.value,
);

// A row whose day had no data or couldn't run says nothing; the review before adding says why.
const verdictLine = computed(() => {
  const verdict = props.verdict;
  if (!verdict || verdict === "pending") return null;
  if (verdict.state !== "fired" && verdict.state !== "quiet") return null;
  return dayVerdictLine(verdict, t);
});
</script>
