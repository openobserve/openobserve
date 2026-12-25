<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version. -->

<template>
  <div class="flex h-full min-h-0 flex-col p-4" data-test="scorer-library">
    <!-- Code checks need no provider, so they list even while the judge catalog fails. -->
    <div class="flex min-h-0 flex-1 flex-col">
      <div class="mb-4 flex items-end gap-3">
        <div v-if="providers.length > 0" class="flex w-60 shrink-0 items-center gap-2">
          <label
            :for="providerSelectId"
            class="text-text-secondary text-xs font-semibold whitespace-nowrap"
            >{{ t("onlineEvals.scorer.providerLabel") }}</label
          >
          <OSelect
            :id="providerSelectId"
            :aria-label="t('onlineEvals.scorer.providerLabel')"
            v-model="selectedProviderId"
            :options="providerOptions"
            :placeholder="t('onlineEvals.scorer.providerPlaceholder')"
            size="md"
            class="w-full"
            data-test="scorer-library-provider-select"
          />
        </div>
        <OSearchInput
          v-model="searchQuery"
          :placeholder="t('onlineEvals.scorerLibrary.searchPlaceholder')"
          clearable
          class="min-w-0 flex-1"
          data-test="scorer-library-search"
        />
      </div>

      <div
        class="border-border-default mb-3 flex items-center justify-between gap-3 border-b ps-4.25 pe-3 pb-2"
      >
        <label
          v-if="filteredEntries.length > 0"
          :for="selectAllId"
          class="text-text-body inline-flex cursor-pointer items-center gap-2 py-0.5 text-xs font-medium select-none"
          data-test="scorer-library-select-all"
        >
          <OCheckbox
            :id="selectAllId"
            :model-value="selectAllState"
            @update:model-value="toggleSelectAll"
          />
          <span>{{ selectAllState === true ? t("common.clearAll") : t("common.selectAll") }}</span>
        </label>
        <span class="text-text-secondary text-xs tabular-nums">{{ countLabel }}</span>
      </div>

      <div class="min-h-0 flex-1 overflow-y-auto">
        <template v-for="group in groupedEntries" :key="group.category">
          <h3
            v-if="group.category === firstCatalogCategory"
            class="text-text-secondary m-0 mt-6 text-xs font-semibold"
            data-test="scorer-library-judge-heading"
          >
            {{ t("codeScorer.libraryJudgeGroup") }}
          </h3>
          <section
            class="mt-4 first:mt-0"
            :data-test="`scorer-library-section-${group.category === CODE_GROUP ? 'code' : group.category}`"
          >
            <h4
              class="text-text-heading m-0 mb-1.5 flex items-baseline gap-1.5 text-xs font-bold tracking-[0.04em] uppercase"
            >
              <span>{{
                group.category === CODE_GROUP ? t("codeScorer.libraryGroup") : group.category
              }}</span>
              <span class="text-text-secondary font-medium">({{ group.entries.length }})</span>
              <span
                v-if="group.category === CODE_GROUP"
                class="text-text-secondary ms-auto font-medium tracking-normal normal-case"
                >{{ t("codeScorer.libraryGroupNote") }}</span
              >
            </h4>
            <ul class="rounded-default border-border-default flex flex-col border">
              <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions, vuejs-accessibility/click-events-have-key-events -- the row click is a mouse shortcut; the checkbox inside is the keyboard control -->
              <li
                v-for="entry in group.entries"
                :key="entry.name"
                class="flex cursor-pointer items-center gap-2 px-3 py-2 transition-colors duration-200"
                :class="[isSelected(entry.name) ? 'bg-accent/6' : 'hover:bg-table-row-hover-bg']"
                :data-test="`scorer-library-item-${entry.name}`"
                @click="toggle(entry)"
              >
                <div class="shrink-0 pe-2">
                  <OCheckbox
                    :aria-label="raw(entry.displayName)"
                    :model-value="isSelected(entry.name)"
                    @update:model-value="toggle(entry)"
                    @click.stop
                  />
                </div>
                <div class="flex min-w-0 flex-1 flex-col">
                  <span
                    class="text-sm"
                    :class="
                      isSelected(entry.name) ? 'text-text-heading font-semibold' : 'font-medium'
                    "
                    >{{ entry.displayName }}</span
                  >
                  <span v-if="entry.description" class="text-text-secondary block text-xs">
                    {{ entry.description }}
                  </span>
                </div>
              </li>
            </ul>
          </section>
        </template>

        <div
          v-if="isLoadingCatalog"
          class="flex flex-col items-center justify-center p-8"
          data-test="scorer-library-loading"
        >
          <OSpinner size="lg" />
        </div>

        <OEmptyState
          v-else-if="loadError"
          size="block"
          illustration="broken-panel"
          variant="error"
          data-test="scorer-library-error"
          :title="raw(loadError)"
          :actions="[{ id: 'retry', icon: 'refresh', titleKey: 'common.retry' }]"
          @action="loadCatalog"
        />

        <OEmptyState
          v-else-if="providers.length === 0"
          size="block"
          illustration="connect"
          data-test="scorer-library-no-providers"
          :title="t('onlineEvals.scorerLibrary.noProvidersMessage')"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import {
  saveScoreConfigMutation,
  saveScorerMutation,
  scoreConfigsQuery,
} from "@/services/online-evals.service.queries";
import { useMutation } from "@tanstack/vue-query";
import { queryClient } from "@/composables/query/queryClient";
import { computed, onMounted, ref, useId, watch } from "vue";
import { useI18nTyped, raw } from "@/types/i18n";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { type Provider, type ScoreConfig } from "@/services/online-evals.service";
import {
  fetchOnlineEvalsCatalog,
  type CatalogScoreConfig,
  type CatalogScorer,
} from "@/services/online-evals-catalog.service";
import { entityId } from "./utils/evalEntity";
import { showError } from "./utils/evalFormat";
import { CODE_SCORER_STARTERS } from "./utils/codeScorerStarters";

/** Group key for the starter checks; never a catalog category. */
const CODE_GROUP = "__code__";

const { t } = useI18nTyped();
const providerSelectId = useId();
const selectAllId = useId();

const props = defineProps<{
  orgId: string;
  scoreConfigs: ScoreConfig[];
  scorers: Array<{ name: string }>;
  providers: Provider[];
}>();

const emit = defineEmits<{
  (e: "update:selected-count", value: number): void;
  (e: "imported"): void;
}>();

const saveScorer = useMutation(() => saveScorerMutation(props.orgId));
const saveScoreConfig = useMutation(() => saveScoreConfigMutation(props.orgId));

const isLoadingCatalog = ref(false);
const loadError = ref("");
const scoreConfigEntries = ref<CatalogScoreConfig[]>([]);
const scorerEntries = ref<CatalogScorer[]>([]);
const selectedNames = ref<Set<string>>(new Set());
const searchQuery = ref("");
const isImporting = ref(false);
const selectedProviderId = ref("");

const providerOptions = computed(() =>
  props.providers.map((p) => ({ label: raw(p.name), value: p.id })),
);

onMounted(loadCatalog);

// Default the provider once the catalog loads (or props change).
watch(
  () => props.providers,
  (rows) => {
    if (!selectedProviderId.value && rows.length > 0) {
      selectedProviderId.value = rows[0].id;
    }
  },
  { immediate: true },
);

async function loadCatalog() {
  isLoadingCatalog.value = true;
  loadError.value = "";
  try {
    const catalog = await fetchOnlineEvalsCatalog();
    scoreConfigEntries.value = catalog.scoreConfigs.filter((e) => e.level === "span");
    scorerEntries.value = catalog.scorers.filter((e) => e.level === "span");
  } catch (err: any) {
    loadError.value = err?.message || t("onlineEvals.failedToLoadCatalog");
  } finally {
    isLoadingCatalog.value = false;
  }
}

const codeEntries = computed<CatalogScorer[]>(() =>
  CODE_SCORER_STARTERS.map((starter) => ({
    name: starter.key,
    displayName: t(`codeScorer.starters.${starter.key}.title`),
    description: t(`codeScorer.starters.${starter.key}.description`),
    category: CODE_GROUP,
    level: "span",
    requiredScoreConfigName: starter.key,
    scorer: { type: "code", template: starter.source, params: {} },
  })),
);

// Judges need a provider to run on, so without one only the code checks list.
const allEntries = computed(() => [
  ...codeEntries.value,
  ...(props.providers.length > 0 ? scorerEntries.value : []),
]);

const filteredEntries = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return allEntries.value;
  return allEntries.value.filter(
    (e) =>
      e.displayName.toLowerCase().includes(q) ||
      e.name.toLowerCase().includes(q) ||
      (e.description ?? "").toLowerCase().includes(q),
  );
});

const groupedEntries = computed(() => {
  const buckets = new Map<string, CatalogScorer[]>();
  for (const entry of filteredEntries.value) {
    const list = buckets.get(entry.category) ?? [];
    list.push(entry);
    buckets.set(entry.category, list);
  }
  return Array.from(buckets.entries()).map(([category, entries]) => ({ category, entries }));
});

const firstCatalogCategory = computed(
  () => groupedEntries.value.find((group) => group.category !== CODE_GROUP)?.category,
);

const allVisibleSelected = computed(() => {
  const visible = filteredEntries.value;
  if (visible.length === 0) return false;
  return visible.every((e) => selectedNames.value.has(e.name));
});

/** Three states, not two. With a plain boolean a part-selected list renders as
 *  an EMPTY box, which reads as "nothing is selected" — and the next click then
 *  looks like it selected everything from scratch rather than extending. */
const selectAllState = computed<boolean | "indeterminate">(() => {
  if (allVisibleSelected.value) return true;
  return filteredEntries.value.some((e) => selectedNames.value.has(e.name))
    ? "indeterminate"
    : false;
});

/** The count is the only place a selection is visible while the list is
 *  scrolled past the checked rows. */
const countLabel = computed(() => {
  const selected = filteredEntries.value.filter((e) => selectedNames.value.has(e.name)).length;
  if (selected === 0) {
    return t("onlineEvals.scorerLibrary.scorerCountSuffix", {
      count: filteredEntries.value.length,
    });
  }
  return t("onlineEvals.scorerLibrary.selectedOfTotal", {
    selected,
    total: filteredEntries.value.length,
  });
});

function isSelected(name: string) {
  return selectedNames.value.has(name);
}

function toggle(entry: CatalogScorer) {
  const next = new Set(selectedNames.value);
  if (next.has(entry.name)) next.delete(entry.name);
  else next.add(entry.name);
  selectedNames.value = next;
}

function toggleSelectAll() {
  const next = new Set(selectedNames.value);
  if (allVisibleSelected.value) {
    for (const e of filteredEntries.value) next.delete(e.name);
  } else {
    for (const e of filteredEntries.value) next.add(e.name);
  }
  selectedNames.value = next;
}

watch(selectedNames, (val) => emit("update:selected-count", val.size), {
  deep: true,
  immediate: true,
});

async function importSelected() {
  if (isImporting.value || selectedNames.value.size === 0) return;
  const selected = allEntries.value.filter((e) => selectedNames.value.has(e.name));
  if (!selectedProviderId.value && selected.some((e) => e.scorer.type !== "code")) {
    toast({
      variant: "warning",
      message: t("toastMessages.onlineEvals.selectAProviderBeforeImportingScorers"),
    });
    return;
  }
  isImporting.value = true;

  let successCount = 0;
  let skipCount = 0;
  let failCount = 0;

  for (const entry of selected) {
    try {
      const scoreConfig = await resolveRequiredScoreConfig(entry);
      await saveScorer.mutateAsync({ payload: scorerPayload(entry, entityId(scoreConfig)) });
      successCount++;
    } catch (err: any) {
      if (err?.response?.status === 409) {
        skipCount++;
        continue;
      }
      failCount++;
      if (failCount === 1) showError(err, t("onlineEvals.failedToImportScorer"));
    }
  }

  isImporting.value = false;
  selectedNames.value = new Set();
  emit("imported");

  if (successCount > 0 || skipCount > 0) {
    // Each clause is a whole translated phrase; only the list separator is
    // assembled here, never a sentence built from translated fragments.
    const parts: string[] = [];
    if (successCount) parts.push(t("onlineEvals.import.summaryImported", { count: successCount }));
    if (skipCount) parts.push(t("onlineEvals.import.summarySkipped", { count: skipCount }));
    if (failCount) parts.push(t("onlineEvals.import.summaryFailed", { count: failCount }));
    toast({
      variant: failCount > 0 && successCount === 0 ? "error" : "success",
      message: raw(parts.join(" · ")),
    });
  }
}

// Match the existing OnlineEvalsCatalog logic: if the scorer references a
// score config that doesn't exist locally, create it from the catalog first.
async function resolveRequiredScoreConfig(entry: CatalogScorer): Promise<ScoreConfig> {
  const name = entry.requiredScoreConfigName;
  const existing = findScoreConfigByName(name);
  if (existing) return existing;

  try {
    return await saveScoreConfig.mutateAsync({ payload: requiredScoreConfigPayload(entry) });
  } catch (err: any) {
    if (err?.response?.status === 409) {
      const options = scoreConfigsQuery(props.orgId);
      await queryClient.invalidateQueries({
        queryKey: options.queryKey,
        exact: true,
        refetchType: "none",
      });
      const refreshed = await queryClient.fetchQuery(options);
      const found = refreshed.find((row: any) => row.name === name);
      if (found) return found;
    }
    throw err;
  }
}

function findScoreConfigByName(name: string): ScoreConfig | null {
  return props.scoreConfigs.find((row) => row.name === name) ?? null;
}

function requiredScoreConfigPayload(entry: CatalogScorer) {
  if (entry.scorer.type === "code") {
    // A check passes or fails, so it gets a Boolean config, healthy when true.
    return {
      name: entry.requiredScoreConfigName,
      description: entry.description,
      dataType: "boolean",
      healthyThreshold: { healthy_value: true },
    };
  }
  const name = entry.requiredScoreConfigName;
  const catalogEntry = scoreConfigEntries.value.find((e) => e.name === name);
  if (!catalogEntry) throw new Error(t("onlineEvals.catalogScoreConfigNotFound", { name }));
  return scoreConfigPayload(catalogEntry);
}

function scoreConfigPayload(entry: CatalogScoreConfig) {
  const payload: Record<string, any> = { name: entry.name, dataType: entry.dataType };
  if (entry.description) payload.description = entry.description;
  if (entry.numericRange !== undefined) payload.numericRange = entry.numericRange;
  if (entry.categories !== undefined) payload.categories = entry.categories;
  return payload;
}

function scorerPayload(entry: CatalogScorer, scoreConfigId: string) {
  const base = {
    type: entry.scorer.type,
    producesScoreConfigId: scoreConfigId,
    template: entry.scorer.template,
  };
  return {
    name: entry.name,
    description: entry.description,
    // A Code scorer takes no params, and the backend refuses unknown fields.
    scorer:
      entry.scorer.type === "code"
        ? base
        : { ...base, params: { ...entry.scorer.params, provider_id: selectedProviderId.value } },
  };
}

defineExpose({ importSelected });
</script>
