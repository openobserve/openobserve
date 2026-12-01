<template>
  <OInlineNotice
    v-if="stormCount > 1"
    :text="stormText"
    :action-label="t('alerts.incidents.list.reviewGrouping')"
    data-test="incident-storm-banner"
    action-data-test="incident-storm-review"
    wrap
    @action="reviewGrouping"
  />
  <ODialog
    v-model:open="reviewOpen"
    :title="t('alerts.incidents.list.reviewGrouping')"
    :sub-title="stormText"
    size="md"
    data-test="incident-storm-grouping"
  >
    <p class="text-text-secondary text-xs">{{ t("alerts.incidents.list.stormGroup") }}</p>
    <p v-if="readError" role="alert" class="text-text-secondary text-sm">
      {{ t("alerts.incidents.errorLoading") }}
    </p>
    <OSpinner v-else-if="readingPage && !currentPage" />
    <ul v-else class="divide-border-subtle mt-1 divide-y">
      <li v-for="row in rows" :key="row.id" class="flex flex-wrap items-center gap-2 py-2">
        <OTag type="incidentPriority" :value="row.severity" size="sm" />
        <RouterLink
          :to="{ name: 'incidentDetail', params: { id: row.id }, query: { org_identifier: org } }"
          class="text-text-heading font-medium hover:underline"
        >
          {{ row.title || incidentDisplayId(row) }}
        </RouterLink>
        <span class="text-text-secondary text-xs">{{
          row.group_values_display?.service ?? row.group_values?.service
        }}</span>
      </li>
    </ul>
    <ul
      v-if="suggestions.length"
      class="border-border-subtle mt-2 flex flex-col gap-2 border-t pt-3"
    >
      <li v-for="group in suggestions" :key="group[0].id" class="flex flex-wrap items-center gap-2">
        <span class="text-text-secondary text-xs">{{
          t("alerts.incidents.list.mergeSuggestion")
        }}</span>
        <span class="text-text-body text-sm">{{ group.map(incidentDisplayId).join(" · ") }}</span>
        <OButton variant="outline" size="xs" icon-left="merge" @click="suggestMerge(group)">
          {{ t("alerts.incidents.moves.merge") }}
        </OButton>
      </li>
    </ul>
    <template v-if="cursorTrail.length || currentPage?.next_cursor" #footer>
      <OButton
        variant="ghost"
        size="icon-sm"
        icon-left="chevron-left"
        :aria-label="t('components.pagination.previousPage')"
        :disabled="!cursorTrail.length || readingPage"
        @click="cursor = cursorTrail.pop()"
      />
      <OButton
        variant="ghost"
        size="icon-sm"
        icon-left="chevron-right"
        :aria-label="t('components.pagination.nextPage')"
        :disabled="!currentPage?.next_cursor || readingPage"
        @click="nextPage"
      />
    </template>
  </ODialog>
  <MergeDialog
    v-if="mergeCandidates.length"
    v-model:open="mergeOpen"
    :org="org"
    :incidents="mergeCandidates"
  />
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { useQueries, useQuery } from "@tanstack/vue-query";
import MergeDialog from "@/components/incidents/merge/MergeDialog.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import type { Incident, IncidentListParams } from "@/services/incidents";
import { incidentLinksQuery, incidentListQuery } from "@/services/incidents.queries";
import { useI18nTyped } from "@/types/i18n";
import { canMoveIncident, type MoveIncident } from "@/utils/incidents/incidentMoves";
import { incidentDisplayId } from "@/utils/incidents/incidentNumber";

const props = defineProps<{ org: string; now: number }>();
const { t } = useI18nTyped();
const reviewOpen = ref(false);
const reviewTime = ref<number>();
const cursor = ref<string>();
const cursorTrail = ref<(string | undefined)[]>([]);
const stormParams = computed<IncidentListParams>(() => {
  const end = reviewTime.value ?? props.now;
  return {
    phase: "not_recovering",
    startTime: (end - 10 * 60_000) * 1000,
    endTime: end * 1000,
    sort: "first_alert_at:desc",
    limit: 20,
  };
});
const storm = useQuery(() => ({
  ...incidentListQuery(props.org, stormParams.value),
  enabled: Boolean(props.org),
}));
const page = useQuery(() => ({
  ...incidentListQuery(props.org, { ...stormParams.value, cursor: cursor.value }),
  enabled: Boolean(props.org && reviewOpen.value && cursor.value),
}));
const stormCount = computed(() => storm.data.value?.total ?? 0);
const stormText = computed(() =>
  t("alerts.incidents.list.stormCount", { count: stormCount.value }),
);
const currentPage = computed(() => (cursor.value ? page.data.value : storm.data.value));
const readingPage = computed(() => (cursor.value ? page.isFetching.value : storm.isFetching.value));
const readError = computed(() => (cursor.value ? page.isError.value : storm.isError.value));
const rows = computed(() => currentPage.value?.incidents ?? []);
const candidates = computed(() => (reviewOpen.value ? rows.value.filter(canMoveIncident) : []));
const links = useQueries({
  queries: () => candidates.value.map((row) => incidentLinksQuery(props.org, row.id)),
});
defineExpose({
  refresh: () =>
    Promise.all([
      storm.refetch(),
      cursor.value ? page.refetch() : undefined,
      ...links.value.map((query) => query.refetch()),
    ]),
});
const suggestions = computed(() => {
  const byId = new Map(candidates.value.map((row) => [row.id, row]));
  const groups = new Map<string, Set<Incident>>();
  for (const query of links.value) {
    for (const link of query.data ?? []) {
      if (link.kind !== "duplicate" || (link.state !== "suggested" && link.state !== "confirmed"))
        continue;
      const first = byId.get(link.incident_id);
      const second = byId.get(link.related_incident_id);
      if (!first || !second) continue;
      const group = groups.get(first.id) ?? new Set([first]);
      for (const row of groups.get(second.id) ?? [second]) group.add(row);
      for (const row of group) groups.set(row.id, group);
    }
  }
  return [...new Set(groups.values())].map((group) =>
    [...group].sort((a, b) => a.first_alert_at - b.first_alert_at || a.id.localeCompare(b.id)),
  );
});

function reviewGrouping() {
  reviewTime.value = props.now;
  reviewOpen.value = true;
}
function nextPage() {
  const next = currentPage.value?.next_cursor;
  if (!next) return;
  cursorTrail.value.push(cursor.value);
  cursor.value = next;
}
watch(reviewOpen, (open) => {
  if (open) return;
  cursor.value = undefined;
  cursorTrail.value = [];
  reviewTime.value = undefined;
});

const mergeOpen = ref(false);
const mergeCandidates = ref<MoveIncident[]>([]);
function suggestMerge(group: Incident[]) {
  mergeCandidates.value = group.map((row) => ({
    ...row,
    title: row.title || incidentDisplayId(row),
  }));
  mergeOpen.value = true;
}
watch(mergeOpen, (open) => {
  if (!open) mergeCandidates.value = [];
});
watch(
  () => props.org,
  () => {
    reviewOpen.value = false;
    mergeOpen.value = false;
  },
);
</script>
