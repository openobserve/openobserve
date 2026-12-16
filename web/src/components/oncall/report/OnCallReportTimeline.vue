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
  <ol class="report-timeline grid grid-cols-[minmax(3.5rem,max-content)_0.75rem_minmax(0,1fr)]">
    <template v-for="(row, i) in rows" :key="i">
      <!-- A day row: the date sits in the time column and the rail runs past it, so times stay one line each. -->
      <li v-if="row.kind === 'day'" class="contents" data-test="oncall-report-timeline-day">
        <span class="text-text-secondary pe-3 pb-2 text-end text-xs font-medium">{{
          raw(row.label)
        }}</span>
        <span
          class="before:bg-timeline-line relative before:absolute before:inset-y-0 before:left-1/2 before:w-px before:-translate-x-1/2 before:content-['']"
          :class="{ 'before:hidden': !row.afterEvent }"
          aria-hidden="true"
        />
        <span />
      </li>
      <li v-else class="contents" :data-test="row.testId">
        <span
          class="pe-3 pb-4 text-end font-mono text-xs leading-5 whitespace-pre-line tabular-nums"
          :class="row.event.fires ? 'text-status-error-text font-semibold' : 'text-text-secondary'"
          >{{ raw(row.time) }}</span
        >
        <span
          class="before:bg-timeline-line relative flex justify-center before:absolute before:inset-y-0 before:left-1/2 before:w-px before:-translate-x-1/2 before:content-['']"
          :class="{
            'before:top-2.5': row.first,
            'before:bottom-auto before:h-2.5': row.last,
            'before:hidden': row.first && row.last,
          }"
          aria-hidden="true"
        >
          <span
            class="relative z-10 mt-1.5 rounded-full"
            :class="
              row.event.fires
                ? 'bg-timeline-dot-destructive ring-timeline-dot-destructive/25 size-2.5 ring-2'
                : 'bg-timeline-dot-muted size-2'
            "
          />
        </span>
        <OnCallReportMarkdown
          tight
          :source="row.event.text"
          class="ps-3 pb-4 text-sm leading-5"
          :class="row.event.fires ? 'text-text-heading font-medium' : 'text-text-body'"
        />
      </li>
    </template>
  </ol>
</template>

<script setup lang="ts">
import { computed } from "vue";

import OnCallReportMarkdown from "@/components/oncall/report/OnCallReportMarkdown.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import type { ReportTimelineEvent } from "@/utils/oncall/reportSections";

type Row =
  | { kind: "day"; label: string; afterEvent: boolean }
  | {
      kind: "event";
      event: ReportTimelineEvent;
      time: string;
      first: boolean;
      last: boolean;
      testId: string;
    };

const props = defineProps<{ events: ReportTimelineEvent[] }>();

const { locale } = useI18nTyped();

// "2026-11-17" or "11-17" as "Nov 17"; the agent writes UTC days, so the day is read as UTC too.
const dayLabel = (date: string): string => {
  const [year, month, day] = date.length === 5 ? ["2000", ...date.split("-")] : date.split("-");
  const at = Date.UTC(Number(year), Number(month) - 1, Number(day));
  return new Intl.DateTimeFormat(String(locale.value), {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(at);
};

// A day row only where the day changes, so a same-day incident shows none.
const rows = computed<Row[]>(() => {
  const days = new Set(props.events.map((e) => e.date).filter(Boolean));
  const out: Row[] = [];
  let previous: string | null = null;
  props.events.forEach((event, i) => {
    if (days.size > 1 && event.date !== null && event.date !== previous) {
      out.push({ kind: "day", label: dayLabel(event.date), afterEvent: i > 0 });
    }
    if (event.date) previous = event.date;
    out.push({
      kind: "event",
      event,
      // A range breaks after its arrow so the time column stays narrow; its end names a day only when it is another one.
      time: event.time
        .replace(/(\d{4}-\d{2}-\d{2})\s+/g, (_whole, day: string) =>
          day === event.date ? "" : `${dayLabel(day)} `,
        )
        .replace(/\s*(→|–)\s*/, " $1\n"),
      first: i === 0,
      last: i === props.events.length - 1,
      testId: event.fires ? "oncall-report-timeline-fires" : "oncall-report-timeline-event",
    });
  });
  return out;
});
</script>
