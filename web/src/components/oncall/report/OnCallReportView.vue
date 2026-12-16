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

<!-- The agent writes its conclusion last; a responder reads it first, so the answer leads. -->

<template>
  <div
    class="xl:grid xl:grid-cols-[minmax(0,1fr)_8rem] xl:gap-10"
    data-test="oncall-report-structured"
  >
    <div class="flex max-w-[44rem] min-w-0 flex-col">
      <section
        :ref="(el) => setSection('answer', el)"
        class="flex flex-col gap-3"
        data-test="oncall-report-answer"
      >
        <OnCallReportMarkdown
          tight
          :source="report.causeLead"
          class="text-text-heading leading-snug font-semibold"
          :class="report.causeLead.length > 160 ? 'text-sm' : 'text-base'"
          data-test="oncall-report-cause"
        />
        <div
          v-if="hasFacts"
          class="text-text-secondary flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
          data-test="oncall-report-facts"
        >
          <span v-if="facts.status" class="inline-flex">
            <OBadge
              :variant="facts.status === 'ongoing' ? 'warning-soft' : 'success-soft'"
              size="sm"
              dot
              data-test="oncall-report-status"
            >
              {{
                facts.status === "ongoing"
                  ? t("oncall.reportOngoingWhenWritten")
                  : t("oncall.reportResolvedWhenWritten")
              }}
            </OBadge>
            <OTooltip :content="t('oncall.reportStatusWhenWritten')" />
          </span>
          <template v-for="(fact, i) in factText" :key="i">
            <span v-if="i > 0" aria-hidden="true">·</span>
            <OTruncatedText class="max-w-[18rem]">{{ raw(fact) }}</OTruncatedText>
          </template>
          <OBadge v-if="facts.dataLoss" variant="error-soft" size="sm">{{
            t("oncall.reportDataLoss")
          }}</OBadge>
          <OBadge v-if="facts.slaBreach" variant="error-soft" size="sm">{{
            t("oncall.reportSlaBreach")
          }}</OBadge>
        </div>
      </section>

      <!-- On a phone the actions move up beside the answer, so both fit the first screen. -->
      <OnCallReportMarkdown
        v-if="report.causeRest"
        :source="report.causeRest"
        class="text-text-body max-sm:border-border-default order-1 mt-3 text-sm max-sm:order-3 max-sm:mt-6 max-sm:border-t max-sm:pt-6"
      />
      <dl
        v-if="report.impact"
        class="text-text-body order-2 mt-3 flex gap-x-3 text-sm max-sm:order-1 max-sm:flex-col"
      >
        <dt class="text-text-secondary w-22 shrink-0 max-sm:w-auto max-sm:text-xs">
          {{ t("oncall.reportImpact") }}
        </dt>
        <dd class="min-w-0 flex-1"><OnCallReportMarkdown tight :source="report.impact" /></dd>
      </dl>
      <dl
        v-if="report.resolution"
        class="text-text-body order-3 mt-3 flex gap-x-3 text-sm max-sm:order-4 max-sm:flex-col"
        :class="{
          'max-sm:border-border-default max-sm:mt-6 max-sm:border-t max-sm:pt-6': !report.causeRest,
        }"
      >
        <dt class="text-text-secondary w-22 shrink-0 max-sm:w-auto max-sm:text-xs">
          {{ t("oncall.reportResolution") }}
        </dt>
        <dd class="min-w-0 flex-1"><OnCallReportMarkdown tight :source="report.resolution" /></dd>
      </dl>

      <section
        v-if="report.immediate.length || report.future.length"
        :ref="(el) => setSection('actions', el)"
        class="border-border-default order-4 mt-6 flex scroll-mt-4 flex-col gap-3 border-t pt-6 max-sm:order-2"
        data-test="oncall-report-actions"
      >
        <OText variant="body-strong" as="h3">{{ t("oncall.reportDoNow") }}</OText>
        <ol v-if="report.immediate.length" class="flex flex-col gap-3">
          <li v-for="(step, i) in report.immediate" :key="i" class="flex gap-3">
            <span
              class="bg-icon-chip-primary-bg text-icon-chip-primary-text mt-px flex size-5 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums"
              aria-hidden="true"
              >{{ i + 1 }}</span
            >
            <OnCallReportMarkdown :source="step" class="text-text-body min-w-0 text-sm" />
          </li>
        </ol>
        <OCollapsible v-if="report.future.length" trigger-class="-mx-2 !w-[calc(100%+1rem)]">
          <template #trigger="{ open }">
            <span class="text-text-secondary flex flex-1 items-center gap-1 text-sm">
              {{ t("oncall.reportLater") }}
              <span class="tabular-nums">{{ report.future.length }}</span>
              <OIcon
                name="chevron-right"
                size="sm"
                class="transition-transform duration-200"
                :class="open ? 'rotate-90' : ''"
              />
            </span>
          </template>
          <ul class="text-text-body flex list-disc flex-col gap-2 ps-5 pt-1 text-sm">
            <li v-for="(step, i) in report.future" :key="i">
              <OnCallReportMarkdown :source="step" />
            </li>
          </ul>
        </OCollapsible>
      </section>

      <section
        v-if="report.timeline.length"
        :ref="(el) => setSection('timeline', el)"
        class="border-border-default order-5 mt-6 flex scroll-mt-4 flex-col gap-3 border-t pt-6"
        data-test="oncall-report-timeline"
      >
        <div class="flex items-baseline gap-2">
          <OText variant="body-strong" as="h3">{{ t("oncall.timeline") }}</OText>
          <OText v-if="report.timeZone" variant="meta">{{ raw(report.timeZone) }}</OText>
        </div>
        <OnCallReportTimeline :events="report.timeline" />
      </section>

      <section
        v-if="findings.length || quiet.length"
        :ref="(el) => setSection('evidence', el)"
        class="border-border-default order-5 mt-6 flex scroll-mt-4 flex-col gap-3 border-t pt-6"
        data-test="oncall-report-evidence"
      >
        <OText variant="body-strong" as="h3">{{ t("oncall.reportEvidence") }}</OText>
        <div v-if="findings.length" class="flex flex-col gap-5">
          <div v-for="(item, i) in findings" :key="i" class="flex flex-col gap-1">
            <OText v-if="item.title" variant="label" as="h4">{{ evidenceLabel(item) }}</OText>
            <OnCallReportMarkdown :source="item.body" class="text-text-body text-sm" />
          </div>
        </div>
        <OCollapsible
          v-if="quiet.length"
          trigger-class="-mx-2 !w-[calc(100%+1rem)]"
          data-test="oncall-report-evidence-quiet"
        >
          <template #trigger="{ open }">
            <span class="text-text-secondary flex min-w-0 flex-1 items-center gap-1 text-xs">
              <span class="min-w-0">{{ quietSummary }}</span>
              <OIcon
                name="chevron-right"
                size="sm"
                class="shrink-0 transition-transform duration-200"
                :class="open ? 'rotate-90' : ''"
              />
            </span>
          </template>
          <dl class="grid grid-cols-[7rem_minmax(0,1fr)] gap-x-3 gap-y-2 pt-1 text-xs">
            <template v-for="(item, i) in quiet" :key="i">
              <dt class="text-text-secondary">{{ evidenceLabel(item) }}</dt>
              <dd><OnCallReportMarkdown :source="item.body" class="text-text-body" /></dd>
            </template>
          </dl>
        </OCollapsible>
      </section>

      <section
        v-for="(extra, i) in report.extra"
        :key="i"
        class="border-border-default order-5 mt-6 flex scroll-mt-4 flex-col gap-3 border-t pt-6"
        data-test="oncall-report-extra"
      >
        <OText v-if="extra.title" variant="body-strong" as="h3">{{ raw(extra.title) }}</OText>
        <OnCallReportMarkdown :source="extra.body" class="text-text-body text-sm" />
      </section>

      <section
        v-if="tables.length"
        :ref="(el) => setSection('details', el)"
        class="border-border-default order-5 mt-6 flex scroll-mt-4 flex-col gap-3 gap-6! border-t pt-6"
        data-test="oncall-report-details"
      >
        <div v-for="(table, i) in tables" :key="i" class="flex flex-col gap-2">
          <OText variant="body-strong" as="h3">{{ table.title }}</OText>
          <table class="w-full table-fixed text-sm wrap-anywhere">
            <tbody>
              <tr
                v-for="(field, j) in table.fields"
                :key="j"
                class="border-border-default not-first:border-t"
              >
                <th
                  scope="row"
                  class="text-text-secondary w-40 py-2 pe-4 text-start align-top font-normal max-sm:w-26 max-sm:pe-3"
                >
                  {{ raw(field.key) }}
                </th>
                <td class="py-2 align-top">
                  <OnCallReportMarkdown tight :source="field.value" class="text-text-body" />
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>

    <nav
      class="hidden xl:block"
      :aria-label="t('oncall.reportSections')"
      data-test="oncall-report-index"
    >
      <ul class="border-border-default sticky top-4 flex flex-col gap-0.5 border-s">
        <li v-for="entry in index" :key="entry.id">
          <button
            type="button"
            class="-ms-px block w-full border-s-2 py-1 ps-3 text-start text-xs transition-colors"
            :class="
              active === entry.id
                ? 'border-accent text-text-heading font-medium'
                : 'text-text-secondary hover:text-text-heading border-transparent'
            "
            :aria-current="active === entry.id ? 'location' : undefined"
            :data-test="`oncall-report-index-${entry.id}`"
            @click="jump(entry.id)"
          >
            {{ entry.label }}
          </button>
        </li>
      </ul>
    </nav>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, type ComponentPublicInstance } from "vue";

import OBadge from "@/lib/core/Badge/OBadge.vue";
import OCollapsible from "@/lib/core/Collapsible/OCollapsible.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OnCallReportMarkdown from "@/components/oncall/report/OnCallReportMarkdown.vue";
import OnCallReportTimeline from "@/components/oncall/report/OnCallReportTimeline.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import {
  reportFacts,
  type ParsedReport,
  type ReportEvidence,
  type ReportField,
} from "@/utils/oncall/reportSections";

type SectionId = "answer" | "actions" | "timeline" | "evidence" | "details";

const props = defineProps<{ report: ParsedReport }>();

const { t } = useI18nTyped();

const facts = computed(() => reportFacts(props.report));

const factText = computed(() =>
  [facts.value.duration, facts.value.recurrence, facts.value.services].filter(
    (fact): fact is string => !!fact,
  ),
);

const hasFacts = computed(
  () =>
    !!facts.value.status ||
    factText.value.length > 0 ||
    facts.value.dataLoss ||
    facts.value.slaBreach,
);

const evidenceLabel = (item: ReportEvidence): I18nText =>
  item.kind ? t(`oncall.reportEvidence_${item.kind}`) : raw(item.title);

// Contributing factors is the agent's own synthesis of the findings, so it leads them.
const findings = computed<ReportEvidence[]>(() => {
  const real = props.report.evidence.filter((e) => !e.empty);
  return [...real.filter((e) => e.kind === "factors"), ...real.filter((e) => e.kind !== "factors")];
});

const quiet = computed(() => props.report.evidence.filter((e) => e.empty));

const quietSummary = computed<I18nText>(() => {
  const names = (kind: "skipped" | "none") =>
    quiet.value
      .filter((e) => e.empty === kind)
      .map(evidenceLabel)
      .join(", ");
  const skipped = names("skipped");
  const none = names("none");
  return raw(
    [
      skipped ? t("oncall.reportSkipped", { names: raw(skipped) }) : "",
      none ? t("oncall.reportNoneFound", { names: raw(none) }) : "",
    ]
      .filter(Boolean)
      .join(" · "),
  );
});

// The agent's tables stay complete at the end: readers scan them as the reference record.
const tables = computed<{ title: I18nText; fields: ReportField[] }[]>(() =>
  [
    { title: t("oncall.reportSubjectSummary"), fields: props.report.summary },
    { title: t("oncall.reportImpactAssessment"), fields: props.report.impactFields },
  ].filter((table) => table.fields.length > 0),
);

const index = computed(() => {
  const entries: { id: SectionId; label: I18nText; show: boolean }[] = [
    { id: "answer", label: t("oncall.reportAnswer"), show: true },
    {
      id: "actions",
      label: t("oncall.reportDoNow"),
      show: !!(props.report.immediate.length || props.report.future.length),
    },
    { id: "timeline", label: t("oncall.timeline"), show: props.report.timeline.length > 0 },
    {
      id: "evidence",
      label: t("oncall.reportEvidence"),
      show: findings.value.length + quiet.value.length > 0,
    },
    { id: "details", label: t("oncall.reportDetails"), show: tables.value.length > 0 },
  ];
  return entries.filter((e) => e.show);
});

const sections = new Map<SectionId, HTMLElement>();
const active = ref<SectionId>("answer");

const setSection = (id: SectionId, el: Element | ComponentPublicInstance | null) => {
  if (el instanceof HTMLElement) sections.set(id, el);
  else sections.delete(id);
};

let lockedUntil = 0;

const jump = (id: SectionId) => {
  active.value = id;
  // Holds the clicked entry while the smooth scroll passes the sections above it.
  lockedUntil = Date.now() + 900;
  sections.get(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
};

// The page scrolls inside an ancestor, not the window, so scroll is caught in the capture phase.
const onScroll = (event: Event) => {
  if (Date.now() < lockedUntil) return;
  const scroller = event.target instanceof Element ? event.target : document.documentElement;
  if (![...sections.values()].some((el) => scroller.contains(el))) return;
  // A section becomes current once its top passes a band just below the scroller's top edge.
  const line = Math.max(scroller.getBoundingClientRect().top, 0) + 96;
  let current: SectionId = "answer";
  for (const entry of index.value) {
    const el = sections.get(entry.id);
    if (el && el.getBoundingClientRect().top <= line) current = entry.id;
  }
  // At the very bottom the last section cannot reach the band, so it wins outright.
  if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2) {
    current = index.value.at(-1)?.id ?? current;
  }
  active.value = current;
};

onMounted(() => document.addEventListener("scroll", onScroll, { capture: true, passive: true }));

onBeforeUnmount(() => document.removeEventListener("scroll", onScroll, { capture: true }));
</script>
