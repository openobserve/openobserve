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
  <RcaEvidenceList
    :evidence="summary.evidence"
    :unverified="summary.unverified"
    :hypotheses="summary.hypotheses"
    :org="org"
  >
    <template #overview>
      <div class="flex flex-col gap-2.5">
        <div class="flex flex-wrap items-center gap-2">
          <h3 class="text-text-heading text-compact font-semibold">{{ filterLabel }}</h3>
          <RespondSegments v-model="filter" :label="filterLabel" :options="options" />
          <span class="text-text-secondary ms-auto text-xs">{{
            t("alerts.incidents.investigate.capturedNote")
          }}</span>
        </div>
        <InvestigateEvidenceCard
          v-for="{ entry, citation } in visibleEntries"
          :key="entry.number"
          :entry="entry"
          :citation="citation"
          :org="org"
          :incident="incident"
          :timezone="timezone"
          :grade="gradeFor(citation?.evidence_id ?? entry.ids[0])"
          :can-grade="finished"
          :saving="saving"
          @inspect="emit('inspect', $event)"
          @grade="(id, grade) => emit('grade', id, grade)"
        />
        <InvestigateEvidenceCard
          v-for="item in visibleUnverified"
          :key="`${item.hypothesis_id}:${item.evidence_id}`"
          :inferred="item"
          :fallback-window="fallbackWindow"
          :org="org"
          :incident="incident"
          :timezone="timezone"
          :grade="gradeFor(item.evidence_id)"
          :can-grade="finished"
          :saving="saving"
          @inspect="emit('inspect', $event)"
          @grade="(id, grade) => emit('grade', id, grade)"
        />
        <p
          v-if="!visibleEntries.length && !visibleUnverified.length"
          class="text-text-secondary text-xs"
        >
          {{ t("alerts.incidents.rcaSummary.noEvidence") }}
        </p>
      </div>
    </template>
  </RcaEvidenceList>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import RcaEvidenceList from "@/components/alerts/rca/RcaEvidenceList.vue";
import type {
  RcaEvidenceVerdict,
  RcaRunFeedback,
  RcaRunSummary,
  RcaSummaryHypothesis,
} from "@/services/incidents";
import { useI18nTyped } from "@/types/i18n";
import RespondSegments from "../respond/RespondSegments.vue";
import InvestigateEvidenceCard from "./InvestigateEvidenceCard.vue";
import type { EvidenceWindow } from "./useEvidenceRerun";

const props = defineProps<{
  summary: RcaRunSummary;
  hypothesis?: RcaSummaryHypothesis;
  org: string;
  incident: string;
  timezone: string;
  fallbackWindow?: EvidenceWindow;
  feedback: RcaRunFeedback[];
  finished: boolean;
  saving: boolean;
}>();
const emit = defineEmits<{
  inspect: [id: string];
  grade: [id: string, grade: RcaEvidenceVerdict];
}>();
const { t } = useI18nTyped();
const filters = ["all", "supports", "contradicts"] as const;
const filter = ref<(typeof filters)[number]>("all");
watch(
  () => props.hypothesis?.id,
  () => {
    filter.value = "all";
  },
);

const filterLabel = computed(() =>
  props.hypothesis
    ? t("alerts.incidents.investigate.evidenceFor", { id: props.hypothesis.id.toUpperCase() })
    : t("alerts.incidents.investigate.tabs.evidence"),
);
const entries = computed(() =>
  props.summary.evidence.flatMap((entry) => {
    const id = props.hypothesis?.id;
    const citation = id
      ? entry.citations.find((item) => item.hypothesis_id === id)
      : entry.citations[0];
    return !id || citation ? [{ entry, citation }] : [];
  }),
);
const unverified = computed(() =>
  props.summary.unverified.filter(
    (item) => !props.hypothesis || item.hypothesis_id === props.hypothesis.id,
  ),
);
const isSupport = (item: (typeof entries.value)[number]) => item.citation?.polarity === "supports";
const isContradiction = (item: (typeof entries.value)[number]) =>
  item.citation?.polarity === "contradicts" || item.citation?.polarity === "rules_out";
const counts = computed(() => ({
  all: entries.value.length + unverified.value.length,
  supports: entries.value.filter(isSupport).length,
  contradicts: entries.value.filter(isContradiction).length,
}));
const options = computed(() =>
  filters.map((value) => ({
    value,
    label: t(`alerts.incidents.investigate.filter.${value}`, { count: counts.value[value] }),
  })),
);
const visibleEntries = computed(() =>
  filter.value === "all"
    ? entries.value
    : entries.value.filter(filter.value === "supports" ? isSupport : isContradiction),
);
const visibleUnverified = computed(() => (filter.value === "all" ? unverified.value : []));
const gradeFor = (id: string | undefined) =>
  props.feedback.find(
    (row) => row.target_kind === "evidence" && row.target_id?.toLowerCase() === id?.toLowerCase(),
  )?.verdict;
</script>
