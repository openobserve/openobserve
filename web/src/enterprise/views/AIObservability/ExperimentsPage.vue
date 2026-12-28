<!-- Copyright 2026 OpenObserve Inc. -->

<template>
  <OPageLayout
    data-test="ai-experiments-page"
    :title="header?.title ?? t('aiObservability.nav.experiments')"
    :icon="header?.icon ?? 'science'"
    bleed
    :tabs-below="hasTabs"
  >
    <template v-if="hasTabs" #header-tabs><AiSectionTabs /></template>
    <template #actions>
      <OButton
        size="sm"
        variant="primary"
        data-test="ai-experiments-new-btn"
        :aria-label="
          experimentDrafts.hasNew
            ? t('common.editorDraft.newDot', { label: t('aiObservability.experiments.newButton') })
            : undefined
        "
        @click="openCreate('')"
      >
        {{ t("aiObservability.experiments.newButton") }}
        <EditorDraftDot
          v-if="experimentDrafts.hasNew"
          :saved-at="experimentDrafts.savedAt(null)"
          corner
          data-test="ai-experiments-new-draft-dot"
        />
      </OButton>
    </template>

    <div class="px-page-edge flex h-full min-h-0 flex-col py-4">
      <section class="min-h-0 min-w-0 flex-1 space-y-3 overflow-auto">
        <OEmptyState
          v-if="!loading && !experiments.length"
          size="hero"
          preset="no-experiments"
          data-test="ai-experiments-empty"
          @action="openCreate('')"
        />
        <ExperimentBrowser
          v-else
          :org-id="orgId"
          :loading="loading"
          :last-updated-at="lastUpdatedAt"
          :experiments="experiments"
          :datasets="datasets"
          cancellable
          shortcut-id="aiExperimentsRefresh"
          :refresh-count="shortcutRefreshes"
          @new="openCreate"
          @refresh="refresh(true)"
          @cancel="cancel"
          @select="openExperiment"
          @baseline-changed="onBaselineChanged"
          sync-url
        />
      </section>
    </div>
  </OPageLayout>
</template>

<script setup lang="ts">
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import AiSectionTabs from "@/enterprise/components/AIObservability/AiSectionTabs.vue";
import { useAiSectionTabs } from "@/enterprise/components/AIObservability/aiSectionTabs";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useStore } from "vuex";
import { raw, useI18nTyped } from "@/types/i18n";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ExperimentBrowser from "@/enterprise/components/AIObservability/ExperimentBrowser.vue";
import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";
import { useEditorDraftIds } from "@/composables/useEditorDraft";
import { toast } from "@/lib/feedback/Toast/useToast";
import type { LlmDataset } from "@/services/llm-datasets.service";
import { llmDatasetsQuery } from "@/services/llm-datasets.service.queries";
import type { LlmExperiment } from "@/services/llm-experiments.service";
import { experimentsListQuery } from "@/services/llm-experiments.queries";
import { experimentKeys } from "@/services/llm-experiments.querykeys";
import { queryClient } from "@/composables/query/queryClient";
import { aiExperimentCreateRoute, aiExperimentDetailRoute } from "./experimentRoutes";
import { useExperimentLivePoll } from "./experimentLivePoll";

defineOptions({ name: "AIExperimentsPage" });

const { t } = useI18nTyped();
const { hasTabs, header } = useAiSectionTabs();
const store = useStore();
const route = useRoute();
const router = useRouter();
const orgId = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");
const experiments = ref<LlmExperiment[]>([]);
const datasets = ref<LlmDataset[]>([]);
const loading = ref(false);
const lastUpdatedAt = ref<number | null>(null);
const experimentDrafts = useEditorDraftIds("experiment");

function onBaselineChanged(experiment: LlmExperiment, previousBaselineId: string | null) {
  experiments.value = experiments.value.map((row) => {
    if (row.id === experiment.id) return experiment;
    if (previousBaselineId && row.id === previousBaselineId) return { ...row, isBaseline: false };
    return row;
  });
}

const { schedule: scheduleLivePoll } = useExperimentLivePoll(() => experiments.value, pollLive);

async function pollLive() {
  const opts = experimentsListQuery(orgId.value);
  const before = experiments.value;
  try {
    experiments.value = await queryClient.fetchQuery({ ...opts, staleTime: 0 });
    lastUpdatedAt.value = queryClient.getQueryState(opts.queryKey)?.dataUpdatedAt ?? Date.now();
  } catch {
    // Refresh still reports the error; a failed or cancelled poll quietly waits for the next one.
    scheduleLivePoll();
    return;
  }
  // Structural sharing returns the same array when nothing changed, which the watch never sees.
  if (experiments.value === before) scheduleLivePoll();
}

watch(experiments, () => scheduleLivePoll());

onBeforeUnmount(cancel);

// Bumped by every refresh and by Cancel, so only the latest refresh lands.
let refreshRun = 0;
const shortcutRefreshes = ref(0);

useShortcuts([
  {
    id: "aiExperimentsRefresh",
    handler: () => {
      if (isInputFocused()) return;
      shortcutRefreshes.value += 1;
      refresh(true);
    },
  },
]);

// `force` reaches the server: the mount may serve the cached list, but Refresh and post-write reloads must not.
async function refresh(force = false) {
  if (!orgId.value) return;
  const mine = ++refreshRun;
  loading.value = true;
  try {
    const opts = experimentsListQuery(orgId.value);
    // Cached: only names are read here, and the server counts every dataset's items to answer.
    const datasetOpts = llmDatasetsQuery(orgId.value);
    if (force) {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: experimentKeys.all(orgId.value) }),
        queryClient.invalidateQueries({
          queryKey: datasetOpts.queryKey,
          exact: true,
          refetchType: "none",
        }),
      ]);
    }
    const [list, sets] = await Promise.all([
      queryClient.fetchQuery(opts),
      queryClient.fetchQuery(datasetOpts),
    ]);
    if (mine !== refreshRun) return;
    [experiments.value, datasets.value] = [list, sets];
    lastUpdatedAt.value = queryClient.getQueryState(opts.queryKey)?.dataUpdatedAt ?? Date.now();
  } catch (error: any) {
    if (mine !== refreshRun) return;
    // Surface the server's message; a bare catch here hid a stale ?selected=
    // 404 behind "failed to load experiments" while the list rendered fine.
    toast({
      variant: "error",
      message: raw(error?.response?.data?.message) || t("aiObservability.experiments.loadError"),
    });
  } finally {
    if (mine === refreshRun) loading.value = false;
  }
}

// A cancelled list read reverts to the rows it had.
function cancel() {
  refreshRun++;
  loading.value = false;
  void queryClient.cancelQueries({ queryKey: experimentsListQuery(orgId.value).queryKey });
  void queryClient.cancelQueries({ queryKey: llmDatasetsQuery(orgId.value).queryKey, exact: true });
}

function openExperiment(experimentId: string) {
  router.push(aiExperimentDetailRoute(orgId.value, experimentId));
}

function openCreate(datasetId: string) {
  const selectedDatasetId = datasetId || String(route.query.dataset ?? "");
  const known = datasets.value.some((dataset) => dataset.id === selectedDatasetId);
  router.push(
    aiExperimentCreateRoute(orgId.value, { datasetId: known ? selectedDatasetId : undefined }),
  );
}

// A run just created arrives as ?selected=; it opens in place of this list entry.
onMounted(() => {
  const selected = String(route.query.selected ?? "");
  if (selected) {
    void router.replace(aiExperimentDetailRoute(orgId.value, selected));
    return;
  }
  void refresh();
});
</script>
