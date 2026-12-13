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

<!-- eslint-disable vue/no-unused-components -->
<template>
  <OPageLayout bleed>
    <!-- The panel NAME is the page title (inline-edited in place) and the
         mode is demoted to the subtitle, so the header answers "which panel"
         first and "what am I doing to it" second. That means owning the
         header: <OForm> has to be an ANCESTOR of OPageHeader for the title
         field to inject the form context, and it cannot simply wrap the whole
         page because the body renders AddSettingVariable, which owns a form of
         its own (nested <form> elements). `contents` keeps the wrapper out of
         the layout box model. The header's Save still submits by form id. -->
    <template #header>
      <OForm id="add-panel-form" :form="form" class="contents">
        <OPageHeader
          :back="{
            label: currentDashboardData.data?.title || t('dashboard.header'),
            onClick: goBack,
            dataTest: 'dashboard-back-btn',
          }"
          :subtitle="editMode ? t('panel.editPanel') : t('panel.addPanel')"
          title-overflow="visible"
        >
          <template #title>
            <OFormInlineEdit
              data-test="dashboard-panel-name"
              name="title"
              :placeholder="t('panel.namePlaceholder')"
              :aria-label="t('panel.name')"
              :suggestions="titleSuggestions"
              delimiter="dollar"
              :edit-hint="
                panelAutoName.isAuto.value ? t('common.inlineEdit.autoHint') : t('panel.renameHint')
              "
              @update:model-value="panelAutoName.markManual"
              @commit="panelAutoName.onCommit"
              @cancel="panelAutoName.onCommit"
            />
          </template>
          <template #actions>
            <template v-if="!isMobile">
              <OButton
                variant="outline"
                size="sm"
                @click="showTutorial"
                data-test="dashboard-panel-tutorial-btn"
                >{{ t("dashboard.addPanel.dashboardTutorial") }}</OButton
              >
              <OButton
                v-if="
                  !['html', 'markdown', 'custom_chart', 'alert-list'].includes(
                    dashboardPanelData.data.type,
                  )
                "
                variant="outline"
                size="icon-sm"
                @click="showViewPanel = true"
                data-test="dashboard-panel-data-view-query-inspector-btn"
                icon-left="manage-search"
              >
                <OTooltip
                  side="left"
                  align="center"
                  :content="t('dashboard.addPanel.queryInspector')"
                  shortcut-id="panelEditorQueryInspector"
                />
              </OButton>
            </template>
            <DateTimePickerDashboard
              v-if="selectedDate"
              v-model="selectedDate"
              ref="dateTimePickerRef"
              :disable="disable"
              :auto-apply-dashboard="true"
              calendar-presets
              class="max-md:[&_.date-time-label]:hidden"
              @hide="setTimeForVariables"
              data-test="dashboard-global-date-time-picker"
            />
            <OButton
              v-if="!isMobile"
              variant="outline-destructive"
              size="sm-action"
              @click="goBackToDashboardList"
              data-test="dashboard-panel-discard"
              >{{ t("panel.discard") }}</OButton
            >
            <OButtonGroup radius="lg">
              <OButton
                variant="outline"
                size="sm-action"
                :class="{ 'border-e-button-group-divider': !isMobile }"
                data-test="dashboard-panel-save"
                type="submit"
                form="add-panel-form"
                :loading="isSavingPanel"
                >{{ t("panel.save") }}</OButton
              >
              <ODropdown v-if="!isMobile" side="bottom" align="end">
                <template #trigger>
                  <OButton
                    variant="outline"
                    size="icon-sm"
                    class="h-8.5!"
                    :disabled="isSavingPanel"
                    data-test="dashboard-panel-save-options-btn"
                    :aria-label="t('dashboard.moreActions')"
                    icon-left="keyboard-arrow-down"
                  />
                </template>
                <ODropdownItem data-test="dashboard-panel-save-and-stay" @select="saveAndStay">
                  {{ t("panel.saveAndStay") }}
                </ODropdownItem>
              </ODropdown>
            </OButtonGroup>
            <OButtonGroup
              v-if="!['html', 'markdown'].includes(dashboardPanelData.data.type)"
              radius="lg"
            >
              <OButton
                v-if="config.isEnterprise === 'false'"
                :variant="applyVariant"
                size="sm-action"
                :class="{
                  'border-e-button-group-divider': showApplyMenu && applyVariant !== 'pending',
                }"
                :aria-description="applyVariant === 'pending' ? applyTooltip : undefined"
                data-test="dashboard-apply"
                :loading="searchRequestTraceIds.length > 0"
                :disabled="searchRequestTraceIds.length > 0"
                @click="() => runQuery(false)"
                >{{ t("panel.apply") }}
                <OTooltip :content="applyTooltip" shortcut-id="panelEditorRun" />
              </OButton>
              <OButton
                v-else
                :data-test="
                  searchRequestTraceIds.length > 0 ? 'dashboard-cancel' : 'dashboard-apply'
                "
                :variant="applyVariant"
                size="sm-action"
                :class="{ 'border-e-button-group-divider': applyVariant !== 'pending' }"
                :aria-description="applyVariant === 'pending' ? applyTooltip : undefined"
                @click="onApplyBtnClick"
              >
                {{ searchRequestTraceIds.length > 0 ? t("panel.cancel") : t("panel.apply") }}
                <OTooltip
                  v-if="searchRequestTraceIds.length === 0"
                  :content="applyTooltip"
                  shortcut-id="panelEditorRun"
                />
              </OButton>

              <ODropdown v-if="showApplyMenu" side="bottom" align="end">
                <template #trigger>
                  <OButton
                    :variant="applyVariant"
                    size="icon-sm"
                    class="h-8.5!"
                    :disabled="searchRequestTraceIds.length > 0"
                    data-test="dashboard-apply-options-btn"
                    :aria-label="t('dashboard.moreActions')"
                    icon-left="keyboard-arrow-down"
                  />
                </template>
                <ODropdownItem v-if="config.isEnterprise === 'true'" @select="runQuery(true)">
                  <div class="flex items-center gap-2">
                    <OIcon name="refresh" size="xs" />
                    <span>{{ t("dashboard.addPanel.refreshCacheAndApply") }}</span>
                  </div>
                </ODropdownItem>
                <template v-if="isAutoRunAvailable">
                  <ODropdownSeparator v-if="config.isEnterprise === 'true'" />
                  <ODropdownItem
                    data-test="dashboard-panel-auto-run-toggle-btn"
                    @select="toggleAutoRun"
                  >
                    <template #icon-left>
                      <OIcon
                        :name="isAutoRunOn ? 'autorenew' : 'sync-disabled'"
                        size="sm"
                        :class="isAutoRunOn ? 'text-accent' : ''"
                      />
                    </template>
                    <span>
                      <div class="font-medium">
                        {{ isAutoRunOn ? t("search.turnOffLiveMode") : t("search.turnOnLiveMode") }}
                      </div>
                      <div class="text-text-secondary text-xs">
                        {{ t("search.liveModeTooltip") }}
                      </div>
                    </span>
                  </ODropdownItem>
                </template>
              </ODropdown>
            </OButtonGroup>
          </template>
          <template #actions-overflow>
            <template v-if="isMobile">
              <OButton
                variant="outline"
                size="sm"
                @click="showTutorial"
                data-test="dashboard-panel-tutorial-btn"
                >{{ t("dashboard.addPanel.dashboardTutorial") }}</OButton
              >
              <OButton
                v-if="
                  !['html', 'markdown', 'custom_chart', 'alert-list'].includes(
                    dashboardPanelData.data.type,
                  )
                "
                variant="outline"
                size="sm"
                icon-left="manage-search"
                @click="showViewPanel = true"
                data-test="dashboard-panel-data-view-query-inspector-btn"
                >{{ t("dashboard.addPanel.queryInspector") }}</OButton
              >
              <OButton
                variant="outline"
                size="sm"
                :loading="isSavingPanel"
                @click="saveAndStay"
                data-test="dashboard-panel-save-and-stay"
                >{{ t("panel.saveAndStay") }}</OButton
              >
              <OButton
                variant="outline-destructive"
                size="sm"
                @click="goBackToDashboardList"
                data-test="dashboard-panel-discard"
                >{{ t("panel.discard") }}</OButton
              >
            </template>
          </template>
        </OPageHeader>
      </OForm>
    </template>
    <!-- PanelEditor Content Area -->
    <PanelEditor
      ref="panelEditorRef"
      pageType="dashboard"
      :editMode="editMode"
      :holdQueries="livePreview.isTypedPending.value"
      :dashboardData="dashboardDataForPanelEditor"
      :variablesData="updatedVariablesData"
      :selectedDateTime="dateTimeForVariables || dashboardPanelData.meta.dateTime"
      @variablesDataUpdated="variablesDataUpdated"
      @openAddVariable="handleOpenAddVariable"
      @chartApiError="handleChartApiError"
      @dataZoom="onDataZoom"
      @metaDataUpdated="metaDataValue"
      @applyRequested="runQuery()"
      @openQueryInspector="showViewPanel = true"
    />

    <!-- Query Inspector Dialog -->
    <QueryInspector
      v-model:open="showViewPanel"
      :metaData="metaData"
      :data="panelTitle"
      :diagnostics="panelEditorRef?.panelDiagnostics"
      :seriesLimit="panelEditorRef?.seriesLimit"
      data-test="query-inspector-dialog"
    />

    <PanelDraftRestoreDialog
      v-if="restoreDraft"
      :open="restoreDialogOpen"
      :saved-at="restoreDraft.savedAt"
      :changed-on-server="restoreChangedOnServer"
      @continue="onRestoreChoice('continue')"
      @fresh="onRestoreChoice('fresh')"
      @dismiss="onRestoreChoice('dismiss')"
    />

    <PanelLeaveDialog
      :open="leaveDialogOpen"
      :saving="leaveSaving"
      :can-keep-draft="draftsEnabled && !draftSigningOut"
      :signing-out="draftSigningOut"
      :other-draft-count="signOutOtherDrafts"
      :can-save="!draftSignOutDiscardOnly"
      @choose="onLeaveChoice"
    />

    <!-- Add Variable Drawer -->
    <div
      v-if="isAddVariableOpen"
      class="add-variable-drawer-overlay bg-overlay-scrim fixed top-0 right-0 bottom-0 left-0 z-6000 flex justify-end"
      @click.self="handleCloseAddVariable"
    >
      <div
        class="add-variable-drawer-panel border-border-default bg-surface-base h-screen w-180 overflow-hidden rounded-none! border-s ps-2 pt-2 shadow-sm"
      >
        <AddSettingVariable
          @save="handleSaveVariable"
          @close="handleCloseAddVariable"
          :dashboardVariablesList="currentDashboardData.data?.variables?.list || []"
          :variableName="selectedVariableToEdit"
          :isFromAddPanel="true"
        />
      </div>
    </div>
  </OPageLayout>
</template>

<script lang="ts">
import {
  defineComponent,
  ref,
  computed,
  toRaw,
  nextTick,
  watch,
  reactive,
  onUnmounted,
  onMounted,
  onBeforeUnmount,
  defineAsyncComponent,
  provide,
  inject,
} from "vue";
import {
  clearExemplarOverride,
  exemplarOverrideKey,
} from "@/composables/dashboard/useExemplarOverride";
import { raw, useI18nTyped } from "@/types/i18n";
import analytics from "@/services/product_analytics";
import {
  addPanel,
  checkIfVariablesAreLoaded,
  getDashboard,
  getPanel,
  updatePanel,
  updateDashboard,
} from "../../../utils/commons";
import {
  isNavigationFailure,
  NavigationFailureType,
  onBeforeRouteLeave,
  stringifyQuery,
  useRoute,
  useRouter,
  type LocationQueryRaw,
  type NavigationFailure,
  type NavigationGuardNext,
  type RouteLocationNormalized,
} from "vue-router";
import { useStore } from "vuex";
import { useLicenseLock } from "@/composables/useFeatureLock";
import useDashboardPanelData from "../../../composables/dashboard/useDashboardPanel";
import DateTimePickerDashboard from "../../../components/DateTimePickerDashboard.vue";
import AddSettingVariable from "../../../components/dashboards/settings/AddSettingVariable.vue";
import { debounce, isEqual } from "lodash-es";
import { rangesFromServerError, type SqlErrorRange } from "@/utils/query/sqlDiagnostics";
import useBreakpoint from "@/composables/useBreakpoint";
import useNotifications from "@/composables/useNotifications";
import { useDashboardSaveConflict } from "@/composables/dashboard/useDashboardSaveConflict";
import type { ConflictOutcome } from "@/composables/dashboard/dashboardSaveConflictState";
import config from "@/aws-exports";
import useCancelQuery from "@/composables/dashboard/useCancelQuery";
import { isQueryVrlEnabled } from "@/composables/dashboard/useVrlFunction";
import {
  PANEL_EDITOR_FOCUS_PARAM,
  parsePanelEditorFocus,
  usePanelEditorFocus,
  withoutFocusParam,
} from "@/composables/dashboard/usePanelEditorFocus";
import useAiChat from "@/composables/useAiChat";
import useStreams from "@/composables/useStreams";
import { checkIfConfigChangeRequiredApiCallOrNot } from "@/utils/dashboard/checkConfigChangeApiCall";
import { usePanelLivePreview } from "@/composables/dashboard/usePanelLivePreview";
import { useAutoRunToggle } from "@/composables/dashboard/useAutoRunToggle";
import {
  keepLoadedPanelChoices,
  panelAxisLabels,
  validateConditions,
  builderQueryRejection,
  validateJoinFields,
  validateSQLPanelFields,
} from "@/utils/dashboard/panelValidation";
import { restoreDashboardPanelStreamType, saveDashboardPanelStream } from "@/utils/streamPersist";
import { findPanelById } from "@/utils/dashboard/findPanel";
import { GUARDED_DASHBOARD_KEY, dashboardGuardsPanels } from "@/utils/dashboard/panelResourceGuard";
import { restoreJoinStreamTypes } from "@/utils/dashboard/dashboardAutoQueryBuilder";
import {
  applyEditorMountDefaults,
  applyPanelConfigDefaults,
} from "@/utils/dashboard/panelConfigDefaults";
import { parseCalendarToken } from "@/utils/dashboard/calendarPeriods";
import { getVariableSuggestions } from "@/utils/dashboard/variableSuggestions";
import { panelRefreshTargets } from "@/utils/dashboard/customChartRun";
import { createDashboardsContextProvider, contextRegistry } from "@/composables/contextProviders";
import { useVariablesManager } from "@/composables/dashboard/useVariablesManager";
import { PanelEditor } from "@/components/dashboards/PanelEditor";
import OButtonGroup from "@/lib/core/Button/OButtonGroup.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInlineEdit from "@/lib/forms/InlineEdit/OFormInlineEdit.vue";
import { useOForm } from "@/lib/forms/Form/useOForm";
import { useAutoName } from "@/composables/useAutoName";
import { buildPanelAutoName } from "@/utils/autoName";
import { makeAddPanelSchema, type AddPanelForm } from "./AddPanel.schema";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import OPageLayout from "@/lib/core/PageLayout/OPageLayout.vue";
import OPageHeader from "@/lib/core/PageHeader/OPageHeader.vue";
import PanelDraftRestoreDialog from "@/components/dashboards/panelDraft/PanelDraftRestoreDialog.vue";
import PanelLeaveDialog from "@/components/dashboards/panelDraft/PanelLeaveDialog.vue";
import {
  draftSigningOut,
  draftSignOutDiscardOnly,
  draftSignOutForced,
  registerSignOutLeaveAsker,
} from "@/utils/drafts/draftSession";
import { countAllDraftsFor } from "@/utils/drafts/editorDraftStore";
import type {
  PanelDraftRestoreChoice,
  PanelLeaveChoice,
} from "@/components/dashboards/panelDraft/panelDraft.types";
import {
  cleanupPanelDrafts,
  deletePanelDraft,
  hasPanelDraft,
  isPanelDraftStorageAvailable,
  readPanelDraft,
  usePanelDraftAutosave,
  writePanelDraft,
  type PanelDraft,
  type PanelDraftScope,
} from "@/composables/dashboard/usePanelDraft";

type PanelSaveMode = "view" | "stay" | "none";

const QueryInspector = defineAsyncComponent(() => {
  return import("@/components/dashboards/QueryInspector.vue");
});

export default defineComponent({
  name: "AddPanel",

  components: {
    OIcon,
    OButtonGroup,
    OButton,
    OPageLayout,
    OPageHeader,
    OForm,
    OFormInlineEdit,
    ODropdown,
    ODropdownItem,
    ODropdownSeparator,
    OTooltip,
    DateTimePickerDashboard,
    AddSettingVariable,
    QueryInspector,
    PanelEditor,
    PanelDraftRestoreDialog,
    PanelLeaveDialog,
  },
  setup() {
    provide("dashboardPanelDataPageKey", "dashboard");

    // Server-error highlight ranges shared with the descendant query editor.
    const dashboardSqlErrorRanges = ref<SqlErrorRange[]>([]);
    provide("dashboardSqlErrorRanges", dashboardSqlErrorRanges);

    // PanelEditor ref for accessing exposed methods/properties
    const panelEditorRef = ref<InstanceType<typeof PanelEditor> | null>(null);

    // This will be used to copy the chart data to the chart renderer component
    // This will deep copy the data object without reactivity and pass it on to the chart renderer
    const chartData = ref();
    const { t } = useI18nTyped();
    const { isMobile } = useBreakpoint();
    const router = useRouter();
    const route = useRoute();
    const store = useStore();
    const { locked: dashboardsLocked } = useLicenseLock("dashboards");

    // Initialize or inject variables manager
    const injectedManager = inject("variablesManager", null);
    const variablesManager = injectedManager || useVariablesManager(t);

    // Provide to child components
    if (!injectedManager) {
      provide("variablesManager", variablesManager);
    }
    const { showErrorNotification, showPositiveNotification, showInfoNotification } =
      useNotifications();
    const saveConflict = useDashboardSaveConflict();
    const {
      dashboardPanelData,
      resetDashboardPanelData,
      resetDashboardPanelDataAndAddTimeField,
      resetAggregationFunction,
      validatePanel,
      makeAutoSQLQuery,
      isPivotMode,
    } = useDashboardPanelData("dashboard", t);
    const editMode = ref(!!route.query.panelId);
    const selectedDate: any = ref(null);
    const dateTimePickerRef: any = ref(null);
    const errorData: any = reactive({
      errors: [],
    });

    // ── Panel title OForm (header #tabs slot) ────────────────────────────────
    // This component renders <OForm> in the header slot and reads the form's
    // state via form.useStore. `title` is entangled with the editor's
    // dashboardPanelData.data.title (read by the save flow + width preview +
    // QueryInspector), so it's a name=-owned field synced both ways with guards:
    // form → editor below (so the editor sees typing), and editor → form
    // (external-source sync for async edit-prefill / import; dontUpdateMeta
    // avoids a post-submit "required" flash). The header Save submits via
    // `form="add-panel-form"`; loading is form-driven.
    const addPanelSchema = makeAddPanelSchema(t);
    const form = useOForm<AddPanelForm>({
      defaultValues: { title: dashboardPanelData.data.title ?? "" },
      schema: addPanelSchema,
      // forward to the onSave defined below (avoids a TDZ ref at setup time)
      onSubmit: (value) => onSave(value),
    });

    // Form-driven Save spinner for the header Save button (outside <OForm>).
    const isSavingPanel = form.useStore((s: any) => s.isSubmitting);

    // Project the form-owned title OUT to the editor state so the live width
    // preview / QueryInspector / save see it as the user types.
    const titleStore = form.useStore((s: any) => s.values?.title);
    watch(titleStore, (v: any) => {
      if (dashboardPanelData.data.title !== (v ?? "")) {
        dashboardPanelData.data.title = v ?? "";
      }
    });

    // Panel title arrives async in edit mode (getPanel → Object.assign in
    // onMounted) + on import; re-seed the form-owned `title` when the editor
    // state changes externally (the `!==` guard stops a loop with the projection
    // above; dontUpdateMeta avoids a post-submit "required" flash).
    watch(
      () => dashboardPanelData.data.title,
      (newTitle) => {
        if (form.state.values.title !== newTitle) {
          form.setFieldValue("title", newTitle ?? "", { dontUpdateMeta: true });
        }
      },
    );

    // ── Smart panel name ─────────────────────────────────────────────────────
    // A new panel names itself after what it measures ("Avg of duration by
    // service") and keeps re-deriving that as the query is built — until the
    // first keystroke in the header, after which the name is the user's. Edit
    // mode is excluded outright: a saved panel's title is never regenerated.
    // dontUpdateMeta keeps a generated title from tripping the "required"
    // error state before the user has done anything.
    // The time column is deployment-configurable, so it has to be read from
    // config rather than assumed to be `_timestamp` — the same value
    // usePanelFields compares against when it builds the fields.
    const panelNameSuggestion = computed(() =>
      buildPanelAutoName(dashboardPanelData, t, {
        timestampColumn: store.state.zoConfig?.timestamp_column,
      }),
    );
    const panelAutoName = useAutoName({
      suggestion: panelNameSuggestion,
      currentValue: () => (form.state.values.title ?? "") as string,
      apply: (name: string) => form.setFieldValue("title", name, { dontUpdateMeta: true }),
      enabled: () => !editMode.value,
    });

    let variablesData: any = reactive({});
    const { registerAiChatHandler, removeAiChatHandler } = useAiChat();
    const { getStream } = useStreams(t);
    const seriesData = ref([]);
    const shouldRefreshWithoutCache = ref(false);

    // Warning messages
    const maxQueryRangeWarning = ref("");
    const limitNumberOfSeriesWarningMessage = ref("");
    const errorMessage = ref("");

    // to store and show when the panel was last loaded
    const lastTriggeredAt = ref(null);
    const handleLastTriggeredAtUpdate = (data: any) => {
      lastTriggeredAt.value = data;
    };

    // Get merged variables for the current panel from variablesManager
    // This holds the COMMITTED state - what the chart is currently using
    // Only updates when user applies changes (similar to ViewDashboard's committed state)
    const updatedVariablesData: any = reactive({
      isVariablesLoading: false,
      values: [],
    });

    // Computed property for LIVE merged variables (for HTML/Markdown editors)
    // This includes global + tab + panel scoped variables with proper precedence
    const liveVariablesData = computed(() => {
      if (variablesManager && variablesManager.variablesData.isInitialized) {
        const mergedVars = variablesManager.getVariablesForPanel(
          currentPanelId.value,
          currentTabId.value || "",
        );
        return {
          isVariablesLoading: variablesManager.isLoading.value,
          values: mergedVars,
        };
      } else {
        // Fallback to variablesData
        return variablesData;
      }
    });

    // Helper function to update updatedVariablesData from variablesManager
    const updateCommittedVariables = () => {
      if (variablesManager && variablesManager.variablesData.isInitialized) {
        const mergedVars = variablesManager.getVariablesForPanel(
          currentPanelId.value,
          currentTabId.value || "",
        );

        updatedVariablesData.isVariablesLoading = variablesManager.isLoading.value;
        // IMPORTANT: Deep copy to prevent reactive updates from live state
        updatedVariablesData.values = JSON.parse(JSON.stringify(mergedVars));
      } else {
        // Fallback: deep copy from variablesData
        updatedVariablesData.isVariablesLoading = variablesData.isVariablesLoading;
        updatedVariablesData.values = JSON.parse(JSON.stringify(variablesData.values));
      }
    };

    // State for Add Variable functionality
    const isAddVariableOpen = ref(false);
    const selectedVariableToEdit = ref(null);

    // Track variables created during this edit session (for cleanup on discard)
    const variablesCreatedInSession = ref<string[]>([]);
    const initialVariableNames = ref<string[]>([]);

    // Track variables that use "current_panel" - these need special handling
    const variablesWithCurrentPanel = ref<string[]>([]);

    // Track if initial variables need auto-apply (similar to ViewDashboard behavior)
    let needsVariablesAutoUpdate = true;

    // this is used to again assign query params on discard or save
    let routeQueryParamsOnMount: any = {};

    // Even a duplicate replace supersedes a pending leave, cancelling it with no URL rollback.
    let leaveTarget: RouteLocationNormalized | null = null;
    // Syncs held back during a leave stack here, so the first one after it writes them all.
    let deferredRouteQuery: LocationQueryRaw | null = null;
    // A refused browser Back restores its entry asynchronously; a replace before then rewrites the previous page's entry.
    let historyRestorePending = false;
    const routeQueryBase = () => deferredRouteQuery ?? route.query;
    const syncRouteQuery = (query: LocationQueryRaw) => {
      if (leaveTarget || historyRestorePending) {
        deferredRouteQuery = query;
        return;
      }
      deferredRouteQuery = null;
      if (stringifyQuery(query) === stringifyQuery(route.query)) return;
      router.replace({ query });
    };

    const { focusInEditor } = usePanelEditorFocus();
    // A notice's "Use Top N" / "Edit function" link lands here; the param is dropped once used.
    let focusParamUsed = false;
    const dropFocusParam = () => router.replace({ query: withoutFocusParam({ ...route.query }) });
    // A concurrent replace here (date, variables) can cancel ours or spread a stale query back in.
    watch(
      () => route.fullPath,
      () => {
        if (focusParamUsed && route.query[PANEL_EDITOR_FOCUS_PARAM] !== undefined) {
          dropFocusParam();
        }
      },
    );
    const applyFocusFromRoute = () => {
      const target = parsePanelEditorFocus(route.query[PANEL_EDITOR_FOCUS_PARAM]);
      if (!target) return;
      focusParamUsed = true;
      dropFocusParam();
      focusInEditor(dashboardPanelData.layout, target);
    };

    // ======= [START] default variable values

    const initialVariableValues: any = { value: {} };
    Object.keys(route.query).forEach((key) => {
      if (key.startsWith("var-")) {
        const newKey = key.slice(4);
        initialVariableValues.value[newKey] = route.query[key];
      }
    });
    // ======= [END] default variable values

    const metaData = ref<Record<string, any> | null>(null);
    const showViewPanel = ref(false);
    const metaDataValue = (metadata: any) => {
      metaData.value = metadata;
    };

    //dashboard tutorial link on click
    const showTutorial = () => {
      window.open("https://short.openobserve.ai/dashboard-tutorial");
    };

    const variablesDataUpdated = (data: any) => {
      Object.assign(variablesData, data);

      // Check if initial variables are loaded and auto-apply them (ONLY on first load)
      if (needsVariablesAutoUpdate) {
        // Check if the variables have loaded (length > 0)
        if (checkIfVariablesAreLoaded(data)) {
          needsVariablesAutoUpdate = false;
          // Auto-commit initial variable state - this ensures the chart renders with initial values
          updateCommittedVariables();

          // Trigger chart update with loaded variables
          if (editMode.value || !isInitialDashboardPanelData()) {
            // Copy the panel data to trigger chart render with initial variables
            chartData.value = JSON.parse(JSON.stringify(dashboardPanelData.data));
            panelEditorRef.value?.initChartData(dashboardPanelData.data, {
              keepQueries: livePreview.isTypedPending.value,
            });
          }
        }
        // After initial load, don't return - we still need to update URL params below
        // But we should NOT update chartData or updatedVariablesData
      }

      // Use variablesManager if available for URL sync
      let variableObj: any = {};

      if (variablesManager && variablesManager.variablesData.isInitialized) {
        // Manager mode: Use getUrlParams with useLive=true to sync live variable state
        variableObj = variablesManager.getUrlParams({ useLive: true });
      } else {
        // Legacy mode: build URL params manually
        data.values.forEach((variable: any) => {
          if (variable.type === "dynamic_filters") {
            const filters = (variable.value || []).filter(
              (item: any) => item.name && item.operator && item.value,
            );
            const encodedFilters = filters.map((item: any) => ({
              name: item.name,
              operator: item.operator,
              value: item.value,
            }));
            variableObj[`var-${variable.name}`] = encodeURIComponent(
              JSON.stringify(encodedFilters),
            );
          } else {
            // Simple: just set var-name=value
            variableObj[`var-${variable.name}`] = variable.value;
          }
        });
      }

      syncRouteQuery({
        ...routeQueryBase(),
        ...variableObj,
        ...getQueryParamsForDuration(selectedDate.value),
      });

      // Note: updatedVariablesData is now a computed property that reads from variablesManager
      // No need to manually assign here - it will reactively update
    };

    const currentDashboardData: any = reactive({
      data: {},
    });

    // Dashboard data for PanelEditor (includes dashboard config plus current panel/tab IDs)
    provide(
      GUARDED_DASHBOARD_KEY,
      computed(() => dashboardGuardsPanels(currentDashboardData.data)),
    );

    const dashboardDataForPanelEditor = computed(() => ({
      ...currentDashboardData.data,
      dashboardId: route.query.dashboard,
      folderId: route.query.folder ?? "default",
      tabId: currentTabId.value,
      panelId: currentPanelId.value,
    }));

    let isUnsavedTrackingActive = false;
    let panelBaseline: unknown = null;

    // Opening the Config sidebar fills keys a saved panel lacks (and remounts the query editor, which does
    // the same); with them on both sides that is not an edit. Comparison only: the panel itself is untouched.
    const snapshotPanel = () => {
      const copy = JSON.parse(JSON.stringify(dashboardPanelData.data));
      applyPanelConfigDefaults(copy, store, !!isPivotMode?.value);
      applyEditorMountDefaults(copy);
      return copy;
    };

    // Mutations before the user's first input are the editor loading itself (defaults, stream auto-select), not edits.
    const captureBaselineOnFirstInput = () => {
      if (isUnsavedTrackingActive && panelBaseline === null) {
        panelBaseline = snapshotPanel();
      }
      // A saved panel's load-time normalisation is not an edit, so it must not trigger a run.
      if (isUnsavedTrackingActive) livePreview.arm();
    };

    const hasUnsavedChanges = () =>
      isUnsavedTrackingActive && panelBaseline !== null && !isEqual(panelBaseline, snapshotPanel());

    // The form's submit handler takes no arguments, so the requested save mode is parked here.
    let pendingSaveMode: PanelSaveMode = "view";
    let lastSaveSucceeded = false;
    // One save at a time across the Save button, its menu item, Ctrl/Cmd+S and the leave dialog.
    let saveInFlight = false;
    let submitOwnsSave = false;

    // @submit fires only after the schema passes (title required+trim). Write
    // the validated `value` into the editor state, then run the existing save
    // (which reads dashboardPanelData + does the deeper validatePanel checks).
    // OForm awaits this → the header Save button shows its spinner from the
    // form's isSubmitting.
    const onSave = async (value: AddPanelForm) => {
      // A native submit (header Save, Enter in the title) claims the guard here; submitPanel already holds it.
      const claim = !submitOwnsSave;
      if (claim) {
        if (saveInFlight) return;
        saveInFlight = true;
      }
      try {
        dashboardPanelData.data.title = value.title;
        const dashboardId = route.query.dashboard + "";
        lastSaveSucceeded = await savePanelChangesToDashboard(dashboardId, pendingSaveMode);
      } finally {
        if (claim) saveInFlight = false;
      }
    };

    /** Runs the form's validation and save in the given mode; resolves true once the panel is saved. */
    const submitPanel = async (mode: PanelSaveMode) => {
      if (saveInFlight) return false;
      saveInFlight = true;
      submitOwnsSave = true;
      pendingSaveMode = mode;
      lastSaveSucceeded = false;
      try {
        await form.handleSubmit();
      } finally {
        saveInFlight = false;
        submitOwnsSave = false;
        pendingSaveMode = "view";
      }
      return lastSaveSucceeded;
    };

    const saveAndStay = () => submitPanel("stay");

    // ── Panel drafts (localStorage, one per panel and one new-panel draft per dashboard) ──
    const draftsEnabled = isPanelDraftStorageAvailable();
    // Captured at mount, so an org switch still writes the draft under the org it was made in.
    const draftUserEmail = String(store.state.userInfo?.email ?? "");
    const draftOrg = String(store.state.selectedOrganization?.identifier ?? "");
    const draftDashboardId = String(route.query.dashboard ?? "");
    let draftPanelId: string | null = route.query.panelId ? String(route.query.panelId) : null;
    let draftBasePanel: any = null;
    let continuedDraft: PanelDraft | null = null;
    // Set when Escape kept the stored draft: autosave leaves that draft alone until it is gone.
    let keptDraftSavedAt: number | null = null;
    // Set on unmount so an opening sequence still waiting on the restore dialog stops there.
    let editorDisposed = false;

    const draftScope = (): PanelDraftScope => ({
      userEmail: draftUserEmail,
      org: draftOrg,
      dashboardId: draftDashboardId,
      panelId: draftPanelId,
    });

    const buildDraftInput = () => {
      const list = currentDashboardData.data?.variables?.list ?? [];
      return {
        tabId: String(currentTabId.value ?? ""),
        data: JSON.parse(JSON.stringify(dashboardPanelData.data)),
        layout: {
          currentQueryIndex: dashboardPanelData.layout.currentQueryIndex ?? 0,
          vrlFunctionToggle: !!dashboardPanelData.layout.vrlFunctionToggle,
        },
        sessionVariables: list.filter((v: any) => variablesCreatedInSession.value.includes(v.name)),
        variablesWithCurrentPanel: [...variablesWithCurrentPanel.value],
        ...(editMode.value && draftBasePanel ? { basePanel: draftBasePanel } : {}),
      };
    };

    const keptDraftStillStored = () =>
      keptDraftSavedAt !== null && readPanelDraft(draftScope())?.savedAt === keptDraftSavedAt;

    /** Writes this session's draft; false when a kept draft is protected or storage refused it. */
    const writeSessionDraft = (replaceKept = false) => {
      if (!replaceKept && keptDraftStillStored()) return false;
      keptDraftSavedAt = null;
      return writePanelDraft(draftScope(), buildDraftInput());
    };

    const draftAutosave = usePanelDraftAutosave({
      isReady: () => draftsEnabled && isUnsavedTrackingActive && panelBaseline !== null,
      hasChanges: hasUnsavedChanges,
      write: () => writeSessionDraft(),
      remove: () => deletePanelDraft(draftScope()),
    });

    const scheduleDraftWrite = () => {
      if (draftsEnabled) draftAutosave.schedule();
    };

    // A sign-out skips its own draft count when this panel's leave dialog will tell it.
    onBeforeUnmount(
      registerSignOutLeaveAsker(() => !forceSkipBeforeUnloadListener && hasUnsavedChanges()),
    );
    // This panel's own draft goes with the dialog's answer, so only the rest is counted.
    const signOutOtherDrafts = computed(() =>
      draftSigningOut.value
        ? Math.max(0, countAllDraftsFor(draftUserEmail) - (hasPanelDraft(draftScope()) ? 1 : 0))
        : 0,
    );

    // A draft kept by Escape belongs to an earlier session, so this session's save or discard leaves it.
    const discardDraft = () => {
      draftAutosave.release();
      if (!keptDraftStillStored()) deletePanelDraft(draftScope());
    };

    watch(() => dashboardPanelData.data, scheduleDraftWrite, { deep: true });
    watch(variablesCreatedInSession, scheduleDraftWrite, { deep: true });
    // An org switch remounts the editor without a route leave, so the draft is written before the old org is gone.
    watch(
      () => store.state.selectedOrganization?.identifier,
      (next, prev) => {
        if (prev && next !== prev) draftAutosave.flush();
      },
      { flush: "sync" },
    );

    const restoreDraft = ref<PanelDraft | null>(null);
    const restoreDialogOpen = ref(false);
    const restoreChangedOnServer = ref(false);
    let restoreResolver: ((choice: PanelDraftRestoreChoice) => void) | null = null;

    const onRestoreChoice = (choice: PanelDraftRestoreChoice) => {
      const resolve = restoreResolver;
      restoreResolver = null;
      restoreDialogOpen.value = false;
      resolve?.(choice);
    };

    const askRestore = (draft: PanelDraft, changedOnServer: boolean) =>
      new Promise<PanelDraftRestoreChoice>((resolve) => {
        restoreResolver = resolve;
        restoreChangedOnServer.value = changedOnServer;
        restoreDraft.value = draft;
        restoreDialogOpen.value = true;
      });

    const withoutGridLayout = (panel: any) => {
      const copy = JSON.parse(JSON.stringify(panel ?? {}));
      delete copy.layout;
      return copy;
    };

    // A join saved before the server kept its stream type gets it back from the SQL only here, so drafts compare without it.
    const comparablePanel = (panel: any) => {
      const copy = withoutGridLayout(panel);
      copy.queries?.forEach((query: any) =>
        query?.joins?.forEach((join: any) => delete join?.streamType),
      );
      return copy;
    };

    /** Edit mode passes the server panel (undefined once deleted); a new panel passes null. */
    const findDraftToContinue = async (serverPanel: any): Promise<PanelDraft | null> => {
      if (!draftsEnabled) return null;
      cleanupPanelDrafts();
      const scope = draftScope();
      const draft = readPanelDraft(scope);
      if (!draft) return null;
      if (editMode.value && !serverPanel) {
        deletePanelDraft(scope);
        showInfoNotification(t("dashboard.panelDraft.panelDeleted"));
        return null;
      }
      const changedOnServer =
        editMode.value &&
        !!draft.basePanel &&
        !isEqual(comparablePanel(draft.basePanel), comparablePanel(serverPanel));
      const choice = await askRestore(draft, changedOnServer);
      if (editorDisposed) return null;
      if (choice === "fresh") deletePanelDraft(scope);
      if (choice === "dismiss") keptDraftSavedAt = draft.savedAt;
      return choice === "continue" ? draft : null;
    };

    const applyDraft = (draft: PanelDraft) => {
      // Snapshot first, so the restored work counts as unsaved against the state it replaces.
      panelBaseline = snapshotPanel();
      const gridLayout = dashboardPanelData.data.layout;
      Object.assign(dashboardPanelData.data, withoutGridLayout(draft.data));
      // The grid position is owned by the dashboard: a draft's copy would undo later moves and resizes.
      if (gridLayout === undefined) delete dashboardPanelData.data.layout;
      else dashboardPanelData.data.layout = gridLayout;
      const queryCount = dashboardPanelData.data.queries?.length ?? 0;
      dashboardPanelData.layout.currentQueryIndex = Math.max(
        0,
        Math.min(draft.layout?.currentQueryIndex ?? 0, queryCount - 1),
      );
      dashboardPanelData.layout.vrlFunctionToggle =
        draft.layout?.vrlFunctionToggle ??
        isQueryVrlEnabled(
          dashboardPanelData.data.queries?.[dashboardPanelData.layout.currentQueryIndex],
        );
      // Written synchronously so the auto-namer meets a user title instead of an empty field to fill.
      form.setFieldValue("title", dashboardPanelData.data.title ?? "", { dontUpdateMeta: true });
      continuedDraft = draft;
      draftAutosave.adopt();
    };

    const leaveDialogOpen = ref(false);
    const leaveSaving = ref(false);
    let leaveResolver: ((choice: PanelLeaveChoice) => void) | null = null;

    const askLeave = () =>
      new Promise<PanelLeaveChoice>((resolve) => {
        leaveResolver = resolve;
        leaveDialogOpen.value = true;
      });

    const onLeaveChoice = (choice: PanelLeaveChoice) => {
      if (leaveSaving.value) return;
      const resolve = leaveResolver;
      leaveResolver = null;
      // Save keeps the dialog up with its spinner until the save settles.
      if (choice !== "save") leaveDialogOpen.value = false;
      resolve?.(choice);
    };

    onBeforeUnmount(() => {
      editorDisposed = true;
      // Settles the opening sequence and any open leave guard, so nothing keeps this editor alive.
      onRestoreChoice("dismiss");
      onLeaveChoice("stay");
    });

    onUnmounted(async () => {
      // clear a few things
      resetDashboardPanelData();

      // remove beforeUnloadHandler event listener
      window.removeEventListener("beforeunload", beforeUnloadHandler);
      window.removeEventListener("pointerdown", captureBaselineOnFirstInput, true);
      window.removeEventListener("keydown", captureBaselineOnFirstInput, true);

      removeAiContextHandler();

      // Clean up dashboard context provider
      contextRegistry.unregister("dashboards");
      contextRegistry.setActive("");

      // Clear all refs to prevent memory leaks
      dateTimePickerRef.value = null;
    });

    const loadSavedPanel = (panelData: any) => {
      try {
        Object.assign(dashboardPanelData.data, JSON.parse(JSON.stringify(panelData ?? {})));

        // For custom_chart panels, ensure customQuery flag is always true.
        // This prevents the query from being lost due to watchers that fire during mount.
        if (dashboardPanelData.data.type === "custom_chart") {
          dashboardPanelData.data.queries.forEach((query: any) => {
            if (query.query) {
              // Only set customQuery=true if there's actually a query
              query.customQuery = true;
            }
          });
        }
        // A newer version's choice selects no option here; Save keeps it rather than failing or dropping it.
        keepLoadedPanelChoices(dashboardPanelData.data);
        dashboardPanelData.data.queries?.forEach(restoreJoinStreamTypes);
      } catch (e) {
        console.error("Error while parsing panel data", e);
      }

      const queryCount = dashboardPanelData.data.queries?.length ?? 0;
      if (dashboardPanelData.layout.currentQueryIndex >= queryCount) {
        dashboardPanelData.layout.currentQueryIndex = queryCount > 0 ? queryCount - 1 : 0;
      }

      // Set the VRL toggle for the active query: on iff it has a VRL function.
      dashboardPanelData.layout.vrlFunctionToggle = isQueryVrlEnabled(
        dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex],
      );
    };

    onMounted(async () => {
      // The page is route-locked and the top bar explains it; loading would only 403.
      if (dashboardsLocked.value) return;
      // On the dashboard view a panelId opens View Panel, so the edited panel's id stays behind.
      const { panelId: _edited, ...viewQuery } = withoutFocusParam(
        JSON.parse(JSON.stringify(route?.query ?? {})),
      );
      routeQueryParamsOnMount = viewQuery;

      errorData.errors = [];

      // todo check for the edit more
      if (route.query.panelId) {
        editMode.value = true;

        const panelData = await getPanel(
          store,
          route.query.dashboard,
          route.query.panelId,
          route.query.folder,
          route.query.tab,
        );
        draftBasePanel = panelData ? JSON.parse(JSON.stringify(panelData)) : null;
        loadSavedPanel(panelData);
        // Nothing below may run (queries, variables) until the user has answered the restore dialog.
        const draft = await findDraftToContinue(panelData);
        if (editorDisposed) return;
        if (draft) applyDraft(draft);

        await nextTick();
        // Initialize PanelEditor's chartData after loading panel data
        panelEditorRef.value?.initChartData(dashboardPanelData.data);
        updateDateTime();
        applyFocusFromRoute();
      } else {
        editMode.value = false;
        resetDashboardPanelDataAndAddTimeField();
        const lastStreamType = restoreDashboardPanelStreamType(
          store.state.selectedOrganization.identifier,
        );
        if (lastStreamType) {
          dashboardPanelData.data.queries[0].fields.stream_type = lastStreamType;
        }
        const draft = await findDraftToContinue(null);
        if (editorDisposed) return;
        if (draft) applyDraft(draft);
        // A continued draft renders like a saved panel; a blank one starts empty.
        panelEditorRef.value?.initChartData(draft ? dashboardPanelData.data : {});
        livePreview.arm();
        // set the value of the date time after the reset
        updateDateTime();
      }
      await nextTick();
      isUnsavedTrackingActive = true;
      window.addEventListener("pointerdown", captureBaselineOnFirstInput, true);
      window.addEventListener("keydown", captureBaselineOnFirstInput, true);

      //event listener before unload and data is updated
      window.addEventListener("beforeunload", beforeUnloadHandler);
      await loadDashboard();
      if (continuedDraft) {
        await moveNewDraftToItsTab(continuedDraft);
        await restoreSessionVariables(continuedDraft);
      }

      // Call makeAutoSQLQuery after dashboard data is loaded
      // Only generate SQL if we're in auto query mode
      if (
        !editMode.value &&
        !dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].customQuery
      ) {
        await makeAutoSQLQuery();
      }

      registerAiContextHandler();

      // Set up dashboard context provider
      const dashboardProvider = createDashboardsContextProvider(
        route,
        store,
        dashboardPanelData,
        editMode.value,
      );
      contextRegistry.register("dashboards", dashboardProvider);
      contextRegistry.setActive("dashboards");
    });

    // Watch for stream or query type changes and update context provider
    watch(
      () => [
        dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex]?.fields
          ?.stream,
        dashboardPanelData.data.queryType,
        dashboardPanelData.layout.currentQueryIndex,
      ],
      () => {
        const dashboardProvider = createDashboardsContextProvider(
          route,
          store,
          dashboardPanelData,
          editMode.value,
        );
        contextRegistry.register("dashboards", dashboardProvider);
        // Keep dashboards context active (don't need to re-set active)
      },
    );

    let list = computed(function () {
      return [toRaw(store.state.currentSelectedDashboard)];
    });

    const currentDashboard = toRaw(store.state.currentSelectedDashboard);

    /**
     * Retrieves the selected date from the query parameters.
     */
    const getSelectedDateFromQueryParams = (params: any) => ({
      valueType: params.period ? "relative" : params.from && params.to ? "absolute" : "relative",
      startTime: params.from ? params.from : null,
      endTime: params.to ? params.to : null,
      relativeTimePeriod: params.period ? params.period : "15m",
    });

    const loadDashboard = async ({ keepTime = false } = {}) => {
      let data = JSON.parse(
        JSON.stringify(
          (await getDashboard(store, route.query.dashboard, route.query.folder ?? "default")) ?? {},
        ),
      );

      currentDashboardData.data = data;

      if (
        !currentDashboardData?.data ||
        typeof currentDashboardData.data !== "object" ||
        !Object.keys(currentDashboardData.data).length
      ) {
        window.removeEventListener("beforeunload", beforeUnloadHandler);
        forceSkipBeforeUnloadListener = true;
        goBack();
        return;
      }

      // Initialize variables manager with dashboard variables
      try {
        await variablesManager.initialize(
          currentDashboardData.data?.variables?.list || [],
          currentDashboardData.data,
          { [currentPanelId.value]: currentTabId.value || "" },
        );

        // Mark current tab and panel as visible so their variables can load
        const tabId = (route.query.tab as string) ?? currentDashboardData.data?.tabs?.[0]?.tabId;
        if (tabId) {
          variablesManager.setTabVisibility(tabId, true);
        }

        // In edit mode, mark the panel as visible
        if (route.query.panelId) {
          variablesManager.setPanelVisibility(route.query.panelId as string, true);
        } else {
          // In add mode (new panel), mark "current_panel" as visible
          // This allows variables scoped to "current_panel" to load
          variablesManager.setPanelVisibility("current_panel", true);
        }

        // Load variable values from URL parameters
        variablesManager.loadFromUrl(route);

        // Commit the URL values immediately so they're used by the chart
        variablesManager.commitAll();

        // Initialize updatedVariablesData with current variable state
        updateCommittedVariables();
      } catch (error) {
        console.error("Error initializing variables manager:", error);
      }

      // if variables data is null, set it to empty list
      if (!(
        currentDashboardData.data?.variables && currentDashboardData.data?.variables?.list.length
      )) {
        variablesData.isVariablesLoading = false;
        variablesData.values = [];
      }

      // Capture initial variable names on first load (only once during mount)
      if (initialVariableNames.value.length === 0) {
        initialVariableNames.value =
          currentDashboardData.data?.variables?.list?.map((v: any) => v.name) || [];
      }

      // Save and keep editing reloads the dashboard without resetting the range the user is looking at.
      if (!keepTime) applyInitialDateTime();
    };

    const applyInitialDateTime = () => {
      // check if route has time related query params
      // if not, take dashboard default time settings
      if (!((route.query.from && route.query.to) || route.query.period)) {
        // if dashboard has relative time settings
        if (
          (currentDashboardData.data?.defaultDatetimeDuration?.type ?? "relative") === "relative"
        ) {
          selectedDate.value = {
            valueType: "relative",
            relativeTimePeriod:
              currentDashboardData.data?.defaultDatetimeDuration?.relativeTimePeriod ?? "15m",
          };
        } else {
          // else, dashboard will have absolute time settings
          selectedDate.value = {
            valueType: "absolute",
            startTime: currentDashboardData.data?.defaultDatetimeDuration?.startTime,
            endTime: currentDashboardData.data?.defaultDatetimeDuration?.endTime,
          };
        }
      } else {
        // take route time related query params
        selectedDate.value = getSelectedDateFromQueryParams(route.query);
      }

      // In edit mode, if panel has panel-specific time, pre-populate the date
      // picker so the user sees the same time context as view mode.
      // Priority: URL panel params > saved panel_time_range > global (already set above)
      if (editMode.value) {
        const panelId = route.query.panelId as string;

        // Priority 1: URL panel-specific params (user changed time in view mode)
        const ptPeriod = route.query[`pt-period.${panelId}`];
        const ptFrom = route.query[`pt-from.${panelId}`];
        const ptTo = route.query[`pt-to.${panelId}`];

        if (ptPeriod) {
          selectedDate.value = {
            valueType: "relative",
            relativeTimePeriod: ptPeriod as string,
          };
        } else if (ptFrom && ptTo) {
          selectedDate.value = {
            valueType: "absolute",
            startTime: parseInt(ptFrom as string),
            endTime: parseInt(ptTo as string),
          };
        } else if (dashboardPanelData.data.config?.panel_time_range) {
          // Priority 2: Panel's saved config time
          const panelTimeRange = dashboardPanelData.data.config.panel_time_range;
          if (panelTimeRange.type === "relative" && panelTimeRange.relativeTimePeriod) {
            selectedDate.value = {
              valueType: "relative",
              relativeTimePeriod: panelTimeRange.relativeTimePeriod,
            };
          } else if (
            panelTimeRange.type === "absolute" &&
            panelTimeRange.startTime &&
            panelTimeRange.endTime
          ) {
            selectedDate.value = {
              valueType: "absolute",
              startTime: panelTimeRange.startTime,
              endTime: panelTimeRange.endTime,
            };
          }
        }
        // Priority 3: global time (already set above, no action needed)
      }
    };

    const isInitialDashboardPanelData = () => {
      return (
        dashboardPanelData.data.description == "" &&
        !dashboardPanelData.data.config.unit &&
        !dashboardPanelData.data.config.unit_custom &&
        dashboardPanelData.data.queries[0].fields.x.length == 0 &&
        dashboardPanelData.data.queries[0].fields?.breakdown?.length == 0 &&
        dashboardPanelData.data.queries[0].fields.y.length == 0 &&
        dashboardPanelData.data.queries[0].fields.z.length == 0 &&
        dashboardPanelData.data.queries[0].fields.filter.conditions.length == 0 &&
        dashboardPanelData.data.queries.length == 1
      );
    };

    watch(
      () => dashboardPanelData.data.type,
      async () => {
        // The custom-chart Save guard reads this list before re-validating; the old type's errors must not block it.
        errorData.errors.splice(0);
        await nextTick();
        chartData.value = JSON.parse(JSON.stringify(dashboardPanelData.data));
        panelEditorRef.value?.initChartData(dashboardPanelData.data, {
          keepQueries: livePreview.isTypedPending.value,
        });
        refreshDateTime();
      },
    );
    const dateTimeForVariables = ref<{
      start_time: Date;
      end_time: Date;
    } | null>(null);

    const setTimeForVariables = () => {
      const date = dateTimePickerRef.value?.getConsumableDateTime();
      const startTime = new Date(date.startTime);
      const endTime = new Date(date.endTime);

      // Update only the variables time object
      dateTimeForVariables.value = {
        start_time: startTime,
        end_time: endTime,
      };
    };
    // A relative range is the same selection whatever "now" it ended at; a calendar one also keys on its zone-dependent start.
    const dateSelectionKey = (date: any) =>
      date?.valueType === "relative"
        ? parseCalendarToken(date.relativeTimePeriod)
          ? `relative:${date.relativeTimePeriod}:${date.startTime}`
          : `relative:${date.relativeTimePeriod}`
        : `absolute:${date?.startTime}:${date?.endTime}`;
    const appliedDateKey = ref<string | null>(null);
    const isTimeChangePending = computed(
      () =>
        appliedDateKey.value !== null &&
        dateSelectionKey(selectedDate.value) !== appliedDateKey.value,
    );

    // With Auto Run off a picked range waits for Apply like any other edit; the first range always applies.
    watch(selectedDate, () => {
      if (isAutoRunOn.value || appliedDateKey.value === null) updateDateTime();
    });
    // Watch for panel-level time configuration changes and update URL
    watch(
      () => dashboardPanelData.data.config?.panel_time_range,
      (newPanelTime) => {
        // Get panel ID (only in edit mode)
        const panelId = route.query.panelId as string;
        if (!panelId) {
          // In create mode, don't update URL with panel time params yet
          // Panel time will be saved with the panel config
          return;
        }

        if (!newPanelTime) {
          // Panel time removed - clear panel time params from URL
          const query = { ...routeQueryBase() };
          delete query[`pt-period.${panelId}`];
          delete query[`pt-from.${panelId}`];
          delete query[`pt-to.${panelId}`];
          syncRouteQuery(query);
          return;
        }

        // Update URL with panel time parameters
        const query = { ...routeQueryBase() };

        if (newPanelTime.type === "relative" && newPanelTime.relativeTimePeriod) {
          // Relative time: pt-period.{panelId}={relativeTimePeriod}
          query[`pt-period.${panelId}`] = newPanelTime.relativeTimePeriod;
          // Remove absolute time params if they exist
          delete query[`pt-from.${panelId}`];
          delete query[`pt-to.${panelId}`];
        } else if (
          newPanelTime.type === "absolute" &&
          newPanelTime.startTime &&
          newPanelTime.endTime
        ) {
          // Absolute time: pt-from.{panelId}={startTime}&pt-to.{panelId}={endTime}
          query[`pt-from.${panelId}`] = newPanelTime.startTime.toString();
          query[`pt-to.${panelId}`] = newPanelTime.endTime.toString();
          // Remove relative time param if it exists
          delete query[`pt-period.${panelId}`];
        }

        syncRouteQuery(query);
      },
      { deep: true },
    );

    // resize the chart when config panel is opened and closed
    watch(
      () => dashboardPanelData.layout.isConfigPanelOpen,
      () => {
        window.dispatchEvent(new Event("resize"));
      },
    );

    // resize the chart when query editor is opened and closed
    watch(
      () => dashboardPanelData.layout.showQueryBar,
      (newValue) => {
        if (!newValue) {
          dashboardPanelData.layout.querySplitter = 41;
        } else {
          if (expandedSplitterHeight.value !== null) {
            dashboardPanelData.layout.querySplitter = expandedSplitterHeight.value;
          }
        }
      },
    );

    const runQuery = (withoutCache = false) => {
      try {
        // PanelEditor.runQuery shows the toast on Apply.
        isValid(true, true, false);

        // An incomplete builder tab must not run; typed queries run as before.
        const builderErrors = collectBuilderTabErrors();
        if (builderErrors.length) {
          panelEditorRef.value?.reportValidationErrors(builderErrors);
          return;
        }

        // should use cache flag
        shouldRefreshWithoutCache.value = withoutCache;
        livePreview.markRunStarted();

        // Commit the current variable values to updatedVariablesData
        // This is what the chart will use for the query
        updateCommittedVariables();

        // copy the data object excluding the reactivity
        chartData.value = JSON.parse(JSON.stringify(dashboardPanelData.data));
        panelEditorRef.value?.initChartData(dashboardPanelData.data);
        refreshDateTime();

        // Call PanelEditor's runQuery if available
        if (panelEditorRef.value) {
          panelEditorRef.value.runQuery(withoutCache);
        }
      } catch (err) {
        // Error during query execution
      }
    };

    const getQueryParamsForDuration = (data: any) => {
      try {
        if (data.valueType === "relative") {
          return {
            period: data.relativeTimePeriod ?? "15m",
          };
        } else if (data.valueType === "absolute") {
          return {
            from: data.startTime,
            to: data.endTime,
            period: null,
          };
        }
        return {};
      } catch (error) {
        return {};
      }
    };

    const updateDateTime = () => {
      if (selectedDate.value && dateTimePickerRef?.value) {
        // CRITICAL: Clear panelRefreshTargets to ensure panel refreshes
        // In add/edit panel mode, when time changes, this panel should always refresh
        panelRefreshTargets.clear();

        // In add/edit panel mode, ALWAYS use global date time picker for chart rendering.
        // Config date time (panel_time_range) is ONLY saved for view mode default.
        // Never use panel_time_range for chart rendering in edit mode.
        const date = dateTimePickerRef.value?.getConsumableDateTime();
        const effectiveTime = {
          start_time: new Date(date.startTime),
          end_time: new Date(date.endTime),
          relativeTimePeriod: date.relativeTimePeriod,
        };

        // Set the effective time for chart rendering
        dashboardPanelData.meta.dateTime = effectiveTime;
        // Keyed from the resolved window: selectedDate.value only gets its startTime backfilled after this call.
        appliedDateKey.value = dateSelectionKey({
          ...selectedDate.value,
          startTime: date.startTime,
        });

        // CRITICAL: Update chartData to trigger PanelSchemaRenderer to re-render
        chartData.value = JSON.parse(JSON.stringify(dashboardPanelData.data));
        panelEditorRef.value?.initChartData(dashboardPanelData.data, {
          keepQueries: livePreview.isTypedPending.value,
        });

        // Variables also use the global time in add/edit mode
        dateTimeForVariables.value = {
          start_time: effectiveTime.start_time,
          end_time: effectiveTime.end_time,
        };
        syncRouteQuery({
          ...routeQueryBase(),
          ...getQueryParamsForDuration(selectedDate.value),
        });
      }
    };

    // A relative range such as "Past 15 Minutes" must end now for every run, not only on Apply.
    const refreshDateTime = () => {
      dateTimePickerRef.value?.refresh();
      updateDateTime();
    };

    const cleanupSessionVariables = () => {
      if (
        variablesCreatedInSession.value.length > 0 &&
        currentDashboardData.data?.variables?.list
      ) {
        currentDashboardData.data.variables.list = currentDashboardData.data.variables.list.filter(
          (v: any) => !variablesCreatedInSession.value.includes(v.name),
        );
      }
      variablesCreatedInSession.value = [];
      variablesWithCurrentPanel.value = [];
    };

    // Session variables are cleaned up by the leave guard, since its Save option still needs them.
    const goBack = async () => {
      return router.push({
        path: "/dashboards/view",
        query: {
          ...routeQueryParamsOnMount,
          org_identifier: store.state.selectedOrganization.identifier,
          dashboard: route.query.dashboard,
          folder: route.query.folder,
          tab: route.query.tab ?? currentDashboardData?.data?.tabs?.[0]?.tabId,
        },
      });
    };

    const beforeUnloadHandler = (e: any) => {
      //check is data updated or not
      if (hasUnsavedChanges()) {
        // Display a confirmation message
        const confirmMessage = t("dashboard.unsavedMessage"); // Some browsers require a return statement to display the message
        e.returnValue = confirmMessage;
        return confirmMessage;
      }
      return;
    };

    // this is used to set to true, when we know we have to force the navigation
    // in cases where org is changed, we need to force a nvaigation, without warning
    let forceSkipBeforeUnloadListener = false;

    /** Carries out the leave dialog's answer; resolves true when the navigation may continue. */
    const resolveLeave = async (choice: PanelLeaveChoice): Promise<boolean> => {
      if (choice === "stay") return false;
      if (choice === "save") {
        leaveSaving.value = true;
        try {
          return await submitPanel("none");
        } finally {
          leaveSaving.value = false;
          leaveDialogOpen.value = false;
        }
      }
      if (choice === "keep") {
        // An explicit Keep draft replaces a kept older draft; a refused write must not lose the edits silently.
        if (!writeSessionDraft(true)) {
          showErrorNotification(t("dashboard.panelDraft.keepFailed"));
          return false;
        }
        draftAutosave.release();
      } else {
        discardDraft();
      }
      // A guard redirect re-runs this guard, which must not ask again.
      panelBaseline = snapshotPanel();
      cleanupSessionVariables();
      return true;
    };

    // The browser percent-encodes characters such as ' that the router keeps raw, so compare parsed forms.
    const normalizedLocation = (location: string) => {
      const resolved = router.resolve(location);
      return `${resolved.path}?${stringifyQuery(resolved.query)}${resolved.hash}`;
    };

    // The leave whose refused Back the hold waits on; a cancelled one is never rolled back.
    let restoreTarget: RouteLocationNormalized | null = null;
    const replayRouteQuery = (awaitRestore = true) => {
      window.removeEventListener("popstate", onHistoryRestored);
      if (editorDisposed || leaveTarget) return;
      historyRestorePending =
        awaitRestore &&
        normalizedLocation(router.options.history.location) !==
          normalizedLocation(router.currentRoute.value.fullPath);
      if (historyRestorePending) {
        window.addEventListener("popstate", onHistoryRestored, { once: true });
        return;
      }
      restoreTarget = null;
      if (deferredRouteQuery) syncRouteQuery(deferredRouteQuery);
    };
    const onHistoryRestored = () => replayRouteQuery();

    // A redirect carries the original leave in redirectedFrom and never ends it through afterEach.
    const isLeave = (target: RouteLocationNormalized, leave: RouteLocationNormalized | null) =>
      !!leave && (target === leave || target.redirectedFrom === leave);

    // A guard settling late must not end the leave a newer navigation has started.
    const endLeave = (target: RouteLocationNormalized, failure?: NavigationFailure) => {
      const cancelled = isNavigationFailure(failure, NavigationFailureType.cancelled);
      if (cancelled && historyRestorePending && isLeave(target, restoreTarget)) {
        replayRouteQuery(false);
        return;
      }
      if (!isLeave(target, leaveTarget)) return;
      restoreTarget = leaveTarget;
      leaveTarget = null;
      replayRouteQuery(!cancelled);
    };

    let pendingLeave: { to: RouteLocationNormalized; next: NavigationGuardNext } | null = null;
    const takePendingLeave = (to: RouteLocationNormalized, next: NavigationGuardNext) => {
      const latest = pendingLeave ?? { to, next };
      pendingLeave = null;
      return latest;
    };

    // Kept after next(): the navigation stays pending while the next view loads.
    const allowLeave = (to: RouteLocationNormalized, next: () => void) => {
      leaveTarget = to;
      next();
    };

    onBeforeRouteLeave(async (to, from, next) => {
      // check if it is a force navigation, then allow
      if (forceSkipBeforeUnloadListener) {
        allowLeave(to, next);
        return;
      }
      // The old session is already dead and its drafts stay, so the panel is kept as after an expired session.
      if (draftSignOutForced.value) {
        onLeaveChoice("stay");
        draftAutosave.flush();
        allowLeave(to, next);
        return;
      }

      if (from.path !== "/dashboards/add_panel" || !hasUnsavedChanges()) {
        // Edits that were undone must not leave their earlier draft behind.
        draftAutosave.flush();
        cleanupSessionVariables();
        allowLeave(to, next);
        return;
      }

      // vue-router has already cancelled the older navigation, so the open dialog answers the newer one.
      if (pendingLeave) {
        // next(false) here would roll a superseded Back's URL back under the newer navigation.
        pendingLeave.next();
        pendingLeave = { to, next };
        leaveTarget = to;
        return;
      }

      pendingLeave = { to, next };
      leaveTarget = to;
      let leave: boolean;
      try {
        leave = await resolveLeave(await askLeave());
      } catch (error) {
        const latest = takePendingLeave(to, next);
        if (latest.to === to) endLeave(to);
        else latest.next(false);
        throw error;
      }
      const latest = takePendingLeave(to, next);
      if (leave) {
        latest.next();
        return;
      }
      latest.next(false);
      endLeave(latest.to);
    });
    // Only the navigation this guard let through counts; a success off the editor unmounts it instead.
    const stopLeaveFailureReset = router.afterEach((to, from, failure) => {
      if (failure || to.path === from.path) endLeave(to, failure || undefined);
    });
    // A navigation that throws, such as a view chunk failing to load, never reaches afterEach.
    const stopLeaveErrorReset = router.onError((_error, to) => {
      endLeave(to);
    });
    onBeforeUnmount(() => {
      stopLeaveFailureReset();
      stopLeaveErrorReset();
      window.removeEventListener("popstate", onHistoryRestored);
    });
    const panelTitle = computed(() => {
      return { title: dashboardPanelData.data.title };
    });

    //validate the data
    const isValid = (onlyChart = false, isFieldsValidationRequired = true, notify = true) => {
      const errors = errorData.errors;
      errors.splice(0);
      const dashboardData = dashboardPanelData;

      // check if name of panel is there
      if (!onlyChart) {
        if (dashboardData.data.title == null || dashboardData.data.title.trim() == "") {
          errors.push(t("dashboard.addPanel.nameOfPanelRequired"));
        }
      }

      // will push errors in errors array
      validatePanel(errors, isFieldsValidationRequired);

      if (errors.length && notify) {
        // This view's `errorData` is rendered nowhere, so the toast is all the user gets.
        showErrorNotification(raw(errors.join(", ")));
      }

      if (errors.length) {
        return false;
      } else {
        return true;
      }
    };

    const rememberPanelStream = () => {
      const fields = dashboardPanelData.data.queries?.find(
        (query: any) => query?.fields?.stream,
      )?.fields;
      if (!fields) return;
      saveDashboardPanelStream(
        store.state.selectedOrganization.identifier,
        fields.stream_type,
        fields.stream,
      );
    };

    const stayInEditor = async (wasNew: boolean) => {
      if (wasNew) {
        editMode.value = true;
        draftPanelId = String(dashboardPanelData.data.id);
        // A same-route replace runs no leave guard, so the new panel moves to edit mode without a prompt.
        await router.replace({ query: { ...route.query, panelId: draftPanelId } });
      }
      // Reloaded so variables and the dashboard version used by the conflict check match the server.
      await loadDashboard({ keepTime: true });
      draftBasePanel = JSON.parse(JSON.stringify(dashboardPanelData.data));
      panelBaseline = snapshotPanel();
      showPositiveNotification(t("toastMessages.dashboard.panelSaved"));
    };

    const finishPanelSave = async (dashId: string, mode: PanelSaveMode = "view") => {
      const wasNew = !editMode.value;
      rememberPanelStream();
      analytics.track("dashboard_panel_saved", {
        chart_type: dashboardPanelData.data.type,
        is_new: wasNew,
        ...(mode === "stay" ? { stay: true } : {}),
      });

      discardDraft();
      if (mode !== "stay") isUnsavedTrackingActive = false;

      // The author sees the value just saved, not an older view-mode override of this panel.
      clearExemplarOverride(
        exemplarOverrideKey(
          store.state.selectedOrganization.identifier,
          dashId,
          String(dashboardPanelData.data.id),
        ),
      );

      // Clear variables created during session since panel is being saved
      variablesCreatedInSession.value = [];
      variablesWithCurrentPanel.value = [];

      if (mode === "stay") return stayInEditor(wasNew);
      // The leave dialog's own navigation continues once this resolves.
      if (mode === "none") return;

      await nextTick();
      await router.push({
        path: "/dashboards/view",
        query: {
          ...routeQueryParamsOnMount,
          org_identifier: store.state.selectedOrganization.identifier,
          dashboard: dashId,
          folder: route.query.folder ?? "default",
          tab: route.query.tab ?? currentDashboardData.data.tabs[0].tabId,
        },
      });
    };

    const onPanelConflictResolved = async (dashId: string, outcome: ConflictOutcome) => {
      // Reload discards my edit, so the editor must not prompt; the view then shows exactly what is saved.
      if (outcome === "reloaded") {
        isUnsavedTrackingActive = false;
        discardDraft();
        await goBack();
        return;
      }
      // Whatever mode started the save, a resolved conflict lands on the dashboard view.
      await finishPanelSave(dashId);
    };

    /** Resolves true once the panel is saved; false on validation errors, failures and conflicts. */
    const savePanelChangesToDashboard = async (
      dashId: string,
      mode: PanelSaveMode = "view",
    ): Promise<boolean> => {
      // Left generic: these can be a stale error from an earlier run of the same chart type.
      if (dashboardPanelData.data.type === "custom_chart" && errorData.errors.length > 0) {
        showErrorNotification(t("dashboard.addPanel.fixErrors"));
        return false;
      }
      if (!isValid(false, true)) {
        return false;
      }

      try {
        if (editMode.value) {
          // If variables were created during edit session, we need to save them too
          if (variablesCreatedInSession.value.length > 0) {
            // Update variables with "current_panel" to use the actual panel ID
            const currentPanelIdValue = route.query.panelId as string;

            variablesWithCurrentPanel.value.forEach((variableName) => {
              const variable = currentDashboardData.data?.variables?.list?.find(
                (v: any) => v.name === variableName,
              );
              if (variable && variable.panels && currentPanelIdValue) {
                const index = variable.panels.indexOf("current_panel");
                if (index !== -1) {
                  variable.panels[index] = currentPanelIdValue;
                }
              }
            });

            // Same any-tab lookup as loading: a panel moved to another tab must not save as variables only.
            const found = findPanelById(
              currentDashboardData.data,
              dashboardPanelData.data.id,
              route.query.tab ?? currentDashboardData.data.tabs[0].tabId,
            );
            if (!found) {
              showErrorNotification(t("dashboard.panelDraft.panelMissingOnSave"));
              return false;
            }
            found.tab.panels[found.index] = dashboardPanelData.data;

            // Save the entire dashboard (including new variables and updated panel)
            const errorMessageOnSave = await updateDashboard(
              store,
              store.state.selectedOrganization.identifier,
              dashId,
              currentDashboardData.data,
              route.query.folder ?? "default",
            );

            if (errorMessageOnSave instanceof Error) {
              errorData.errors.push(
                t("dashboard.addPanel.errorSavingPanelConfig", {
                  message: errorMessageOnSave.message,
                }),
              );
              return false;
            }
          } else {
            // No new variables, just update the panel
            const errorMessageOnSave = await updatePanel(
              store,
              dashId,
              dashboardPanelData.data,
              route.query.folder ?? "default",
              route.query.tab ?? currentDashboardData.data.tabs[0].tabId,
            );
            if (errorMessageOnSave instanceof Error) {
              errorData.errors.push(
                t("dashboard.addPanel.errorSavingPanelConfig", {
                  message: errorMessageOnSave.message,
                }),
              );
              return false;
            }
          }
        } else {
          const panelId = "Panel_ID" + Math.floor(Math.random() * (99999 - 10 + 1)) + 10;

          dashboardPanelData.data.id = panelId;
          chartData.value = JSON.parse(JSON.stringify(dashboardPanelData.data));
          panelEditorRef.value?.initChartData(dashboardPanelData.data);

          // Replace "current_panel" with actual panel ID in variables before saving
          if (variablesWithCurrentPanel.value.length > 0) {
            variablesWithCurrentPanel.value.forEach((variableName) => {
              const variable = currentDashboardData.data?.variables?.list?.find(
                (v: any) => v.name === variableName,
              );
              if (variable && variable.panels) {
                variable.panels = variable.panels.map((id: string) =>
                  id === "current_panel" ? panelId : id,
                );
              }
            });
          }

          // Prepare variables to update (if any were created during this session)
          const variablesToUpdate =
            variablesCreatedInSession.value.length > 0
              ? {
                  variableNames: variablesCreatedInSession.value,
                  newPanelId: panelId,
                }
              : undefined;

          // Prepare list of new variable objects to add to dashboard
          const newVariablesList =
            variablesCreatedInSession.value.length > 0
              ? variablesCreatedInSession.value
                  .map((name: string) =>
                    currentDashboardData.data?.variables?.list?.find((v: any) => v.name === name),
                  )
                  .filter((v: any) => v !== undefined)
              : undefined;

          const errorMessageOnSave = await addPanel(
            store,
            dashId,
            dashboardPanelData.data,
            route.query.folder ?? "default",
            route.query.tab ?? currentDashboardData.data.tabs[0].tabId,
            variablesToUpdate,
            newVariablesList,
          );
          if (errorMessageOnSave instanceof Error) {
            errorData.errors.push(
              t("dashboard.addPanel.errorSavingPanelConfig2", {
                message: errorMessageOnSave.message,
              }),
            );
            return false;
          }
        }
        await finishPanelSave(dashId, mode);
        return true;
      } catch (error: any) {
        if (saveConflict.isConflict(error)) {
          void saveConflict.openConflict({
            dashboardId: dashId,
            folderId: (route.query.folder as string) ?? "default",
            mine:
              editMode.value && variablesCreatedInSession.value.length > 0
                ? currentDashboardData.data
                : undefined,
            panelId: String(dashboardPanelData.data.id),
            change: t(
              editMode.value
                ? "dashboard.saveConflict.change.editedPanel"
                : "dashboard.saveConflict.change.addedPanel",
              {
                name: dashboardPanelData.data.title,
              },
            ),
            onResolved: (outcome) => onPanelConflictResolved(dashId, outcome),
          });
        } else {
          showErrorNotification(
            error?.message ??
              (editMode.value
                ? t("dashboard.addPanel.errorUpdatingPanel")
                : t("dashboard.addPanel.errorCreatingPanel")),
            {
              timeout: 2000,
            },
          );
        }
        return false;
      }
    };

    const expandedSplitterHeight = ref(null);

    const handleChartApiError = (errorMsg: any) => {
      const errorText = typeof errorMsg === "string" ? errorMsg : (errorMsg?.message ?? "");

      if (errorText) {
        errorMessage.value = errorText;
        const errorList = errorData.errors ?? [];
        errorList.splice(0);
        errorList.push(errorText);
      } else {
        errorMessage.value = "";
      }

      // Locate the offending token in the query and squiggle it in the editor
      // (shares the central engine; message text carries the DataFusion detail).
      if (!errorText) {
        dashboardSqlErrorRanges.value = [];
      } else {
        const idx = dashboardPanelData.layout.currentQueryIndex;
        const currentQuery = dashboardPanelData.data.queries?.[idx];
        rangesFromServerError({
          message: errorText,
          sqlMode: dashboardPanelData.data.queryType === "sql",
          query: currentQuery?.query,
          streamName: currentQuery?.fields?.stream,
        }).then((ranges) => {
          dashboardSqlErrorRanges.value = ranges;
        });
      }
    };

    const onDataZoom = (event: any) => {
      const selectedDateObj = {
        start: new Date(event.start),
        end: new Date(event.end),
      };
      // Truncate seconds and milliseconds from the dates
      selectedDateObj.start.setSeconds(0, 0);
      selectedDateObj.end.setSeconds(0, 0);

      // Compare the truncated dates
      if (selectedDateObj.start.getTime() === selectedDateObj.end.getTime()) {
        // Increment the end date by 1 minute
        selectedDateObj.end.setMinutes(selectedDateObj.end.getMinutes() + 1);
      }

      // set it as a absolute time
      dateTimePickerRef?.value?.setCustomDate("absolute", selectedDateObj);
    };

    // [START] cancel running queries

    //reactive object for loading state of variablesData and panels
    const variablesAndPanelsDataLoadingState = reactive({
      variablesData: {},
      panels: {},
      searchRequestTraceIds: {},
    });

    // provide variablesAndPanelsDataLoadingState to share data between components
    provide("variablesAndPanelsDataLoadingState", variablesAndPanelsDataLoadingState);

    // provide runQuery to allow child components (like QueryEditor AI bar) to trigger query execution
    provide("runQuery", runQuery);

    const searchRequestTraceIds = computed(() => {
      const searchIds = Object.values(
        variablesAndPanelsDataLoadingState.searchRequestTraceIds,
      ).filter((item: any) => item.length > 0);

      return searchIds.flat() as string[];
    });
    const { traceIdRef, cancelQuery } = useCancelQuery(t);

    const cancelAddPanelQuery = () => {
      traceIdRef.value = searchRequestTraceIds.value;
      cancelQuery();
    };

    const disable = ref(false);

    watch(variablesAndPanelsDataLoadingState, () => {
      const panelsValues = Object.values(variablesAndPanelsDataLoadingState.panels);
      disable.value = panelsValues.some((item: any) => item === true);
    });

    const onApplyBtnClick = () => {
      if (searchRequestTraceIds.value.length > 0) {
        cancelAddPanelQuery();
      } else {
        runQuery();
      }
    };

    // [END] cancel running queries

    const debouncedUpdateChartConfig = debounce((newVal) => {
      if (!isEqual(chartData.value, newVal)) {
        const configNeedsApiCall = checkIfConfigChangeRequiredApiCallOrNot(chartData.value, newVal);

        if (!configNeedsApiCall) {
          chartData.value = JSON.parse(JSON.stringify(newVal));
          panelEditorRef.value?.initChartData(newVal, {
            keepQueries: livePreview.isTypedPending.value,
          });

          window.dispatchEvent(new Event("resize"));
        }
      }
    }, 1000);

    watch(() => dashboardPanelData.data, debouncedUpdateChartConfig, {
      deep: true,
    });
    // [START] ai chat

    // [START] AI Context Handler

    const registerAiContextHandler = () => {
      registerAiChatHandler(getContext);
    };

    const getContext = async () => {
      try {
        const isAddPanelPage = router.currentRoute.value.name === "addPanel";

        const isStreamSelectedInDashboardPage =
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
            .stream;

        if (!isAddPanelPage || !isStreamSelectedInDashboardPage) {
          return "";
        }

        const payload: Record<string, unknown> = {};

        const stream =
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
            .stream;

        const streamType =
          dashboardPanelData.data.queries[dashboardPanelData.layout.currentQueryIndex].fields
            .stream_type;

        if (!streamType || !stream?.length) {
          return "";
        }

        const schema = await getStream(stream, streamType, true);

        payload["stream_name"] = stream;
        payload["schema"] = schema.uds_schema || schema.schema || [];

        return payload;
      } catch (error) {
        console.error("Error in getContext for add panel page", error);
        return "";
      }
    };

    const removeAiContextHandler = () => {
      removeAiChatHandler();
    };

    // [END] AI Context Handler

    // Computed properties for current tab and panel IDs
    const currentTabId = computed(() => {
      return (route.query.tab as string) ?? currentDashboardData.data?.tabs?.[0]?.tabId;
    });

    const currentPanelId = computed(() => {
      // In edit mode, use the panelId from query params
      if (editMode.value && route.query.panelId) {
        return route.query.panelId as string;
      }
      // In add mode, use "current_panel" as the panel ID before the panel is saved
      // This allows variables scoped to "current_panel" to be visible
      return dashboardPanelData.data.id || "current_panel";
    });

    const titleSuggestions = computed(() =>
      getVariableSuggestions(currentDashboardData.data?.variables?.list, t, {
        tabId: currentTabId.value,
        panelId: currentPanelId.value,
      }),
    );

    const getLiveVariables = (): any[] => {
      if (variablesManager && variablesManager.variablesData.isInitialized) {
        return variablesManager.getVariablesForPanel(
          currentPanelId.value,
          currentTabId.value || "",
        );
      }
      return variablesData.values ?? [];
    };

    // Only builder-mode tabs; typed SQL/PromQL keeps the toast-then-run behaviour of Apply.
    const collectBuilderTabErrors = (): string[] => {
      const errors: string[] = [];
      const panel = dashboardPanelData.data;
      // An alert list reads the alerts API, so its empty builder query is not a missing query.
      if (panel.type === "alert-list") return errors;
      const labels = panelAxisLabels(t, panel.type);
      panel.queries.forEach((query: any, index: number) => {
        if (query?.customQuery) return;
        validateSQLPanelFields(t, panel, index, labels.x, labels.y, errors, true, "dashboard");
        if (panel.queryType !== "promql") validateJoinFields(t, query?.joins, errors);
        // A query the builder left empty on purpose says why, not that it is empty.
        const rejection = builderQueryRejection(t, dashboardPanelData, query);
        if (rejection) {
          errors.push(rejection);
        } else if ((query?.query ?? "").trim() === "") {
          errors.push(t("dashboard.utils.queryIsEmpty", { index: index + 1 }));
        }
      });
      return errors;
    };

    // Collected locally so the live check never writes the shared error list or toasts.
    const collectBuilderErrors = (): string[] => {
      const errors: string[] = [];
      validatePanel(errors, true);
      // A half-built filter waits even when the SQL drops it, or the live run would show unfiltered data.
      dashboardPanelData.data.queries.forEach((query: any) => {
        if (query?.customQuery) return;
        validateConditions(t, query?.fields?.filter?.conditions ?? [], errors);
      });
      return [...errors, ...collectBuilderTabErrors()];
    };

    const isBuilderValidSilently = () => collectBuilderErrors().length === 0;

    const runLivePreview = () => {
      updateCommittedVariables();
      chartData.value = JSON.parse(JSON.stringify(dashboardPanelData.data));
      panelEditorRef.value?.initChartData(dashboardPanelData.data);
      refreshDateTime();
      // The editor's own run records what was loaded (e.g. the sparkline), so Apply stops showing it as pending.
      panelEditorRef.value?.runQuery();
    };

    // Same switch as the dashboard's Auto Run: ZO_AUTO_QUERY_ENABLED plus the user's on/off choice.
    const { isAutoRunAvailable, isAutoRunOn, toggleAutoRun } = useAutoRunToggle();

    const livePreview = usePanelLivePreview({
      panel: () => dashboardPanelData.data,
      applied: () => panelEditorRef.value?.chartData,
      liveVariables: getLiveVariables,
      committedVariables: () => updatedVariablesData.values,
      isBuilderValid: isBuilderValidSilently,
      isLoading: disable,
      run: runLivePreview,
      pendingApply: () =>
        (panelEditorRef.value?.sparklinePendingApply ?? false) || isTimeChangePending.value,
      autoRun: () => isAutoRunOn.value,
    });

    // Turning Auto Run back on applies a range picked while it was off.
    watch(isAutoRunOn, (on) => {
      if (on && isTimeChangePending.value) refreshDateTime();
    });

    const isOutDated = computed(() => livePreview.isPending.value);

    const applyVariant = computed(() => {
      // Only enterprise can cancel a query, so only there does Apply turn into a red Cancel.
      if (config.isEnterprise === "true" && searchRequestTraceIds.value.length > 0) {
        return "destructive";
      }
      return livePreview.isPending.value ? "pending" : "primary";
    });

    const showApplyMenu = computed(
      () => config.isEnterprise === "true" || isAutoRunAvailable.value,
    );

    const applyTooltip = computed(() => {
      switch (livePreview.applyState.value) {
        case "typed":
          return t("panel.applyTooltipTyped");
        case "slow":
          return t("panel.applyTooltipSlow");
        case "pending":
          return t("panel.applyTooltipPending");
        case "incomplete":
          return t("panel.applyTooltipIncomplete");
        default:
          return t("panel.applyTooltipRefresh");
      }
    });

    /**
     * Opens the Add Variable panel
     */
    const handleOpenAddVariable = () => {
      selectedVariableToEdit.value = null;
      isAddVariableOpen.value = true;
    };

    /**
     * Closes the Add Variable panel without saving changes
     */
    const handleCloseAddVariable = () => {
      isAddVariableOpen.value = false;
      selectedVariableToEdit.value = null;
      // Don't reload dashboard - user is canceling/discarding the variable creation
    };

    /**
     * Handles saving a variable - reloads dashboard to reflect the saved variable
     */
    const handleSaveVariable = async (payload: any) => {
      const { variableData, isEdit, oldVariableName } = payload || {};

      // If payload is missing, return (should not happen)
      if (!variableData) {
        return;
      }

      if (!currentDashboardData.data.variables) {
        currentDashboardData.data.variables = { list: [] };
      }

      const variablesList = currentDashboardData.data.variables.list;

      if (isEdit) {
        // Find and update
        const index = variablesList.findIndex((v: any) => v.name === oldVariableName);
        if (index !== -1) {
          variablesList[index] = variableData;
          // Also update tracking
          if (
            variablesCreatedInSession.value.includes(oldVariableName) &&
            oldVariableName !== variableData.name
          ) {
            const trackIndex = variablesCreatedInSession.value.indexOf(oldVariableName);
            variablesCreatedInSession.value[trackIndex] = variableData.name;
          }
          if (
            variablesWithCurrentPanel.value.includes(oldVariableName) &&
            oldVariableName !== variableData.name
          ) {
            const trackIndex = variablesWithCurrentPanel.value.indexOf(oldVariableName);
            variablesWithCurrentPanel.value[trackIndex] = variableData.name;
          }
        }
      } else {
        // Add new
        variablesList.push(variableData);
        // Track
        if (!variablesCreatedInSession.value.includes(variableData.name)) {
          variablesCreatedInSession.value.push(variableData.name);
        }
      }

      isAddVariableOpen.value = false;

      // Update variablesWithCurrentPanel tracking
      const usesCurrentPanel = variableData.panels && variableData.panels.includes("current_panel");
      if (usesCurrentPanel) {
        if (!variablesWithCurrentPanel.value.includes(variableData.name)) {
          variablesWithCurrentPanel.value.push(variableData.name);
        }
      } else {
        // If it was tracked but no longer uses current_panel, remove it
        const idx = variablesWithCurrentPanel.value.indexOf(variableData.name);
        if (idx !== -1) {
          variablesWithCurrentPanel.value.splice(idx, 1);
        }
      }

      selectedVariableToEdit.value = null;

      await reinitializeVariables();

      // The VariablesValueSelector components should automatically pick up
      // the new variables from the manager through their computed properties
    };

    const reinitializeVariables = async () => {
      const variablesList = currentDashboardData.data?.variables?.list ?? [];
      // Re-initialize manager with updated list
      await variablesManager.initialize(variablesList, currentDashboardData.data);

      // Restore visibility
      // 1. Tab visibility
      const tabId = currentTabId.value;
      if (tabId) {
        variablesManager.setTabVisibility(tabId, true);
      }

      // 2. Panel visibility (Edit Mode)
      if (editMode.value && route.query.panelId) {
        variablesManager.setPanelVisibility(route.query.panelId as string, true);
      } else {
        // 3. Panel visibility (Add Mode - current_panel)
        // In add mode, mark "current_panel" as visible so variables can load
        variablesManager.setPanelVisibility("current_panel", true);
      }

      // 4. Additionally, if any variable uses "current_panel", ensure it's visible
      if (variablesWithCurrentPanel.value.length > 0) {
        variablesManager.setPanelVisibility("current_panel", true);
      }

      // 5. Trigger variable data reload to ensure new variables are displayed
      // Wait for Vue to process the manager updates
      await nextTick();
    };

    /** A new-panel draft is saved into the tab it was written in, while that tab still exists. */
    const moveNewDraftToItsTab = async (draft: PanelDraft) => {
      const tabId = draft.tabId;
      if (editMode.value || !tabId || tabId === currentTabId.value) return;
      const tabs = currentDashboardData.data?.tabs ?? [];
      if (!tabs.some((tab: any) => tab?.tabId == tabId)) return;
      await router.replace({ query: { ...route.query, tab: tabId } });
      variablesManager.setTabVisibility(tabId, true);
    };

    /** Adds back the draft's session variables whose names are still free on the dashboard. */
    const restoreSessionVariables = async (draft: PanelDraft) => {
      const stored = draft.sessionVariables ?? [];
      if (!stored.length) return;
      if (!currentDashboardData.data.variables) {
        currentDashboardData.data.variables = { list: [] };
      }
      const list = currentDashboardData.data.variables.list;
      let skipped = 0;
      stored.forEach((variable: any) => {
        if (list.some((v: any) => v.name === variable.name)) {
          skipped++;
          return;
        }
        list.push(JSON.parse(JSON.stringify(variable)));
        variablesCreatedInSession.value.push(variable.name);
      });
      variablesWithCurrentPanel.value = (draft.variablesWithCurrentPanel ?? []).filter((name) =>
        variablesCreatedInSession.value.includes(name),
      );
      if (skipped) {
        showInfoNotification(
          t("dashboard.panelDraft.variablesSkipped", { count: skipped }, skipped),
        );
      }
      if (skipped < stored.length) await reinitializeVariables();
    };

    // ── Keyboard shortcuts ────────────────────────
    useShortcuts([
      {
        id: "panelEditorRun",
        handler: () => runQuery(false),
      },
      {
        id: "panelEditorSave",
        // Form-driven like the header Save, but the editor stays open afterwards.
        handler: () => saveAndStay(),
      },
      {
        id: "panelEditorBack",
        handler: () => goBack(),
      },
      {
        id: "panelEditorQueryInspector",
        handler: () => {
          if (isInputFocused()) return;
          showViewPanel.value = true;
        },
      },
    ]);

    return {
      t,
      titleSuggestions,
      isMobile,
      updateDateTime,
      goBack,
      savePanelChangesToDashboard,
      runQuery,
      expandedSplitterHeight,
      currentDashboard,
      list,
      dashboardPanelData,
      chartData,
      editMode,
      selectedDate,
      appliedDateKey,
      isTimeChangePending,
      errorData,
      handleChartApiError,
      variablesDataUpdated,
      currentDashboardData,
      variablesData,
      liveVariablesData,
      updatedVariablesData,
      onSave,
      form,
      isSavingPanel,
      resetAggregationFunction,
      isOutDated,
      store,
      dateTimePickerRef,
      showViewPanel,
      metaDataValue,
      metaData,
      panelTitle,
      onDataZoom,
      showTutorial,
      queryParams: route.query as any,
      initialVariableValues,
      lastTriggeredAt,
      handleLastTriggeredAtUpdate,
      searchRequestTraceIds,
      cancelAddPanelQuery,
      disable,
      config,
      panelAutoName,
      setTimeForVariables,
      dateTimeForVariables,
      seriesData,
      onApplyBtnClick,
      livePreview,
      isBuilderValidSilently,
      isAutoRunAvailable,
      isAutoRunOn,
      toggleAutoRun,
      showApplyMenu,
      applyVariant,
      applyTooltip,
      shouldRefreshWithoutCache,
      maxQueryRangeWarning,
      limitNumberOfSeriesWarningMessage,
      errorMessage,
      isAddVariableOpen,
      selectedVariableToEdit,
      handleOpenAddVariable,
      handleCloseAddVariable,
      handleSaveVariable,
      currentTabId,
      currentPanelId,
      panelEditorRef,
      dashboardDataForPanelEditor,
      submitPanel,
      saveAndStay,
      draftsEnabled,
      draftSigningOut,
      draftSignOutDiscardOnly,
      signOutOtherDrafts,
      restoreDraft,
      restoreDialogOpen,
      restoreChangedOnServer,
      onRestoreChoice,
      leaveDialogOpen,
      leaveSaving,
      onLeaveChoice,
    };
  },
  methods: {
    goBackToDashboardList() {
      this.goBack();
    },
  },
});
</script>
