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
  <!-- Sections that bring their OWN page header (Functions, Enrichment Tables
       each render a full OPageLayout) are rendered DIRECTLY — exactly like any
       normal top-level page. Wrapping them in the shell's OPageLayout too nested
       two page layouts and pushed their header down (a top gap). Pipelines and
       the pipeline detail sub-pages have no own-header, so the shell owns theirs. -->
  <RouterView v-if="sectionOwnsHeader" v-slot="{ Component }">
    <component :is="Component" class="h-full" />
  </RouterView>

  <!-- Pipelines is a frequently-used workspace, so it has NO landing hub (that
       would add a click every visit). It lands straight on the default section
       and uses the same breadcrumb section-switcher for fast lateral nav:
         Stream Pipelines ▾            (› Edit Pipeline on a detail page)
       Page actions (and the detail-view teleport target) live in the bar. -->
  <!-- OPageLayout reads which slots it got once, and an empty header slot falls back to a blank header, so it remounts when the header comes or goes. -->
  <OPageLayout v-else :key="showPipelineActions || isDetailView ? 'header' : 'bare'" bleed>
    <template #header v-if="showPipelineActions || isDetailView">
      <!-- This row hosts page actions: the pipelines-list buttons or the detail
         teleport target. Section pages (functions/enrichment/eval) render
         nothing here — their content components have their own headers. -->
      <OPageHeader
        :title="showPipelineActions ? t('menu.pipeline') : breadcrumbLabel"
        :subtitle="
          showPipelineActions
            ? t('pipeline.subtitle')
            : routeName === 'createPipeline'
              ? breadcrumbLabel
              : raw('')
        "
        :title-overflow="routeName === 'createPipeline' ? 'visible' : 'truncate'"
        :icon="showPipelineActions ? 'lan' : undefined"
        :back="detailBack"
        :tabs-below="showPipelineActions"
        class="border-border-default border-b"
      >
        <!-- Section switcher tabs (Stream Pipelines / Functions / …) next to the
           title on the list page; hidden on detail sub-pages (editor/history).
           Always pass the slot so hasTabs tracks showPipelineActions reactively
           via the slot function call instead of relying on slot presence tracking. -->
        <template #tabs>
          <PipelineSectionTabs v-if="showPipelineActions" />
        </template>
        <!-- Teleport target for the create-page pipeline NAME, which IS the
           title here (the "New pipeline" label moves to the subtitle above, as
           on the panel/alert/function editors). The control itself is owned and
           teleported in by PipelineEditor.vue, so it sits with the save logic
           that validates it. -->
        <template v-if="routeName === 'createPipeline'" #title>
          <span id="o2-page-title" class="contents"></span>
        </template>
        <template #actions>
          <template v-if="showPipelineActions">
            <template v-if="!shouldCollapseActions">
              <OButton
                data-test="pipeline-list-history-btn"
                variant="outline"
                size="sm"
                icon-left="history"
                @click="goToPipelineHistory"
              >
                {{ t("pipeline.history") }}
              </OButton>
              <OButton
                v-if="config.isEnterprise == 'true'"
                data-test="pipeline-list-backfill-btn"
                variant="outline"
                size="sm"
                icon-left="refresh"
                @click="goToBackfillJobs"
              >
                {{ t("pipeline.backfill") }}
              </OButton>
              <AccessGatedButton
                resource="pipelines"
                :forbidden="pipelinesForbidden"
                data-test="pipeline-list-import-pipeline-btn"
                variant="outline"
                size="sm"
                icon-left="file-import"
                @click="goToImportPipeline"
              >
                {{ t("pipeline.import") }}
              </AccessGatedButton>
            </template>
            <AccessGatedButton
              resource="pipelines"
              :forbidden="pipelinesForbidden"
              data-test="pipeline-list-add-pipeline-btn"
              variant="primary"
              size="sm"
              :aria-label="
                pipelineDrafts.hasNew
                  ? t('common.editorDraft.newDot', { label: t('pipeline.addPipeline') })
                  : undefined
              "
              @click="goToAddPipeline"
            >
              {{ t("pipeline.addPipeline") }}
              <EditorDraftDot
                v-if="pipelineDrafts.hasNew"
                :saved-at="pipelineDrafts.savedAt(null)"
                corner
                data-test="pipeline-list-add-pipeline-draft-dot"
              />
            </AccessGatedButton>
            <ODropdown v-if="shouldCollapseActions" align="end">
              <template #trigger>
                <OButton
                  variant="outline"
                  size="sm"
                  data-test="pipeline-list-overflow-menu-btn"
                  :aria-label="t('dashboard.moreActions')"
                  icon-left="menu"
                />
              </template>
              <ODropdownItem
                data-test="pipeline-list-menu-history-btn"
                @select="goToPipelineHistory"
              >
                {{ t("pipeline.history") }}
              </ODropdownItem>
              <ODropdownItem
                v-if="config.isEnterprise == 'true'"
                data-test="pipeline-list-menu-backfill-btn"
                @select="goToBackfillJobs"
              >
                {{ t("pipeline.backfill") }}
              </ODropdownItem>
              <ODropdownItem
                data-test="pipeline-list-menu-import-btn"
                :disabled="pipelinesForbidden === true"
                focusable-unavailable
                :description="pipelinesForbidden === true ? importDeniedReason : undefined"
                @select="goToImportPipeline"
              >
                {{ t("pipeline.import") }}
              </ODropdownItem>
            </ODropdown>
          </template>
          <!-- Detail sub-pages (editor/history/backfill) teleport their actions
             here, so the bar owns the single header and pages never render a 2nd. -->
          <div
            v-else-if="isDetailView"
            id="o2-page-actions"
            class="flex items-center gap-2 max-md:max-w-full max-md:flex-wrap max-md:justify-end max-md:gap-y-1"
            data-test="pipeline-detail-actions"
          />
        </template>
      </OPageHeader>
    </template>

    <div class="flex min-h-0 flex-1 flex-col overflow-hidden">
      <RouterView v-slot="{ Component }">
        <OAccessBoundary>
          <component :is="Component" class="h-full" />
        </OAccessBoundary>
      </RouterView>
    </div>
  </OPageLayout>
</template>

<script lang="ts">
import OPageHeader from "@/lib/core/PageHeader/OPageHeader.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import PipelineSectionTabs from "@/components/pipeline/PipelineSectionTabs.vue";
import OAccessBoundary from "@/components/access/OAccessBoundary.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import AccessGatedButton from "@/components/access/AccessGatedButton.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import { defineComponent, ref, computed, onBeforeMount, onMounted, onUnmounted, watch } from "vue";
import { useStore } from "vuex";
import { useRouter } from "vue-router";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import config from "@/aws-exports";
import { useQuery } from "@tanstack/vue-query";
import { useOrgId } from "@/composables/query/useOrgId";
import { pipelinesQuery } from "@/services/pipelines.queries";
import { listForbiddenState } from "@/utils/featureGate";
import { gatedCreateReason } from "@/components/access/gatedCreateReason";
import { useEditorDraftIds } from "@/composables/useEditorDraft";
import EditorDraftDot from "@/components/common/drafts/EditorDraftDot.vue";

export default defineComponent({
  name: "AppFunctions",
  components: {
    OPageHeader,
    OPageLayout,
    PipelineSectionTabs,
    OAccessBoundary,
    OButton,
    AccessGatedButton,
    ODropdown,
    ODropdownItem,
    EditorDraftDot,
  },
  setup() {
    const store = useStore();
    const { t } = useI18nTyped();
    const router = useRouter();
    const pipelineDrafts = useEditorDraftIds("pipeline");

    // Maps each route to the Level-2 section it belongs under. Pipeline
    // drill-down sub-pages all resolve to the Pipelines section.
    const routeToFunctionsTab: Record<string, string> = {
      pipelines: "streamPipelines",
      pipelineEditor: "streamPipelines",
      createPipeline: "streamPipelines",
      importPipeline: "streamPipelines",
      pipelineHistory: "streamPipelines",
      pipelineBackfill: "streamPipelines",
      functionList: "functions",
      importFunction: "functions",
      enrichmentTables: "enrichmentTables",
    };

    const routeName = computed(() => router.currentRoute.value.name as string);

    const activeTab: any = ref(routeToFunctionsTab[routeName.value] ?? "streamPipelines");
    watch(routeName, (name) => {
      if (routeToFunctionsTab[name]) activeTab.value = routeToFunctionsTab[name];
    });

    const orgIdentifier = computed(() => store.state.selectedOrganization.identifier);

    // ── Level 3 detail crumb ────────────────────────────────────────────────
    const detailLabels: Record<string, () => I18nText> = {
      pipelineEditor: () => {
        const name = router.currentRoute.value.query.name as string;
        return name ? raw(name) : t("pipeline.editPipeline");
      },
      createPipeline: () => t("pipeline.addPipeline"),
      importPipeline: () => t("pipeline.import"),
      pipelineHistory: () => t("pipeline.history"),
      pipelineBackfill: () => t("pipeline.backfill"),
    };
    const isDetailView = computed(() => routeName.value in detailLabels);
    const breadcrumbLabel = computed(() => detailLabels[routeName.value]?.() ?? raw(""));

    // On a detail sub-page (editor/create/history/backfill) the leading icon
    // becomes a Back button to the pipelines list, mirroring the CRUD sub-page
    // pattern used elsewhere. Undefined on the list page (icon stays).
    const detailBack = computed(() =>
      isDetailView.value
        ? {
            label: t("function.streamPipeline"),
            to: {
              name: "pipelines",
              query: { org_identifier: orgIdentifier.value },
            },
          }
        : undefined,
    );

    // Header actions live on the Pipelines index page only.
    const showPipelineActions = computed(() => routeName.value === "pipelines");

    // Shares the list's cached query, so a refused list gates the actions without a second request.
    const listOrgId = useOrgId();
    const pipelinesList = useQuery(() =>
      Object.assign(pipelinesQuery(listOrgId.value), {
        enabled: showPipelineActions.value && !!listOrgId.value,
      }),
    );
    const pipelinesForbidden = computed(() => listForbiddenState(pipelinesList.error.value));
    const importDeniedReason = computed(() => gatedCreateReason(t, "pipelines"));

    // Sections that render their OWN OPageLayout header (Functions, Enrichment
    // Tables). They're rendered directly instead of nested inside the shell's
    // OPageLayout, so their header sits flush at the top like any normal page.
    const sectionOwnsHeader = computed(
      () =>
        routeName.value === "functionList" ||
        routeName.value === "enrichmentTables" ||
        routeName.value === "importFunction",
    );

    // Responsive: collapse secondary actions into an overflow menu when narrow.
    const windowWidth = ref(window.innerWidth);
    const onWindowResize = () => {
      windowWidth.value = window.innerWidth;
    };
    const shouldCollapseActions = computed(() => windowWidth.value <= 1440);

    onMounted(() => {
      window.addEventListener("resize", onWindowResize);
    });
    onUnmounted(() => {
      window.removeEventListener("resize", onWindowResize);
    });

    // ── Navigation handlers ─────────────────────────────────────────────────
    const orgQuery = () => ({ org_identifier: orgIdentifier.value });
    const goToAddPipeline = () => router.push({ name: "createPipeline", query: orgQuery() });
    const goToImportPipeline = () => router.push({ name: "importPipeline", query: orgQuery() });
    const goToPipelineHistory = () => router.push({ name: "pipelineHistory", query: orgQuery() });
    const goToBackfillJobs = () => router.push({ name: "pipelineBackfill", query: orgQuery() });

    watch(
      () => router.currentRoute.value.name,
      (name) => {
        // Clicking "Pipeline" in the menu while already on the section lands
        // on the bare parent route — bounce back to the default section.
        if (name === "pipeline") redirectRoute();
      },
    );

    onBeforeMount(() => {
      redirectRoute();
    });

    const redirectRoute = () => {
      if (router.currentRoute.value.name === "pipeline") {
        router.replace({ name: "pipelines", query: orgQuery() });
      }
    };

    return {
      t,
      raw,
      store,
      config,
      pipelineDrafts,
      orgIdentifier,
      activeTab,
      isDetailView,
      breadcrumbLabel,
      detailBack,
      showPipelineActions,
      pipelinesForbidden,
      importDeniedReason,
      sectionOwnsHeader,
      shouldCollapseActions,
      goToAddPipeline,
      goToImportPipeline,
      goToPipelineHistory,
      goToBackfillJobs,
      routeName,
    };
  },
});
</script>
