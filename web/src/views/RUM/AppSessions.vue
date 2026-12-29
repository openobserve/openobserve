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
  <div class="sessions_page flex min-h-0 flex-1 flex-col overflow-hidden">
    <template v-if="isRumEnabled || isSessionReplayEnabled">
      <div>
        <div
          class="bg-card-glass-bg border-border-default px-page-edge border-b py-1.5"
          data-drawer-anchor="rum-sessions-toolbar"
        >
          <div class="flex items-start gap-1 max-lg:flex-wrap @max-4xl/page:flex-wrap">
            <!-- Query editor (flex-grow to fill available space) -->
            <div
              class="relative min-w-0 flex-1 max-md:min-w-[calc(100%-2.5rem)] md:max-lg:basis-full md:@max-4xl/page:basis-full"
            >
              <QueryEditor
                ref="sessionQueryEditorRef"
                editor-id="session-replay-query-editor"
                :class="[
                  'border',
                  'solid',
                  'border-card-glass-border',
                  'p-1',
                  'rounded-default',
                  'overflow-y-auto',
                  queryEditorHeight,
                ]"
                v-model:query="sessionState.data.editorValue"
                :debounce-time="100"
                :filter-mode="true"
                :keywords="effectiveKeywords"
                :suggestions="effectiveSuggestions"
                :field-value-resolver="resolveFieldValues"
                @focus="onQueryEditorFocus"
                @blur="onQueryEditorBlur"
                @update:query="updateAutoComplete"
              />
              <div
                v-if="!sessionState.data.editorValue && !editorFocused"
                class="query-editor-placeholder-overlay pointer-events-none absolute top-0 right-0 bottom-0 left-0 z-1 flex items-start ps-[2.15rem] pe-2 pt-0.75 pb-0 select-none"
              >
                <span class="query-editor-placeholder-typewriter">{{ editorPlaceholder }}</span>
              </div>
            </div>

            <!-- Controls on the right -->
            <div
              class="flex shrink-0 items-start gap-1 max-md:contents md:max-lg:ms-auto md:@max-4xl/page:ms-auto"
            >
              <OButton
                variant="outline"
                size="icon-toolbar"
                icon-left="menu"
                class="md:hidden"
                data-test="rum-sessions-mobile-fields-btn"
                @click="mobileFieldsOpen = true"
              >
                <OTooltip :content="t('search.showFields')" />
              </OButton>
              <SyntaxGuide />
              <DateTime
                :key="datePickerKey"
                auto-apply
                menu-align="end"
                class="max-md:[&_.date-time-label]:hidden"
                :default-type="sessionState.data.datetime.valueType"
                :default-absolute-time="{
                  startTime: sessionState.data.datetime.startTime,
                  endTime: sessionState.data.datetime.endTime,
                }"
                :default-relative-time="sessionState.data.datetime.relativeTimePeriod"
                data-test="logs-search-bar-date-time-dropdown"
                @on:date-change="updateDateChange"
              />
              <!-- Run query button -->
              <OButton
                data-test="sessions-run-query-button"
                variant="primary"
                size="sm-toolbar"
                :title="t('metrics.runQuery')"
                @click="runQuery"
                class="shrink-0"
              >
                {{ t("metrics.runQuery") }}
              </OButton>
              <OTableColumnToggle
                :columns="tableColumns"
                :column-visibility="columnVisibility"
                @update:column-visibility="setColumnVisibility"
              />
              <!-- Refresh button -->
              <OButton
                variant="outline"
                size="icon-toolbar"
                icon-left="refresh"
                :loading="isLoading.length > 0"
                data-test="rum-app-sessions-refresh-btn"
                class="shrink-0 max-md:hidden"
                @click="runQuery"
              >
                <OTooltip
                  side="bottom"
                  :content="t('common.refresh')"
                  shortcut-id="rumSessionsRefresh"
                />
              </OButton>
              <ShareButton
                ref="shareButtonRef"
                data-test="rum-app-sessions-share-link-btn"
                :url="shareUrl"
                variant="outline"
                size="icon-toolbar"
                shortcut-id="rumSessionsCopyUrl"
                class="shrink-0"
              />
            </div>
            <!-- end controls -->
          </div>
          <!-- end flex row -->
        </div>
        <!-- end card-container -->
      </div>
      <!-- end toolbar wrapper -->

      <ODrawer
        v-if="isMobile"
        v-model:open="mobileFieldsOpen"
        side="left"
        :width="80"
        bleed
        :title="t('search.showFields')"
        anchor='[data-drawer-anchor="rum-sessions-toolbar"]'
        data-test="rum-sessions-mobile-fields-drawer"
      >
        <StreamFieldPanel :capabilities="FIELD_PANEL_CAPABILITIES" :source="fieldSource" />
      </ODrawer>
      <OSplitter
        class="logs-horizontal-splitter min-h-0 flex-1"
        v-model="splitterModel"
        unit="px"
        :horizontal="false"
        :limits="isMobile ? [0, 0] : undefined"
      >
        <template #before>
          <div
            v-if="!isMobile"
            class="bg-surface-panel border-border-default h-full overflow-auto border-e py-1"
          >
            <StreamFieldPanel :capabilities="FIELD_PANEL_CAPABILITIES" :source="fieldSource" />
          </div>
        </template>
        <template #after>
          <div class="flex h-full min-h-0 flex-col">
            <!-- KPI summary strip -->
            <div class="bg-card-glass-bg border-border-default border-b">
              <SessionsMetricsStrip
                :total="kpiMetrics.total"
                :error-sessions="kpiMetrics.errorSessions"
                :frustrated-sessions="kpiMetrics.frustratedSessions"
                :bounced-sessions="kpiMetrics.bouncedSessions"
                :bounce-base="kpiMetrics.bounceBase"
                :avg-duration-ms="kpiMetrics.avgDurationMs"
                :median-duration-ms="kpiMetrics.medianDurationMs"
                :totals-pending="windowTotalsPending"
                :page-pending="isLoading.length > 0"
                :sessions-delta-pct="kpiDeltas?.sessionsPct ?? null"
                :errors-delta="kpiDeltas?.errors ?? null"
                :frustrated-delta="kpiDeltas?.frustrated ?? null"
                :active-card="activeMetricCard"
                @select="handleMetricSelect"
              />

              <!-- One actionable insight for the current window, when one exists -->
              <div v-if="topInsight" class="px-page-edge pb-2">
                <SessionsInsightBanner
                  :insight="topInsight"
                  @apply="applyInsightFilter(topInsight)"
                  @filter="filterSessionsByInsightError(topInsight)"
                  @open-error-tracking="openInsightInErrorTracking(topInsight)"
                />
              </div>

              <!-- Segment filters -->
              <div
                class="px-page-edge flex flex-wrap items-center gap-4 pb-2"
                data-test="rum-app-sessions-segment-filters"
              >
                <OToggleGroup
                  :model-value="healthSegment"
                  type="single"
                  :label="t('rum.health')"
                  label-position="left"
                  @update:model-value="(v: any) => pickSegment('health', v)"
                >
                  <OToggleGroupItem value="all" size="xs" data-test="rum-app-sessions-health-all">{{
                    t("rum.all")
                  }}</OToggleGroupItem>
                  <OToggleGroupItem
                    value="errors"
                    size="xs"
                    data-test="rum-app-sessions-health-errors"
                    >{{ t("rum.withErrors")
                    }}{{ segmentCount(sessionsSummary.errorSessions) }}</OToggleGroupItem
                  >
                  <OToggleGroupItem
                    value="frustrated"
                    size="xs"
                    data-test="rum-app-sessions-health-frustrated"
                    >{{ t("rum.frustrated")
                    }}{{ segmentCount(sessionsSummary.frustratedSessions) }}</OToggleGroupItem
                  >
                  <OToggleGroupItem
                    value="clean"
                    size="xs"
                    data-test="rum-app-sessions-health-clean"
                    >{{ t("rum.clean")
                    }}{{ segmentCount(sessionsSummary.cleanSessions) }}</OToggleGroupItem
                  >
                </OToggleGroup>

                <OToggleGroup
                  :model-value="typeSegment"
                  type="single"
                  :label="t('rum.type')"
                  label-position="left"
                  @update:model-value="(v: any) => pickSegment('type', v)"
                >
                  <OToggleGroupItem value="all" size="xs" data-test="rum-app-sessions-type-all">{{
                    t("rum.all")
                  }}</OToggleGroupItem>
                  <OToggleGroupItem
                    value="engaged"
                    size="xs"
                    data-test="rum-app-sessions-type-engaged"
                    >{{ t("rum.engaged")
                    }}{{ segmentCount(sessionsSummary.engagedSessions) }}</OToggleGroupItem
                  >
                  <OToggleGroupItem
                    value="bounced"
                    size="xs"
                    data-test="rum-app-sessions-type-bounced"
                    >{{ t("rum.bounced")
                    }}{{ segmentCount(sessionsSummary.bouncedSessions) }}</OToggleGroupItem
                  >
                </OToggleGroup>

                <OToggleGroup
                  :model-value="deviceSegment"
                  type="single"
                  :label="t('rum.device')"
                  label-position="left"
                  @update:model-value="(v: any) => pickSegment('device', v)"
                >
                  <OToggleGroupItem value="all" size="xs" data-test="rum-app-sessions-device-all">{{
                    t("rum.all")
                  }}</OToggleGroupItem>
                  <OToggleGroupItem
                    value="desktop"
                    size="xs"
                    data-test="rum-app-sessions-device-desktop"
                    >{{ t("rum.desktop")
                    }}{{ segmentCount(sessionsSummary.deviceCounts.desktop) }}</OToggleGroupItem
                  >
                  <OToggleGroupItem
                    value="mobile"
                    size="xs"
                    data-test="rum-app-sessions-device-mobile"
                    >{{ t("rum.mobile")
                    }}{{ segmentCount(sessionsSummary.deviceCounts.mobile) }}</OToggleGroupItem
                  >
                  <OToggleGroupItem
                    value="tablet"
                    size="xs"
                    data-test="rum-app-sessions-device-tablet"
                    >{{ t("rum.tablet")
                    }}{{ segmentCount(sessionsSummary.deviceCounts.tablet) }}</OToggleGroupItem
                  >
                </OToggleGroup>
              </div>
            </div>

            <div class="bg-card-glass-bg min-h-0 flex-1">
              <OTable
                :data="tableRows"
                :columns="tableColumns"
                :column-visibility="columnVisibility"
                :loading="isLoading.length > 0"
                row-key="session_id"
                pagination="none"
                virtual-scroll
                :dense="false"
                :row-height="54"
                class="h-full"
                data-test="rum-sessions-table"
                row-class="cursor-pointer"
                :get-row-status-color="getSessionStatusColor"
                @row-click="handleRowClick"
                @scroll-end="handleScrollEnd"
                :show-global-filter="false"
                :default-columns="false"
              >
                <template #empty>
                  <div
                    v-if="hasSegmentFilteredOutAllRows"
                    class="flex flex-col items-center gap-2 py-8"
                    data-test="rum-app-sessions-segment-empty"
                  >
                    <p>{{ t("rum.noMatchingSessions") }}</p>
                    <OButton
                      variant="outline"
                      size="sm"
                      data-test="rum-app-sessions-reset-segments-btn"
                      @click="resetSegments"
                    >
                      {{ t("rum.resetFilters") }}
                    </OButton>
                  </div>
                  <NoData v-else />
                </template>
                <template #cell-action_play="{ row }">
                  <OIcon
                    v-if="row.has_replay"
                    name="play-circle-filled"
                    size="md"
                    class="session-play-icon text-icon-color hover:text-button-primary cursor-pointer"
                  />
                </template>
                <template #cell-session="{ row }">
                  <div class="flex min-w-0 items-center gap-2">
                    <div class="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
                      <OUserCell
                        :value="row.userLabel"
                        class="truncate font-medium"
                        data-test="rum-app-sessions-user-label"
                      />
                      <div class="text-text-secondary flex items-center gap-1.5 text-xs">
                        <span
                          class="font-mono"
                          :title="row.session_id"
                          data-test="rum-app-sessions-session-id-text"
                          >{{ shortSessionId(row.session_id) }}</span
                        >
                        <span aria-hidden="true">·</span>
                        <OTimeCell
                          :value="row.zo_sql_timestamp"
                          unit="us"
                          :timezone="store.state.timezone"
                        />
                      </div>
                    </div>
                    <OButton
                      v-if="row.has_replay"
                      variant="ghost"
                      size="icon-xs-sq"
                      :aria-label="t('rum.heatmap.viewHeatmap')"
                      :disabled="heatmapOpening === row.session_id"
                      data-test="rum-app-sessions-view-heatmap-btn"
                      @click.stop="openSessionHeatmap(row.session_id, sessionStartUs(row))"
                    >
                      <OIcon name="grid-on" size="sm" />
                      <OTooltip :content="t('rum.heatmap.viewHeatmapTip')" side="bottom" />
                    </OButton>
                  </div>
                </template>
                <template #cell-platform="{ row }">
                  <OBadge
                    :variant="isMobilePlatform(row.source) ? 'primary' : 'default'"
                    size="sm"
                    data-test="rum-app-sessions-platform-text"
                    >{{ row.platform }}</OBadge
                  >
                </template>
                <template #cell-activity="{ row }">
                  <SessionActivitySparkline
                    :session-id="row.session_id"
                    :start-time="row.start_time ?? row.rum_start_time"
                    :end-time="row.end_time ?? row.rum_end_time"
                    :is-bounce="row.is_bounce"
                    :has-frustration-field="!!schemaMapping['action_frustration_type']"
                  />
                </template>
                <template #cell-health="{ row }">
                  <SessionHealthCell
                    :error-count="row.error_count || 0"
                    :frustration-count="row.frustration_count || 0"
                  />
                </template>
                <template #cell-location="{ row }">
                  <SessionLocationColumn :column="row" />
                </template>
                <template #cell-duration="{ row }">
                  <div class="flex flex-col items-end gap-0.5">
                    <span class="font-medium tabular-nums">{{
                      formatSessionDuration(row.time_spent)
                    }}</span>
                    <small
                      v-if="row.is_bounce"
                      class="text-status-warning-text"
                      data-test="rum-app-sessions-bounced-text"
                      >{{ t("rum.bounced").toLowerCase() }}</small
                    >
                    <small
                      v-else-if="row.is_active"
                      class="text-status-success-text"
                      data-test="rum-app-sessions-active-text"
                      >{{ t("rum.active") }}</small
                    >
                  </div>
                </template>
              </OTable>
            </div>
          </div>
        </template>
      </OSplitter>
    </template>
    <template v-else>
      <div class="bg-card-glass-bg">
        <div class="enable-rum max-w-[64rem] p-4">
          <div class="pb-4">
            <div class="pb-3 text-left text-xl font-bold font-semibold">
              {{ t("rum.discoverSessionTitle") }}
            </div>
            <div class="text-base font-medium">
              {{ t("rum.discoverSessionMessage") }}
            </div>
            <div>
              <div></div>
            </div>
          </div>
          <OButton
            variant="primary"
            size="sm-action"
            :title="t('common.getStartedRUM')"
            @click="getStarted"
          >
            {{ t("common.getStarted") }}
          </OButton>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
// Explicit name so <keep-alive :include> in RealUserMonitoring.vue matches this
// view. Without it the name is inferred from the FILENAME, so renaming the file
// would silently drop it from the cache and bring back the refetch-on-return.
defineOptions({ name: "AppSessions" });

import {
  ref,
  onMounted,
  onBeforeUnmount,
  onActivated,
  onDeactivated,
  type Ref,
  onBeforeMount,
  defineAsyncComponent,
  computed,
  watch,
  nextTick,
} from "vue";
import ODrawer from "@/lib/overlay/Drawer/ODrawer.vue";
import useBreakpoint from "@/composables/useBreakpoint";
import { useQueryPlaceholder } from "@/components/logs/useQueryPlaceholder";
import useSqlSuggestions from "@/composables/useSuggestions";
import { useSqlEditorDiagnostics } from "@/composables/useSqlEditorDiagnostics";
import { rangesFromServerError, type SqlErrorRange } from "@/utils/query/sqlDiagnostics";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import OTable from "@/lib/core/Table/OTable.vue";
import OTableColumnToggle from "@/lib/core/Table/sub-components/OTableColumnToggle.vue";
import useExternalColumnToggle from "@/composables/useExternalColumnToggle";
import OUserCell from "@/lib/core/Table/cells/OUserCell.vue";
import { COL } from "@/lib/core/Table/OTable.types";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import { isSessionLive } from "@/utils/rum/sessionReplayLive";
import { PA_ROUTES } from "@/utils/rum/productAnalyticsRoutes";
import OSplitter from "@/lib/core/Splitter/OSplitter.vue";
import { durationFormatter, b64DecodeUnicode, b64EncodeUnicode } from "@/utils/zincutils";
import StreamFieldPanel from "@/components/common/fieldPanel/StreamFieldPanel.vue";
import useLocalFieldSource from "@/components/common/fieldPanel/useLocalFieldSource";
import type { FieldPanelCapabilities } from "@/components/common/fieldPanel/fieldPanel.types";
import { useRouter, type LocationQuery } from "vue-router";
import { useStore } from "vuex";
import useQuery from "@/composables/useQuery";
import searchService from "@/services/search";
import useSession from "@/composables/useSessionReplay";
import { isMobileReplaySource } from "@/composables/rum/useMobileSessionReplay";
import DateTime from "@/components/DateTime.vue";
import SyntaxGuide from "@/plugins/traces/SyntaxGuide.vue";
import SessionLocationColumn from "@/components/rum/sessionReplay/SessionLocationColumn.vue";
import SessionHealthCell from "@/components/rum/sessionReplay/SessionHealthCell.vue";
import SessionsMetricsStrip from "@/components/rum/sessionReplay/SessionsMetricsStrip.vue";
import SessionsInsightBanner from "@/components/rum/sessionReplay/SessionsInsightBanner.vue";
import SessionActivitySparkline from "@/components/rum/sessionReplay/SessionActivitySparkline.vue";
import {
  holdActivityQueries,
  releaseActivityQueries,
  cancelPendingActivityQueries,
} from "@/composables/useSessionActivity";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import NoData from "@/components/shared/grid/NoData.vue";
import { getConsumableRelativeTime } from "@/utils/date";
import useStreams from "@/composables/useStreams";
import { applyFilterTerm, removeFieldCondition } from "@/utils/traces/filterUtils";
import OButton from "@/lib/core/Button/OButton.vue";
import useSessionHeatmap from "@/composables/rum/useSessionHeatmap";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import ShareButton from "@/components/common/ShareButton.vue";
import useRum from "@/composables/rum/useRum";
import {
  resolveRumSessionUserLabel,
  rumSessionUserIdentitySelect,
  type RumSessionUserIdentity,
} from "@/utils/rum/sessionUserIdentity";
import { useShortcuts } from "@/lib/vue-shortcut-manager";
import { isInputFocused } from "@/utils/keyboardShortcuts";
import { toast } from "@/lib/feedback/Toast/useToast";
import analytics from "@/services/product_analytics";

interface Session extends RumSessionUserIdentity {
  session_id: string;
  zo_sql_timestamp: number;
  time_spent: number;
  error_count?: number;
  frustration_count?: number;
  events?: number;
  start_time?: number;
  end_time?: number;
  rum_start_time?: number;
  rum_end_time?: number;
  source?: string;
  os?: string;
  device_family?: string;
  has_replay: boolean;
}

type HealthSegment = "all" | "errors" | "frustrated" | "clean";
type TypeSegment = "all" | "engaged" | "bounced";
type DeviceSegment = "all" | "desktop" | "mobile" | "tablet";

const HEALTH_SEGMENTS: HealthSegment[] = ["all", "errors", "frustrated", "clean"];
const TYPE_SEGMENTS: TypeSegment[] = ["all", "engaged", "bounced"];
const DEVICE_SEGMENTS: DeviceSegment[] = ["all", "desktop", "mobile", "tablet"];

interface WindowTotals {
  total: number;
  errorSessions: number;
  frustratedSessions: number;
  unhealthySessions: number;
}

interface SessionInsight {
  kind: "frustration" | "error" | "errorSpike";
  count: number;
  target?: string;
  view?: string;
  message?: I18nText;
  rate?: number;
}

const QueryEditor = defineAsyncComponent(() => import("@/components/CodeQueryEditor.vue"));

defineProps({
  isRumEnabled: {
    type: Boolean,
    default: false,
  },
  isSessionReplayEnabled: {
    type: Boolean,
    default: false,
  },
});

const streamFields: Ref<any[]> = ref([]);
const { getTimeInterval, buildQueryPayload, parseQuery } = useQuery();

const { sessionState } = useSession();
const store = useStore();
const isLoading = ref<boolean[]>([]);
const { t } = useI18nTyped();
const dateTime = ref({
  startTime: 0,
  endTime: 0,
  relativeTimePeriod: "",
  valueType: "relative",
});
const rumSessionStreamName = "_rumdata";

// An org that never recorded a replay has no _sessionreplay stream; that is an empty answer, not an error.
const SEARCH_STREAM_NOT_FOUND = 20002;

// SDK telemetry rows carry no session_id and must not group into a phantom session.
const SESSION_ROWS_FILTER = "session_id IS NOT NULL AND session_id <> ''";

// Mirrors getSessions()'s WHERE clause minus the editor value, so the sidebar's checkbox state reflects the query, not what the user is still typing (health/type/device segments are excluded too — they filter client-side, see tableRows).
const fieldListBaseFilter = SESSION_ROWS_FILTER;

const FIELD_PANEL_CAPABILITIES: FieldPanelCapabilities = {
  streamPicker: "none",
  values: true,
  drag: false,
  actions: ["add-filter"],
  footerToggles: [],
  highlightColumns: false,
};

const fieldsLoading = ref(false);

const definedSchemaFields = ref<string[] | null>(null);

const fieldSource = useLocalFieldSource({
  fields: streamFields,
  definedSchemaFields,
  streamName: computed(() => rumSessionStreamName),
  streamType: computed(() => "logs"),
  loading: fieldsLoading,
  timeRange: () => ({ startTime: dateTime.value.startTime, endTime: dateTime.value.endTime }),
  query: computed(() => sessionState.data.editorValue),
  baseFilter: computed(() => fieldListBaseFilter),
  onAddFilter: (expression) => handleSidebarEvent("add-field", expression),
  onRemoveFieldFilter: (name) => handleSidebarEvent("remove-field", name),
});

// Dynamic editor height based on content lines
const queryEditorHeight = computed(() => {
  const lines = (sessionState.data.editorValue.match(/\n/g) || []).length + 1;
  if (lines === 1) return "h-8!";
  if (lines === 2) return "h-14!";
  return "h-20!"; // 3+ lines, capped at 5rem (approx 3 lines)
});

const isMounted = ref(false);
const editorFocused = ref(false);
const sessionQueryEditorRef = ref<any>(null);

// Server-error highlight ranges, forwarded to the filter editor by the composable.
const sqlErrorRanges = ref<SqlErrorRange[]>([]);

const {
  onFocus: _sqlOnFocus,
  onBlur: _sqlOnBlur,
  onQueryChange: _sqlOnQueryChange,
} = useSqlEditorDiagnostics({
  queryEditorRef: sessionQueryEditorRef,
  sqlMode: computed(() => false),
  query: computed(() => sessionState.data.editorValue ?? ""),
  streamName: computed(() => rumSessionStreamName),
  externalErrors: sqlErrorRanges,
});

const onQueryEditorFocus = () => {
  editorFocused.value = true;
  _sqlOnFocus();
};
const onQueryEditorBlur = async () => {
  editorFocused.value = false;
  await _sqlOnBlur();
};

const schemaMapping: Ref<{ [key: string]: boolean }> = ref({});
const { getStream } = useStreams(t);

// Autosuggestions — field names, operators, filter values
const {
  autoCompleteData,
  effectiveKeywords,
  effectiveSuggestions,
  getSuggestions,
  updateFieldKeywords,
  resolveFieldValues,
} = useSqlSuggestions();

// Set as soon as the page mounts, so a value lookup on the first keystroke is not left without a stream.
const syncSuggestStreamContext = () => {
  autoCompleteData.value.org = store.state.selectedOrganization?.identifier ?? "";
  autoCompleteData.value.streamType = "logs";
  autoCompleteData.value.streamName = rumSessionStreamName;
};
watch(() => store.state.selectedOrganization?.identifier, syncSuggestStreamContext, {
  immediate: true,
});

const updateAutoComplete = (value: string) => {
  _sqlOnQueryChange();
  autoCompleteData.value.query = value;
  autoCompleteData.value.cursorIndex = sessionQueryEditorRef.value?.getCursorIndex?.();
  autoCompleteData.value.popup.open = sessionQueryEditorRef.value?.triggerAutoComplete;
  syncSuggestStreamContext();
  getSuggestions();
};

// Dynamic placeholder based on actual stream fields
const _sqlMode = computed(() => false);
const _noStream = computed(() => !rumSessionStreamName);
const { placeholder: editorPlaceholder } = useQueryPlaceholder(
  streamFields,
  computed(() => ({})),
  _sqlMode,
  _noStream,
  t,
);

const userDataSet = new Set([
  "user_agent_device_family",
  "user_agent_user_agent_major",
  "user_agent_user_agent_minor",
  "user_agent_user_agent_family",
  "user_agent_os_major",
  "user_agent_os_minor",
  "user_agent_os_patch",
  "user_agent_user_agent_patch",
  "user_agent_os_family",
  "user_agent_device_brand",
  "ip",
  "geo_info_location_timezone",
  "geo_info_location_metro_code",
  "geo_info_country",
  "geo_info_city",
  "geo_info_location_accuracy_radius",
  "sdk_version",
  "application_id",
  "env",
  "service",
  "oosource",
  "oo_evp_origin",
  "oo_evp_origin_version",
  "o2source",
  "o2_evp_origin",
  "o2_evp_origin_version",
  "source",
  "api",
  "usr_email",
  "usr_name",
  "usr_id",
  "session_id",
  "view_id",
  "view_url",
  "resource_url",
]);

const { columnVisibility, setColumnVisibility } = useExternalColumnToggle("rum-sessions-list");

const tableColumns = [
  {
    id: "action_play",
    header: raw(""),
    accessorKey: "action_play",
    sortable: false,
    size: 56,
    meta: { align: "left" },
  },
  {
    id: "session",
    header: t("rum.userSession"),
    accessorKey: "userLabel",
    sortable: true,
    hideable: true,
    meta: { align: "left", autoWidth: true },
  },
  {
    id: "platform",
    header: t("rum.platform"),
    accessorFn: (row: any) => row["platform"] || "Browser",
    sortable: true,
    hideable: true,
    size: 140,
    meta: { align: "left" },
  },
  {
    id: "activity",
    header: t("rum.activity"),
    accessorFn: (row: any) => row["events"] || 0,
    sortable: true,
    hideable: true,
    size: 220,
    meta: { align: "left" },
  },
  {
    id: "health",
    // Sorts by "badness": errors dominate, frustrations break ties.
    header: t("rum.health"),
    accessorFn: (row: any) => (row["error_count"] || 0) * 1000 + (row["frustration_count"] || 0),
    sortable: true,
    hideable: true,
    size: 160,
    meta: { align: "left" },
  },
  {
    id: "location",
    header: t("rum.location"),
    accessorFn: (row: any) => row["country"] || "",
    sortable: true,
    hideable: true,
    size: 360,
    meta: { align: "left" },
  },
  {
    id: "duration",
    header: t("rum.duration"),
    accessorFn: (row: any) => row["time_spent"] || 0,
    sortable: true,
    hideable: true,
    size: COL.duration,
    meta: { align: "right" },
  },
];

// The filter the list was last built from, so a return that brings a new one (a handoff) re-applies it.
let lastAppliedUrlFilter: string | null = null;

// The router returns every value as a string, so the list's own numeric from/to must compare as strings too.
function urlFilterSignature(query: LocationQuery | Record<string, unknown>): string {
  return JSON.stringify(["query", "from", "to", "period"].map((k) => String(query[k] ?? "")));
}

const isEvidenceLink = (query: LocationQuery) => query.type === "service_versions";

const datePickerKey = ref(0);
// The remounted picker replays its dates cut to whole seconds, from its mount and its date watcher, and
// neither replay may replace the link's range. The window closes once the remount has flushed.
let pickerRemounting = false;
let pickerRemountSeq = 0;
function remountDatePicker() {
  datePickerKey.value++;
  pickerRemounting = true;
  const seq = ++pickerRemountSeq;
  void nextTick()
    .then(() => nextTick())
    .then(() => {
      if (seq === pickerRemountSeq) pickerRemounting = false;
    });
}

// The list's next URL write replaces the entry instead of adding one.
let replaceNextUrlWrite = false;
function runReplacingUrl() {
  replaceNextUrlWrite = true;
  try {
    getSessions();
  } finally {
    replaceNextUrlWrite = false;
  }
}

// An evidence link re-applies its filter, and the run replaces the link's history entry, so Back leaves the
// list and Forward survives.
function applyEvidenceLink() {
  lastAppliedUrlFilter = urlFilterSignature(router.currentRoute.value.query);
  // A segment the link does not name would hide its rows (Clean under an error link), so it starts at All.
  healthSegment.value = "all";
  typeSegment.value = "all";
  deviceSegment.value = "all";
  restoreUrlQueryParams();
  syncDateTimeFromSession();
  // A mounted picker reads its dates only on mount, so a new key remounts it with the link's range.
  remountDatePicker();
  runReplacingUrl();
}

onBeforeMount(() => {
  restoreUrlQueryParams();
  lastAppliedUrlFilter = urlFilterSignature(router.currentRoute.value.query);
});

onMounted(async () => {
  if (router.currentRoute.value.name === "Sessions") {
    isMounted.value = true;
    await getStreamFields();
    if (isEvidenceLink(router.currentRoute.value.query)) runReplacingUrl();
    else getSessions();
  }
});

// Leaving the tab must free the searches it started. They are not cheap to abandon: the
// server holds a slot in its per-user/per-org work-group concurrency queue until each
// request completes, so an abandoned fan-out keeps starving the tab the user just moved
// to — which then queues, gets cancelled, and surfaces as HTTP 429.
function releaseInFlightSearches() {
  inFlightLoad?.abort();
  inFlightLoad = null;
  windowTotalsPending.value = false;
  cancelPendingActivityQueries();
}

onBeforeUnmount(releaseInFlightSearches);

// This view is kept alive, so navigating to a session detail page DEACTIVATES it rather
// than unmounting it — onBeforeUnmount does not run. Without this the searches started
// here would keep holding work-group slots while the detail page runs its own.
onDeactivated(releaseInFlightSearches);

// Returning from a session detail page: show what is already on screen. The rows, the
// KPI strip and the scroll position all survived in the cache, so re-querying would only
// spend the user's search budget to repaint the same thing. Reload only when the last
// attempt did not leave a usable result (first activation, or a failed/aborted load).
// Vue fires onActivated on the FIRST mount as well as on every return from the cache.
// onMounted already owns the initial load (it must await getStreamFields first), so the
// first activation is skipped — otherwise entering the tab would fire the query chain
// twice, which is exactly the duplicate load this page was just fixed for.
let activatedBefore = false;
// Set while the list is on screen, so a link to the open list re-applies at once.
let sessionsActive = false;
onDeactivated(() => {
  sessionsActive = false;
});
onActivated(() => {
  sessionsActive = true;
  if (!activatedBefore) {
    activatedBefore = true;
    return;
  }
  const signature = urlFilterSignature(router.currentRoute.value.query);
  // An evidence link is a fresh click, so it re-applies even when the list last ran the same filter.
  if (
    router.currentRoute.value.name === "Sessions" &&
    enteredFromHandoff &&
    isEvidenceLink(router.currentRoute.value.query)
  ) {
    applyEvidenceLink();
    return;
  }
  if (
    router.currentRoute.value.name === "Sessions" &&
    enteredFromHandoff &&
    signature !== lastAppliedUrlFilter
  ) {
    lastAppliedUrlFilter = signature;
    restoreUrlQueryParams();
    syncDateTimeFromSession();
    getSessions();
    return;
  }
  if (!hasCompleteResult.value) getSessions();
});

const getStreamFields = () => {
  isLoading.value.push(true);
  fieldsLoading.value = true;
  return new Promise((resolve) => {
    getStream(rumSessionStreamName, "logs", true)
      .then((stream) => {
        const fieldsToVerify = new Set([
          "geo_info_city",
          "geo_info_country",
          "geo_info_country_iso_code",
          "usr_email",
          "usr_id",
          "usr_name",
          // Frustration + insight fields — queries referencing them are only
          // built when the stream schema actually has them.
          "action_frustration_type",
          "action_target_name",
          "error_message",
          "session_has_replay",
          "user_agent_device_family",
          "user_agent_os_family",
          "user_agent_user_agent_family",
        ]);

        // Define priority fields that should appear at the top
        const priorityFields = [
          "application_id",
          "usr_email",
          "usr_name",
          "usr_id",
          "env",
          "view_url",
          "resource_url",
          "session_id",
        ];
        const priorityFieldsMap = new Map(priorityFields.map((field, index) => [field, index]));

        streamFields.value = [];
        schemaMapping.value = {};
        definedSchemaFields.value = stream.settings?.defined_schema_fields ?? null;

        stream.schema.forEach((field: any) => {
          if (fieldsToVerify.has(field.name)) schemaMapping.value[field.name] = field;

          if (userDataSet.has(field.name)) {
            streamFields.value.push({
              ...field,
              showValues: true,
            });
          }
        });

        // Sort fields: priority fields first, then alphabetically
        streamFields.value.sort((a, b) => {
          const aPriority = priorityFieldsMap.get(a.name);
          const bPriority = priorityFieldsMap.get(b.name);

          // If both are priority fields, sort by priority order
          if (aPriority !== undefined && bPriority !== undefined) {
            return aPriority - bPriority;
          }
          // If only a is priority, it comes first
          if (aPriority !== undefined) return -1;
          // If only b is priority, it comes first
          if (bPriority !== undefined) return 1;
          // Otherwise, sort alphabetically
          return a.name.localeCompare(b.name);
        });

        // Feed full schema into autosuggestion (all fields, not just userDataSet subset)
        updateFieldKeywords(stream.schema);
      })
      // An org that has not ingested RUM yet has no session stream; the field list stays empty.
      .catch(() => {})
      .finally(() => {
        fieldsLoading.value = false;
        isLoading.value.pop();
        resolve(true);
      });
  });
};

// One load fans out ~5 concurrent searches (page query + up to 4 window aggregates),
// then a replay-times query, then activity sparklines. Entering the tab asks for that
// load TWICE: onMounted calls getSessions(), and DateTime emits `on:date-change` from
// its own onMounted, which lands in updateDateChange and calls it again. The dedupe
// guard there cannot catch it — for a relative range DateTime recomputes startTime/
// endTime to "now" on every emit, so the payload never equals the stored one.
//
// The server caps concurrent searches per user/org in a work-group queue; overflow
// waits in that queue, and a queued search that is then cancelled surfaces as HTTP 429
// (ErrorCodes::SearchCancelQuery maps to 429 — the "429 + auto cancel" is one event,
// not two). Doubling the fan-out is what pushes a single tab open over the limit.
//
// So each load supersedes the previous one: abort whatever is still running before
// starting. That collapses the duplicate entry load to a single live fan-out, and keeps
// a genuine re-query (date change, refresh) correct — newest wins, rather than being
// dropped by an "is something in flight?" guard.
let inFlightLoad: AbortController | null = null;

// True once a load has produced a usable result. Drives the keep-alive return path: the
// view is cached now, so coming back from a session detail page must SHOW what was
// already fetched rather than re-running the whole query chain.
const hasCompleteResult = ref(false);

// Aborting rejects every pending request; those are OUR cancellations, not failures, so
// they must not raise error toasts or paint SQL error squiggles.
function isAbortError(err: any): boolean {
  return (
    err?.code === "ERR_CANCELED" || err?.name === "CanceledError" || err?.name === "AbortError"
  );
}

const getSessions = () => {
  inFlightLoad?.abort();
  const loadController = new AbortController();
  inFlightLoad = loadController;
  const signal = loadController.signal;
  const org = store.state.selectedOrganization.identifier;

  sessionState.data.sessions = {};
  sqlErrorRanges.value = [];
  // Aggregates are now stage 3, so clear the strip here rather than when they start —
  // otherwise it keeps showing the PREVIOUS window's numbers while the new list loads.
  clearWindowAggregates();
  windowTotalsPending.value = true;

  const interval = getTimeInterval(dateTime.value.startTime, dateTime.value.endTime);
  const parsedQuery = parseQuery(sessionState.data.editorValue, false);

  const queryPayload: any = {
    from: Object.keys(sessionState.data.sessions).length,
    size: sessionState.data.resultGrid.size,
    timestamp_column: store.state.zoConfig.timestamp_column,
    timestamps: {
      startTime: dateTime.value.startTime,
      endTime: dateTime.value.endTime,
    },
    timeInterval: interval.interval,
    sqlMode: false,
    currentPage: sessionState.data.resultGrid.currentPage,
    selectedStream: "_rumdata",
    parsedQuery,
    streamName: "_rumdata",
  };

  const req = buildQueryPayload(queryPayload, t);

  // Build optional fields based on schema
  let geoFields = "";
  if (schemaMapping.value["geo_info_city"]) {
    geoFields += "min(geo_info_city) as city,";
  }
  if (schemaMapping.value["geo_info_country"]) {
    geoFields += "min(geo_info_country) as country,";
  }
  if (schemaMapping.value["geo_info_country_iso_code"]) {
    geoFields += "min(geo_info_country_iso_code) as country_iso_code,";
  }
  const identityFields = rumSessionUserIdentitySelect(schemaMapping.value).join(", ");

  // Build frustration count field with null check
  let frustrationCountField = "0 AS frustration_count";
  if (schemaMapping.value["action_frustration_type"]) {
    frustrationCountField =
      "SUM(CASE WHEN type='action' AND action_frustration_type IS NOT NULL THEN 1 ELSE 0 END) AS frustration_count";
  }

  // has_replay only toggles the per-row play icon — it never excludes a session from the
  // list, since replay recording is optional and most sessions won't have it.
  let hasReplayField = "0 AS has_replay";
  if (schemaMapping.value["session_has_replay"]) {
    hasReplayField =
      "MAX(CASE WHEN CAST(session_has_replay AS VARCHAR) = 'true' THEN 1 ELSE 0 END) AS has_replay";
  }

  // Every session has these in _rumdata; the replay row only adds them for recorded sessions.
  const userAgentFields = [
    ["user_agent_user_agent_family", "browser"],
    ["user_agent_os_family", "os"],
    ["user_agent_device_family", "device_family"],
  ]
    .filter(([field]) => schemaMapping.value[field])
    .map(([field, alias]) => `min(NULLIF(${field}, '')) as ${alias},`)
    .join("");

  let whereClause = SESSION_ROWS_FILTER;
  if (sessionState.data.editorValue.length) {
    whereClause += " AND (" + sessionState.data.editorValue.trim() + ")";
  }

  // Activity sparklines are the lowest-priority calls — hold them until the session
  // list and the window aggregates above it have finished.
  holdActivityQueries();

  // Query 1: Get sessions with all metrics from _rumdata (supports usr_email, usr_id, session_id filters)
  req.query.sql = `
    SELECT
      min(${store.state.zoConfig.timestamp_column}) as zo_sql_timestamp,
      max(${store.state.zoConfig.timestamp_column}) as zo_sql_end_timestamp,
      min(type) as type,
      min(source) as source,
      SUM(CASE WHEN type='error' THEN 1 ELSE 0 END) AS error_count,
      ${frustrationCountField},
      SUM(CASE WHEN type!='null' THEN 1 ELSE 0 END) AS events,
      ${geoFields}
      ${userAgentFields}
      ${identityFields},
      ${hasReplayField},
      session_id
    FROM "_rumdata"
    WHERE ${whereClause}
    GROUP BY session_id
    ORDER BY zo_sql_timestamp DESC
    LIMIT ${sessionState.data.resultGrid.size}`;
  delete req.aggs;
  isLoading.value.push(true);

  updateUrlQueryParams();

  const pageQuerySettled = searchService
    .search(
      {
        org_identifier: org,
        query: req,
        page_type: "logs",
        signal,
      },
      "RUM",
    )
    .then(async (res) => {
      const hits = res.data.hits;

      hasCompleteResult.value = true;
      if (hits.length === 0) {
        rows.value = [];
        // Nothing matched the window and filter, so every follow-up query is answerable
        // without asking the server: the aggregates share this exact WHERE clause and
        // time range (they would return 0), and activity sparklines are per-row. Zero the
        // KPI state directly instead of spending 4 more searches to be told the same.
        clearWindowAggregates();
        windowTotalsPending.value = false;
        return "empty" as const;
      }

      // Store all session data from _rumdata
      hits.forEach((hit: any) => {
        sessionState.data.sessions[hit.session_id] = {
          session_id: hit.session_id,
          zo_sql_timestamp: hit.zo_sql_timestamp,
          zo_sql_end_timestamp: hit.zo_sql_end_timestamp,
          timestamp: hit.zo_sql_timestamp,
          type: hit.type,
          source: hit.source,
          browser: hit.browser,
          os: hit.os,
          device_family: hit.device_family,
          error_count: hit.error_count,
          frustration_count: hit.frustration_count || 0,
          events: hit.events || 0,
          identity_org: org,
          user_email: hit.user_email,
          user_name: hit.user_name,
          user_id: hit.user_id,
          country: hit.country,
          city: hit.city,
          country_iso_code: hit.country_iso_code?.toLowerCase(),
          has_replay: hit.has_replay === 1 || hit.has_replay === true,
          // _rumdata-derived fallback (us → ms) for sessions with no replay recording;
          // getSessionTimeFromReplay overwrites it with the replay-authoritative value.
          time_spent: (hit.zo_sql_end_timestamp - hit.zo_sql_timestamp) / 1000,
          rum_start_time: Math.floor(hit.zo_sql_timestamp / 1000),
          rum_end_time: Math.ceil(hit.zo_sql_end_timestamp / 1000),
        };
      });

      // Paint from _rumdata alone — don't wait on a second query to a stream that may not exist.
      rows.value = Object.values(sessionState.data.sessions);

      // Only this page's hits, so a later scroll page doesn't re-query sessions already enriched.
      const replaySessionIds = hits
        .filter((hit: any) => sessionState.data.sessions[hit.session_id]?.has_replay)
        .map((hit: any) => hit.session_id);

      // Query 2: Get start/end times from _sessionreplay, only for sessions that have it
      if (replaySessionIds.length) {
        await getSessionTimeFromReplay(req, replaySessionIds, signal);
      }
      return "loaded" as const;
    })
    .catch((err) => {
      // A superseded load is not a failure — leave the rows and the editor alone so the
      // load that replaced it can paint its own results.
      if (isAbortError(err)) return;
      // A failed load leaves nothing worth restoring, so allow a retry on re-activation.
      hasCompleteResult.value = false;
      rows.value = [];
      toast({
        message: err.response?.data?.message || t("rum.errorWhileFetchingSessions"),
        variant: "error",
      });

      // Locate the offending field in the filter and squiggle it in the editor.
      rangesFromServerError({
        code: err.response?.data?.code,
        message: err.response?.data?.message,
        errorDetail: err.response?.data?.error_detail,
        sqlMode: false,
        query: sessionState.data.editorValue,
        streamName: rumSessionStreamName,
      }).then((ranges) => {
        sqlErrorRanges.value = ranges;
      });
    })
    .finally(() => {
      isLoading.value.pop();
    });

  // ── Staged loading ────────────────────────────────────────────────────────
  // The server allows a user only O2_WORK_GROUP_USER_SHORT_MAX_CONCURRENCY concurrent
  // searches — 4 by default. This page used to fire the page query and all four window
  // aggregates AT ONCE: 5 concurrent, over the limit on a single clean load. The
  // overflow waits in the work-group queue, and a queued search that is then cancelled
  // is reported as HTTP 429 (ErrorCodes::SearchCancelQuery maps to 429).
  //
  // So the page loads in priority order instead, never exceeding the cap:
  //   1. session list      (1 search)  — what the user actually came for
  //   2. replay start/end  (1 search)  — chained inside the page query, completes the rows
  //   3. window aggregates (<=4)       — KPI strip and insight banner above the table
  //   4. activity sparklines           — already capped at 4 concurrent internally
  //
  // Each stage waits for the previous one, so the KPI strip fills in a moment after the
  // table rather than competing with it for slots.
  pageQuerySettled
    .then((outcome) => {
      // Nothing above the table to fill when there were no sessions, or when a newer
      // load has already replaced this one.
      if (outcome === "empty" || inFlightLoad !== loadController) return;
      return fetchWindowAggregates(req, whereClause, signal);
    })
    .finally(() => {
      // Stage 4 last. Gate the release on still being the current load rather than on
      // `signal.aborted`: holdActivityQueries() is a no-op while the gate is already
      // held, so if a superseded load released it here, the load that replaced it would
      // run its aggregates with activity queries competing for the same 4 slots. The
      // newer load owns the gate and will release it when its own stages finish.
      if (inFlightLoad === loadController) releaseActivityQueries();
    });
};

// Reset the KPI strip and insight banner to an explicit empty state without querying.
function clearWindowAggregates() {
  windowTotals.value = null;
  previousWindowTotals.value = null;
  frustrationCluster.value = null;
  errorCluster.value = null;
}

// Only ever called with replay-tagged session IDs, so an empty/sanitized-away list means nothing to enrich — rows.value must be left alone.
const getSessionTimeFromReplay = (req: any, sessionIds: string[], signal?: AbortSignal) => {
  if (sessionIds.length === 0) {
    isLoading.value.pop();
    return Promise.resolve();
  }

  // Sanitize session IDs to prevent SQL injection
  // Only allow alphanumeric characters, hyphens, and underscores
  const sanitizedIds = sessionIds
    .filter((id) => /^[a-zA-Z0-9_-]+$/.test(id))
    .map((id) => id.replace(/'/g, "''")) // Escape single quotes
    .map((id) => `'${id}'`)
    .join(", ");

  if (!sanitizedIds) {
    isLoading.value.pop();
    return Promise.resolve();
  }

  const whereClause = `WHERE session_id IN (${sanitizedIds})`;

  req.query.sql = `
    SELECT
      min(start) as start_time,
      max(end) as end_time,
      min(user_agent_user_agent_family) as browser,
      min(user_agent_os_family) as os,
      min(user_agent_device_family) as device_family,
      min(ip) as ip,
      min(source) as source,
      session_id
    FROM "_sessionreplay"
    ${whereClause}
    GROUP BY session_id`;

  isLoading.value.push(true);
  return searchService
    .search(
      {
        org_identifier: store.state.selectedOrganization.identifier,
        query: req,
        page_type: "logs",
        signal,
      },
      "RUM",
    )
    .then((res) => {
      res.data.hits.forEach((hit: any) => {
        if (sessionState.data.sessions[hit.session_id]) {
          sessionState.data.sessions[hit.session_id].start_time = hit.start_time;
          sessionState.data.sessions[hit.session_id].end_time = hit.end_time;
          const session = sessionState.data.sessions[hit.session_id];
          session.browser = hit.browser || session.browser;
          session.os = hit.os || session.os;
          session.device_family = hit.device_family || session.device_family;
          sessionState.data.sessions[hit.session_id].ip = hit.ip;
          sessionState.data.sessions[hit.session_id].source = hit.source;
          sessionState.data.sessions[hit.session_id].time_spent = hit.end_time - hit.start_time;
        }
      });
      rows.value = Object.values(sessionState.data.sessions);
    })
    .catch((err) => {
      if (isAbortError(err)) return;
      if (err.response?.data?.code === SEARCH_STREAM_NOT_FOUND) return;
      toast({
        message: err.response?.data?.message || t("rum.errorWhileFetchingSessionReplay"),
        variant: "error",
      });
    })
    .finally(() => isLoading.value.pop());
};

// ── Window aggregates: KPI totals, previous-window deltas, insight clusters ──

const buildAggregateReq = (
  baseReq: any,
  sql: string,
  window?: { startTime: number; endTime: number },
) => {
  const clone = JSON.parse(JSON.stringify(baseReq));
  clone.query.sql = sql;
  clone.query.from = 0;
  clone.query.size = 10;
  delete clone.aggs;
  if (window) {
    clone.query.start_time = window.startTime;
    clone.query.end_time = window.endTime;
  }
  return clone;
};

const runAggregateQuery = (req: any, signal?: AbortSignal) =>
  searchService
    .search(
      {
        org_identifier: store.state.selectedOrganization.identifier,
        query: req,
        page_type: "logs",
        signal,
      },
      "RUM",
    )
    .then((res: any) => res.data?.hits || []);

// Returns a promise that settles when ALL aggregate queries finish — used to
// release the activity-sparkline gate so those queries go last.
const fetchWindowAggregates = (baseReq: any, whereClause: string, signal?: AbortSignal) => {
  clearWindowAggregates();

  const pending: Promise<unknown>[] = [];

  const hasFrustrationField = !!schemaMapping.value["action_frustration_type"];
  const frustratedSessionsExpr = hasFrustrationField
    ? "COUNT(DISTINCT CASE WHEN type='action' AND action_frustration_type IS NOT NULL THEN session_id END)"
    : "0";
  const unhealthyExpr = hasFrustrationField
    ? "COUNT(DISTINCT CASE WHEN type='error' OR (type='action' AND action_frustration_type IS NOT NULL) THEN session_id END)"
    : "COUNT(DISTINCT CASE WHEN type='error' THEN session_id END)";

  const summarySql = `
    SELECT
      COUNT(DISTINCT session_id) AS total,
      COUNT(DISTINCT CASE WHEN type='error' THEN session_id END) AS error_sessions,
      ${frustratedSessionsExpr} AS frustrated_sessions,
      ${unhealthyExpr} AS unhealthy_sessions
    FROM "_rumdata"
    WHERE ${whereClause}`;

  const toTotals = (hit: any): WindowTotals => ({
    total: hit?.total || 0,
    errorSessions: hit?.error_sessions || 0,
    frustratedSessions: hit?.frustrated_sessions || 0,
    unhealthySessions: hit?.unhealthy_sessions || 0,
  });

  pending.push(
    runAggregateQuery(buildAggregateReq(baseReq, summarySql), signal)
      .then((hits) => {
        windowTotals.value = hits.length ? toTotals(hits[0]) : null;
      })
      .catch(() => {
        windowTotals.value = null;
      })
      .finally(() => {
        // An aborted summary belongs to a load that was replaced or left, and that path settles the flag.
        if (!signal?.aborted) windowTotalsPending.value = false;
      }),
  );

  const windowLengthUs = baseReq.query.end_time - baseReq.query.start_time;
  if (windowLengthUs > 0) {
    pending.push(
      runAggregateQuery(
        buildAggregateReq(baseReq, summarySql, {
          startTime: baseReq.query.start_time - windowLengthUs,
          endTime: baseReq.query.start_time,
        }),
        signal,
      )
        .then((hits) => {
          previousWindowTotals.value = hits.length ? toTotals(hits[0]) : null;
        })
        .catch(() => {
          previousWindowTotals.value = null;
        }),
    );
  }

  if (hasFrustrationField && schemaMapping.value["action_target_name"]) {
    const clusterSql = `
      SELECT
        action_target_name AS target,
        MIN(view_url) AS view,
        COUNT(DISTINCT session_id) AS sessions_count
      FROM "_rumdata"
      WHERE ${whereClause}
        AND type='action'
        AND action_frustration_type IS NOT NULL
        AND action_target_name IS NOT NULL AND action_target_name != ''
      GROUP BY action_target_name
      ORDER BY sessions_count DESC
      LIMIT 1`;
    pending.push(
      runAggregateQuery(buildAggregateReq(baseReq, clusterSql), signal)
        .then((hits) => {
          frustrationCluster.value = hits.length
            ? {
                kind: "frustration",
                count: hits[0].sessions_count || 0,
                target: hits[0].target,
                view: hits[0].view,
              }
            : null;
        })
        .catch(() => {
          frustrationCluster.value = null;
        }),
    );
  }

  if (schemaMapping.value["error_message"]) {
    const errorSql = `
      SELECT
        error_message AS message,
        COUNT(DISTINCT session_id) AS sessions_count
      FROM "_rumdata"
      WHERE ${whereClause}
        AND type='error'
        AND error_message IS NOT NULL AND error_message != ''
      GROUP BY error_message
      ORDER BY sessions_count DESC
      LIMIT 1`;
    pending.push(
      runAggregateQuery(buildAggregateReq(baseReq, errorSql), signal)
        .then((hits) => {
          errorCluster.value = hits.length
            ? {
                kind: "error",
                count: hits[0].sessions_count || 0,
                message: hits[0].message,
              }
            : null;
        })
        .catch(() => {
          errorCluster.value = null;
        }),
    );
  }

  return Promise.allSettled(pending);
};

const updateDateChange = (date: any) => {
  if (pickerRemounting && date.userChangedValue === false) return;
  if (JSON.stringify(date) === JSON.stringify(dateTime.value)) return;
  dateTime.value = {
    startTime: date.startTime,
    endTime: date.endTime,
    relativeTimePeriod: date.relativeTimePeriod
      ? date.relativeTimePeriod
      : sessionState.data.datetime.relativeTimePeriod,
    valueType: date.relativeTimePeriod ? "relative" : "absolute",
  };
  sessionState.data.datetime = dateTime.value;
  if (date.valueType === "relative" && isMounted.value) getSessions();
};

const splitterModel = ref(250);
const { isMobile } = useBreakpoint();
const mobileFieldsOpen = ref(false);
watch(
  isMobile,
  (mobile) => {
    splitterModel.value = mobile ? 0 : 250;
  },
  { immediate: true },
);

const rows = ref<Session[]>([]);

const healthSegment = ref<HealthSegment>("all");
const typeSegment = ref<TypeSegment>("all");
const deviceSegment = ref<DeviceSegment>("all");

// Window-level aggregates (no LIMIT) so the KPI strip reflects the true
// totals, not just the fetched page. Null until the summary query resolves.
const windowTotals = ref<WindowTotals | null>(null);
const windowTotalsPending = ref(true);
const previousWindowTotals = ref<WindowTotals | null>(null);
const frustrationCluster = ref<SessionInsight | null>(null);
const errorCluster = ref<SessionInsight | null>(null);

// A session with ≤1 event or under 10s of activity counts as a bounce.
const BOUNCE_MAX_MS = 10_000;

// Heuristic bucketing of the UA device/os family into the segment values.
const classifyDevice = (family?: string, os?: string): DeviceSegment => {
  const f = (family || "").toLowerCase();
  const o = (os || "").toLowerCase();
  if (f.includes("tablet") || f.includes("ipad")) return "tablet";
  if (f.includes("phone") || f.includes("mobile") || o === "ios" || o === "android")
    return "mobile";
  return "desktop";
};

// The SDK `source` field identifies the platform that produced the session.
// Browser RUM omits it (or sends "browser"); mobile RUM sends the platform slug.
const PLATFORM_LABELS: Record<string, string> = {
  browser: raw("Browser"),
  "react-native": raw("React Native"),
  ios: raw("iOS"),
  android: raw("Android"),
  flutter: raw("Flutter"),
};
const classifySource = (source?: string): string => {
  const s = (source || "").toLowerCase();
  if (!s) return PLATFORM_LABELS.browser;
  return PLATFORM_LABELS[s] || source || PLATFORM_LABELS.browser;
};

// A session is "mobile" when its SDK source is a mobile platform (react-native/
// ios/android/flutter) — reuses the same predicate the replay player uses.
const isMobilePlatform = (source?: string): boolean => isMobileReplaySource(source);

const enrichedRows = computed(() =>
  rows.value.map((row) => ({
    ...row,
    userLabel: resolveRumSessionUserLabel(row) ?? t("rum.unknown"),
    is_bounce: (row.events ?? 0) <= 1 || (row.time_spent ?? 0) < BOUNCE_MAX_MS,
    is_active: isSessionLive(row.end_time ?? row.rum_end_time, Date.now()),
    device_type: classifyDevice(row.device_family, row.os),
    platform: classifySource(row.source),
  })),
);

// The counts come from the fetched page, so while it loads they would be the empty page's zeros.
const segmentCount = (count: number) => (isLoading.value.length > 0 ? "" : ` · ${count}`);

const sessionsSummary = computed(() => {
  const all = enrichedRows.value;
  const total = all.length;
  const durations = all
    .map((row: any) => row.time_spent || 0)
    .sort((a: number, b: number) => a - b);
  const errorSessions = all.filter((row: any) => (row.error_count || 0) > 0).length;
  const frustratedSessions = all.filter((row: any) => (row.frustration_count || 0) > 0).length;
  const cleanSessions = all.filter(
    (row: any) => !((row.error_count || 0) > 0) && !((row.frustration_count || 0) > 0),
  ).length;
  const bouncedSessions = all.filter((row: any) => row.is_bounce).length;
  const avgDurationMs = total
    ? durations.reduce((sum: number, d: number) => sum + d, 0) / total
    : 0;
  const mid = Math.floor(durations.length / 2);
  const medianDurationMs = !total
    ? 0
    : durations.length % 2
      ? durations[mid]
      : (durations[mid - 1] + durations[mid]) / 2;

  const deviceCounts = {
    desktop: all.filter((row: any) => row.device_type === "desktop").length,
    mobile: all.filter((row: any) => row.device_type === "mobile").length,
    tablet: all.filter((row: any) => row.device_type === "tablet").length,
  };

  return {
    total,
    errorSessions,
    frustratedSessions,
    cleanSessions,
    bouncedSessions,
    engagedSessions: total - bouncedSessions,
    avgDurationMs,
    medianDurationMs,
    deviceCounts,
  };
});

// KPI strip metrics — window-accurate totals when the summary query resolved,
// page-derived fallback otherwise. Duration/bounce stay page-scoped (they need
// per-session data that only exists for fetched rows).
const kpiMetrics = computed(() => ({
  total: windowTotals.value?.total ?? sessionsSummary.value.total,
  errorSessions: windowTotals.value?.errorSessions ?? sessionsSummary.value.errorSessions,
  frustratedSessions:
    windowTotals.value?.frustratedSessions ?? sessionsSummary.value.frustratedSessions,
  bouncedSessions: sessionsSummary.value.bouncedSessions,
  bounceBase: sessionsSummary.value.total,
  avgDurationMs: sessionsSummary.value.avgDurationMs,
  medianDurationMs: sessionsSummary.value.medianDurationMs,
}));

// Change vs the previous window of the same length. Null when the previous
// window has no sessions (a delta against nothing reads as noise).
const kpiDeltas = computed(() => {
  const current = windowTotals.value;
  const previous = previousWindowTotals.value;
  if (!current || !previous || previous.total === 0) return null;
  return {
    sessionsPct: ((current.total - previous.total) / previous.total) * 100,
    errors: current.errorSessions - previous.errorSessions,
    frustrated: current.frustratedSessions - previous.frustratedSessions,
  };
});

// One insight at a time, most actionable first: a frustration cluster beats an
// error cluster beats a rate spike. Hidden entirely when nothing clears the bar.
const MIN_CLUSTER_SESSIONS = 3;
const MIN_SPIKE_ERROR_SESSIONS = 5;

const topInsight = computed<SessionInsight | null>(() => {
  if (frustrationCluster.value && frustrationCluster.value.count >= MIN_CLUSTER_SESSIONS)
    return frustrationCluster.value;
  if (errorCluster.value && errorCluster.value.count >= MIN_CLUSTER_SESSIONS)
    return errorCluster.value;

  const current = windowTotals.value;
  const previous = previousWindowTotals.value;
  if (
    current &&
    previous &&
    previous.errorSessions > 0 &&
    current.errorSessions >= MIN_SPIKE_ERROR_SESSIONS &&
    current.errorSessions >= previous.errorSessions * 2
  ) {
    return {
      kind: "errorSpike",
      count: current.errorSessions,
      rate: Math.round((current.errorSessions / previous.errorSessions) * 10) / 10,
    };
  }
  return null;
});

const applyInsightFilter = (insight: SessionInsight) => {
  setHealthSegment(insight.kind === "frustration" ? "frustrated" : "errors");
  analytics.track("rum_session_insight_used", { action: "segment", kind: insight.kind });
};

const escapeSqlString = (value: string) => value.replace(/'/g, "''");

// Error cluster CTA: narrow the sessions query to THIS error — the health
// segment alone would show every error session, not the clustered one.
const filterSessionsByInsightError = (insight: SessionInsight) => {
  if (!insight.message) return;
  const condition = `error_message='${escapeSqlString(insight.message)}'`;
  const existing = sessionState.data.editorValue.trim();
  if (!existing.includes(condition)) {
    sessionState.data.editorValue = existing ? `${existing} AND ${condition}` : condition;
  }
  runQuery();
  analytics.track("rum_session_insight_used", { action: "filter", kind: insight.kind });
};

// Jump to Error Tracking pre-filtered to this error, carrying the time range.
const openInsightInErrorTracking = (insight: SessionInsight) => {
  const query: any = {
    org_identifier: store.state.selectedOrganization.identifier,
  };
  const date = sessionState.data.datetime;
  if (date.valueType === "relative" && date.relativeTimePeriod) {
    query.period = date.relativeTimePeriod;
  } else {
    query.from = date.startTime;
    query.to = date.endTime;
  }
  if (insight.message) {
    query.query = b64EncodeUnicode(`error_message='${escapeSqlString(insight.message)}'`);
  }
  router.push({ name: "ErrorTracking", query });
  analytics.track("rum_session_insight_used", { action: "error_tracking", kind: insight.kind });
};

const tableRows = computed(() =>
  enrichedRows.value.filter((row) => {
    if (healthSegment.value === "errors" && !((row.error_count || 0) > 0)) return false;
    if (healthSegment.value === "frustrated" && !((row.frustration_count || 0) > 0)) return false;
    if (
      healthSegment.value === "clean" &&
      ((row.error_count || 0) > 0 || (row.frustration_count || 0) > 0)
    )
      return false;
    if (typeSegment.value === "bounced" && !row.is_bounce) return false;
    if (typeSegment.value === "engaged" && row.is_bounce) return false;
    if (deviceSegment.value !== "all" && row.device_type !== deviceSegment.value) return false;
    return true;
  }),
);

const hasSegmentFilteredOutAllRows = computed(
  () => rows.value.length > 0 && tableRows.value.length === 0,
);

const activeMetricCard = computed(() => {
  if (healthSegment.value === "errors") return "errors";
  if (healthSegment.value === "frustrated") return "frustrated";
  if (typeSegment.value === "bounced") return "bounced";
  return "";
});

const setHealthSegment = (value: HealthSegment | undefined | null) => {
  healthSegment.value = value && HEALTH_SEGMENTS.includes(value) ? value : "all";
  updateUrlQueryParams();
};

const setTypeSegment = (value: TypeSegment | undefined | null) => {
  typeSegment.value = value && TYPE_SEGMENTS.includes(value) ? value : "all";
  updateUrlQueryParams();
};

const setDeviceSegment = (value: DeviceSegment | undefined | null) => {
  deviceSegment.value = value && DEVICE_SEGMENTS.includes(value) ? value : "all";
  updateUrlQueryParams();
};

const pickSegment = (segment: "health" | "type" | "device", value: string | null | undefined) => {
  if (segment === "health") setHealthSegment(value as HealthSegment);
  else if (segment === "type") setTypeSegment(value as TypeSegment);
  else setDeviceSegment(value as DeviceSegment);
  const applied = { health: healthSegment, type: typeSegment, device: deviceSegment }[segment]
    .value;
  analytics.track("rum_session_segment_applied", { segment, value: applied });
};

const resetSegments = () => {
  healthSegment.value = "all";
  typeSegment.value = "all";
  deviceSegment.value = "all";
  updateUrlQueryParams();
};

const handleMetricSelect = (card: string) => {
  if (card === "sessions") {
    resetSegments();
  } else if (card === "errors") {
    pickSegment("health", healthSegment.value === "errors" ? "all" : "errors");
  } else if (card === "frustrated") {
    pickSegment("health", healthSegment.value === "frustrated" ? "all" : "frustrated");
  } else if (card === "bounced") {
    pickSegment("type", typeSegment.value === "bounced" ? "all" : "bounced");
  }
};

const shortSessionId = (id?: string) => {
  if (!id) return "—";
  return id.length > 12 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id;
};

const formatSessionDuration = (ms?: number) => {
  if (!ms || ms <= 0) return "0s";
  if (ms < 1000) return "<1s";
  return durationFormatter(Math.round(ms / 1000));
};

// Spine colors match the logs page severity colors (statusParser STATUS_COLORS)
// so "error red" reads the same across modules.
const getSessionStatusColor = (row: any) => {
  if ((row.error_count || 0) > 0) return "var(--color-severity-error-color)";
  if ((row.frustration_count || 0) > 0) return "var(--color-severity-warning-color)";
  return undefined;
};

const router = useRouter();
const { openSessionHeatmap, openingSessionId: heatmapOpening } = useSessionHeatmap();

// A RUM tab switch pushes Performance's range, so only a handoff may replace the list's own: Product
// Analytics, or a Service Versions evidence link, which names itself.
let enteredFromHandoff = false;
const stopEntryTracking = router.afterEach((to, from) => {
  if (to.name === "Sessions") {
    enteredFromHandoff =
      from.matched.some((r) => r.name === PA_ROUTES.shell) || isEvidenceLink(to.query);
  }
});
onBeforeUnmount(stopEntryTracking);
// A second evidence link to the open list (the drawer over Sessions) changes only its query.
watch(
  () => router.currentRoute.value.query.t,
  (nonce, previous) => {
    if (!sessionsActive || router.currentRoute.value.name !== "Sessions") return;
    if (!nonce || nonce === previous || !isEvidenceLink(router.currentRoute.value.query)) return;
    applyEvidenceLink();
  },
);

const { shareUrl } = useRum();
const shareButtonRef = ref<InstanceType<typeof ShareButton> | null>(null);

const handleRowClick = (row: any) => {
  if (!row.session_id) return;
  handleCellClick({ columnName: "action_play", row });
};

const handleScrollEnd = () => {
  if (!isLoading.value.length) {
    const totalFetchedSessions = Object.keys(sessionState.data.sessions).length;
    if (
      totalFetchedSessions > 0 &&
      totalFetchedSessions % sessionState.data.resultGrid.size === 0
    ) {
      sessionState.data.resultGrid.currentPage++;
      // getSessions();
    }
  }
};

// Replay start/end are ms; sessions without replay only have the _rumdata us timestamps.
const sessionStartUs = (row: any): number | undefined => {
  const us = Number(row.start_time) * 1000 || Number(row.zo_sql_timestamp);
  return us || undefined;
};

const sessionEndUs = (row: any): number | undefined => {
  const us = Number(row.end_time) * 1000 || Number(row.zo_sql_end_timestamp);
  return us || undefined;
};

const handleCellClick = (payload: any) => {
  if (payload.columnName !== "action_play") return;
  sessionState.data.selectedSession = {
    ...sessionState.data.sessions[payload.row.session_id],
  };
  const start = sessionStartUs(payload.row);
  const end = sessionEndUs(payload.row);
  router.push({
    name: "SessionViewer",
    params: { id: payload.row.session_id },
    query: {
      ...(start && { start_time: start }),
      ...(end && { end_time: end }),
      org_identifier: store.state.selectedOrganization.identifier,
    },
  });
};

const handleSidebarEvent = (event: string, value: any) => {
  if (event === "add-field") {
    sessionState.data.editorValue = applyFilterTerm(value, sessionState.data.editorValue);
  } else if (event === "remove-field") {
    sessionState.data.editorValue = removeFieldCondition(sessionState.data.editorValue, value);
  }
};

const runQuery = () => {
  sessionState.data.resultGrid.currentPage = 0;
  sessionState.data.sessions = {};
  if (dateTime.value.valueType === "relative") {
    const newDate = getConsumableRelativeTime(dateTime.value.relativeTimePeriod);

    if (newDate?.startTime && newDate?.endTime) {
      dateTime.value.startTime = newDate?.startTime;
      dateTime.value.endTime = newDate?.endTime;
    }
  }

  getSessions();
};

function restoreUrlQueryParams() {
  const queryParams = router.currentRoute.value.query;

  const date = {
    startTime: Number(queryParams.from) as number,
    endTime: Number(queryParams.to) as number,
    relativeTimePeriod: (queryParams.period as string) || "",
    valueType: queryParams.period ? "relative" : "absolute",
  };

  if (date && ((date.startTime && date.endTime) || date.relativeTimePeriod)) {
    sessionState.data.datetime = date;
  }

  if (queryParams.query) {
    sessionState.data.editorValue = b64DecodeUnicode(queryParams.query as string) || "";
  }

  if (queryParams.health && HEALTH_SEGMENTS.includes(queryParams.health as HealthSegment)) {
    healthSegment.value = queryParams.health as HealthSegment;
  }

  if (queryParams.session_type && TYPE_SEGMENTS.includes(queryParams.session_type as TypeSegment)) {
    typeSegment.value = queryParams.session_type as TypeSegment;
  }

  if (queryParams.device && DEVICE_SEGMENTS.includes(queryParams.device as DeviceSegment)) {
    deviceSegment.value = queryParams.device as DeviceSegment;
  }
}

function syncDateTimeFromSession() {
  const date = sessionState.data.datetime;
  if (date.valueType === "relative") {
    const resolved = getConsumableRelativeTime(date.relativeTimePeriod);
    if (resolved) dateTime.value = { ...dateTime.value, ...date, ...resolved };
  } else {
    dateTime.value = { ...dateTime.value, ...date };
  }
}

function updateUrlQueryParams() {
  if (!isMounted.value) return;

  const date = sessionState.data.datetime;
  const query: any = {};

  if (date.valueType == "relative") {
    query["period"] = date.relativeTimePeriod;
  } else {
    query["from"] = date.startTime;
    query["to"] = date.endTime;
  }

  query["query"] = b64EncodeUnicode(sessionState.data.editorValue);

  if (healthSegment.value !== "all") query["health"] = healthSegment.value;
  if (typeSegment.value !== "all") query["session_type"] = typeSegment.value;
  if (deviceSegment.value !== "all") query["device"] = deviceSegment.value;

  query["org_identifier"] = store.state.selectedOrganization.identifier;
  // The replaced entry stays marked, so Back to it from another page re-applies its filter.
  if (replaceNextUrlWrite && isEvidenceLink(router.currentRoute.value.query)) {
    query["type"] = "service_versions";
  }
  lastAppliedUrlFilter = urlFilterSignature(query);
  if (replaceNextUrlWrite) router.replace({ query });
  else router.push({ query });
}

const getStarted = () => {
  router.push({
    name: "rumMonitoring",
  });
};

useShortcuts([
  {
    id: "rumSessionsRefresh",
    handler: () => {
      if (!isInputFocused()) runQuery();
    },
  },
  {
    id: "rumSessionsCopyUrl",
    handler: () => shareButtonRef.value?.handleShareClick(),
  },
]);
</script>
