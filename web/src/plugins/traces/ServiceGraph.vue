<template>
  <OCard class="flex h-full flex-col">
    <!-- Top toolbar: [stream-selector] [search-input]  ···spacer···  [legends] -->
    <div class="flex flex-wrap items-center gap-2 gap-y-1 p-1.5 pb-0">
      <!-- Stream selector (hidden when a parent drives selection, e.g. the
           Agent Graph page which selects by agent). -->
      <div
        v-if="!hideStreamSelector"
        data-test="service-graph-stream-selector"
        class="w-44 flex-shrink-0"
      >
        <OSelect
          :model-value="selectedStreamFilter"
          :options="availableStreams.map((s) => ({ label: raw(s), value: s }))"
          labelKey="label"
          valueKey="value"
          class="rounded-default w-auto flex-shrink-0"
          :disabled="availableStreams.length === 0"
          @update:model-value="onStreamFilterChange"
        />
        <OTooltip
          v-if="availableStreams.length === 0"
          :content="t('traces.serviceGraph.noStreamsDetected')"
        />
      </div>
      <!-- Search input (hidden when a parent renders it in its own toolbar). -->
      <div v-if="!hideSearchInput" data-test="service-graph-search-input">
        <OSearchInput
          :model-value="searchInput"
          class="w-56! max-lg:w-40!"
          :placeholder="t('traces.serviceGraph.searchPlaceholder')"
          @update:model-value="onSearchInput"
          clearable
        />
      </div>
      <!-- Spacer -->
      <div class="flex-1" />
      <!-- Legends (horizontal) -->
      <div
        data-test="service-graph-legends"
        class="rounded-default border-card-glass-border! flex max-w-full flex-row flex-wrap items-center gap-3 gap-y-1.5 border p-[0.325rem]"
      >
        <div
          data-test="sg-legend"
          class="flex min-w-0 flex-row flex-wrap items-center gap-3 gap-y-1"
          :title="
            isMobile
              ? `${t('traces.serviceGraph.borderColor')} | ${t('traces.serviceGraph.borderColorMetric')}`
              : undefined
          "
        >
          <div class="text-text-label! mb-0! text-xs font-bold whitespace-nowrap max-md:hidden">
            {{ t("traces.serviceGraph.borderColor") }}
            <span class="font-normal">| {{ t("traces.serviceGraph.borderColorMetric") }}</span>
          </div>
          <OButton
            data-test="sg-legend-errors-only"
            variant="outline"
            size="xs"
            :aria-pressed="errorsOnly"
            :active="errorsOnly"
            @click="setErrorsOnly(!errorsOnly)"
          >
            {{ t("traces.serviceGraph.errorsOnly") }}
          </OButton>
          <OToggleGroup
            :model-value="selectedHealth"
            type="multiple"
            :aria-label="t('traces.serviceGraph.borderColorMetric')"
            class="max-w-full overflow-x-auto"
            @update:model-value="setSelectedHealth"
          >
            <OToggleGroupItem
              v-for="level in healthLevels"
              :key="level.key"
              :value="level.key"
              size="xs"
              :tooltip="isMobile ? raw(`${level.label} ${level.range}`) : undefined"
              :data-test="`sg-legend-${level.key}`"
            >
              <span
                class="h-3 w-3 flex-none rounded-full border-2 bg-transparent"
                :class="{
                  'border-service-health-healthy': level.key === 'healthy',
                  'border-service-health-degraded': level.key === 'degraded',
                  'border-service-health-warning': level.key === 'warning',
                  'border-service-health-critical': level.key === 'critical',
                }"
              />
              {{ level.label }}
              <span class="text-3xs max-md:hidden">{{ level.range }}</span>
            </OToggleGroupItem>
          </OToggleGroup>
          <OButton
            v-if="hasErrorFilter"
            variant="ghost"
            size="icon-xs"
            icon-left="close"
            data-test="sg-legend-clear"
            :aria-label="t('common.clearFilter')"
            @click="clearErrorFilter"
          >
            <OTooltip :content="t('common.clearFilter')" />
          </OButton>
        </div>
        <OSeparator vertical class="mx-1 self-stretch max-md:hidden" />
        <div
          class="flex flex-none flex-row items-center gap-1.5"
          data-test="sg-legend-inferred-dependency"
        >
          <span
            class="border-text-secondary h-3 w-3 flex-none rounded-full border-2 border-dashed bg-transparent"
          />
          <div class="text-text-secondary! text-left text-xs font-semibold">
            {{ t("traces.serviceGraph.dashedRingInferred") }}
          </div>
        </div>
        <OSeparator vertical class="mx-1 self-stretch max-md:hidden" />
        <!-- Inventory chip: total entity count. Click to expand the per-kind
             distribution (read-only; the show/hide toggles live in "Show types"). -->
        <ODropdown side="bottom" align="start">
          <template #trigger>
            <OButton
              data-test="service-graph-entity-count"
              variant="ghost"
              size="xs"
              icon-right="expand-more"
            >
              <span v-if="lastRunAt !== null" class="text-text-secondary font-bold tabular-nums">
                {{ hasErrorFilter ? `${matchedNodes.length} / ${totalEntities}` : totalEntities }}
              </span>
              <span class="text-text-body ms-1">{{ t("traces.serviceGraph.entities") }}</span>
            </OButton>
          </template>
          <div class="min-w-48" data-test="service-graph-entity-distribution">
            <ODropdownGroup :label="t('traces.serviceGraph.distribution')">
              <ODropdownItem
                v-for="row in kindRows"
                :key="row.key"
                :data-test="`service-graph-distribution-${row.key}`"
              >
                {{ row.label }}
                <span class="ms-auto ps-4 tabular-nums opacity-70">{{ row.count }}</span>
              </ODropdownItem>
            </ODropdownGroup>
            <ODropdownSeparator />
            <ODropdownItem data-test="service-graph-distribution-total">
              <span class="font-semibold">{{ t("traces.serviceGraph.total") }}</span>
              <span class="ms-auto ps-4 font-semibold tabular-nums">{{ totalEntities }}</span>
            </ODropdownItem>
          </div>
        </ODropdown>
        <OSeparator vertical class="mx-1 self-stretch" />
        <!-- "Show types": unifies the kind inventory (each kind's count) with
             the kind filter (show/hide) and the layout mode. -->
        <ODropdown side="bottom" align="end">
          <template #trigger>
            <OButton
              data-test="service-graph-density-btn"
              variant="outline"
              size="xs"
              icon-left="filter-list"
              :active="activeFilterCount > 0"
            >
              {{ t("traces.serviceGraph.showTypes") }}
              <!-- Filter-active dot: signals the graph is filtered (some types
                   hidden), not simply empty. Per-type detail lives in the
                   dropdown below. -->
              <span
                v-if="activeFilterCount > 0"
                class="ms-1.5 inline-block h-1.5 w-1.5 rounded-full bg-white"
                data-test="service-graph-active-filter-indicator"
              />
              <OTooltip
                v-if="activeFilterCount > 0"
                :content="t('traces.serviceGraph.typesFiltered')"
              />
            </OButton>
          </template>
          <div class="flex min-w-52 flex-col gap-2 p-2" data-test="service-graph-collapse-mode">
            <div class="text-3xs font-bold uppercase opacity-60">
              {{ t("traces.serviceGraph.layout") }}
            </div>
            <OToggleGroup
              :model-value="collapseMode"
              class="w-full"
              @update:model-value="(v) => setCollapseMode(v as 'auto' | 'expanded' | 'collapsed')"
            >
              <OToggleGroupItem
                v-for="m in ['auto', 'expanded', 'collapsed'] as const"
                :key="m"
                :value="m"
                size="xs"
                class="flex-1"
                :data-test="`service-graph-collapse-${m}`"
              >
                {{ t(`traces.serviceGraph.mode.${m}`) }}
              </OToggleGroupItem>
            </OToggleGroup>
            <div class="text-3xs mt-1 font-bold uppercase opacity-60">
              {{ t("traces.serviceGraph.types") }}
            </div>
            <!-- Each row: type name + live count, with a checkbox to show/hide.
                 Services are always shown, so their row is count-only
                 (non-toggleable). -->
            <div
              v-for="row in kindRows"
              :key="row.key"
              :data-test="
                row.toggleable
                  ? `service-graph-kind-toggle-${row.key}`
                  : `service-graph-kind-count-${row.key}`
              "
              class="flex items-center gap-2 text-xs"
            >
              <OCheckbox
                v-if="row.toggleable"
                size="xs"
                :model-value="!hiddenKinds.has(row.key)"
                @update:model-value="toggleKindVisibility(row.key)"
              />
              <!-- Spacer aligning the always-on Services row with the checkboxes -->
              <span v-else class="inline-block w-3.5 shrink-0" />
              <span class="flex-1">{{ row.label }}</span>
              <span class="tabular-nums opacity-70">{{ row.count }}</span>
            </div>
          </div>
        </ODropdown>
        <OSeparator vertical v-if="resolvedVizType === 'graph'" class="mx-1 self-stretch" />
        <div
          v-if="resolvedVizType === 'graph'"
          data-test="sg-node-size-info"
          class="flex min-w-0 flex-row items-center gap-2"
        >
          <!-- Node Size — Graph View only (Tree View uses fixed sizes) -->
          <div class="text-text-label! mb-0! text-xs font-bold whitespace-nowrap">
            {{ t("traces.serviceGraph.nodeSize") }}
            <span class="font-normal">| {{ t("traces.serviceGraph.nodeSizeMetric") }}</span>
          </div>
          <div class="flex items-center gap-1 py-0!">
            <div class="flex flex-row items-center gap-1.5">
              <span
                class="border-service-health-healthy h-4 w-4 shrink-0 rounded-full border-2 bg-transparent"
              />
              <span class="text-text-secondary! text-xs">{{
                t("traces.serviceGraph.sizeLow")
              }}</span>
            </div>
            <div class="mb-0 text-base tracking-[0.125rem] opacity-35">···</div>
            <div class="flex flex-row items-center gap-1.5">
              <span
                class="border-service-health-healthy h-7 w-7 shrink-0 rounded-full border-2 bg-transparent"
              />
              <span class="text-text-secondary! text-xs">{{
                t("traces.serviceGraph.sizeHigh")
              }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
    <OCardSection
      class="service-graph-container bg-surface-subtle! relative min-h-0 flex-1 overflow-hidden"
    >
      <!-- Graph Visualization -->
      <OCard class="rounded-default h-full">
        <OCardSection class="h-full p-0">
          <div
            data-test="service-graph-container"
            class="graph-container rounded-default bg-surface-subtle relative h-full w-full overflow-hidden"
          >
            <!-- Before the first load settles an empty graph means "not fetched yet", not "no data". -->
            <div
              v-if="loading || (lastRunAt === null && !error)"
              class="flex h-full items-center justify-center"
              data-test="service-graph-loading"
            >
              <div class="flex flex-col items-center text-center">
                <OSpinner size="lg" />
                <div class="text-text-secondary mt-3 text-sm">
                  {{ t("traces.serviceGraph.loading") }}
                </div>
              </div>
            </div>
            <div v-else-if="error" class="flex h-full items-center justify-center p-[0.675rem]">
              <div>
                <OIcon name="error-outline" style="width: 4em; height: 4em" />
                <div class="text-text-heading mt-3 text-xl font-semibold">
                  {{ error }}
                </div>
                <OButton
                  variant="outline"
                  size="sm-action"
                  @click="loadServiceGraph"
                  class="mt-4"
                  icon-left="refresh"
                >
                  {{ t("traces.serviceGraph.retry") }}
                </OButton>
              </div>
            </div>
            <div
              v-else-if="!graphData.nodes.length"
              class="flex h-full items-center justify-center"
            >
              <ServiceGraphNoDataState
                @jump-to-stream-data="(from, to) => $emit('jump-to-stream-data', from, to)"
              />
            </div>
            <div v-else ref="graphContainerRef" class="relative h-full overflow-hidden">
              <!-- The chart options read the container size, so building them before it mounts converts twice. -->
              <ChartRenderer
                v-if="graphContainerRef"
                ref="chartRendererRef"
                data-test="service-graph-chart"
                :data="chartData"
                :key="chartKey"
                :select-data-zoom="false"
                @finished="onChartFinished"
                @painted="onChartFinished"
                class="h-full"
                @click="handleNodeClick"
              />

              <div
                v-if="!filteredGraphData.nodes.length"
                data-test="service-graph-no-matches"
                class="bg-surface-subtle absolute inset-0 flex items-center justify-center"
              >
                <OEmptyState
                  preset="no-service-graph"
                  filtered
                  :hide-action="hideSearchInput && !!searchFilter"
                  @action="clearFilters"
                />
              </div>
              <ChartZoomControls
                v-else
                data-test-prefix="service-graph"
                @zoom-in="zoomIn"
                @zoom-out="zoomOut"
                @fit="fitToScreen"
              />

              <!-- Service Graph Side Panel (node) -->
              <ServiceGraphSidePanel
                v-if="selectedNode"
                :selected-node="selectedNode"
                :graph-data="graphData"
                :time-range="sidePanelTimeRange"
                :visible="showSidePanel"
                :stream-filter="selectedStreamFilter"
                :agent-scope="agentScope"
                :container-el="graphContainerRef"
                @close="handleCloseSidePanel"
                @view-traces="$emit('view-traces', $event)"
              />
            </div>
          </div>
        </OCardSection>
      </OCard>
    </OCardSection>
  </OCard>

  <!-- Settings Dialog -->
  <ODialog
    data-test="service-graph-settings-dialog"
    v-model:open="showSettings"
    size="sm"
    :title="t('traces.serviceGraph.settingsTitle')"
    :secondary-button-label="t('traces.serviceGraph.close')"
    :primary-button-label="t('traces.serviceGraph.reset')"
    @click:secondary="showSettings = false"
    @click:primary="resetSettings"
  >
    <div class="gap-3">
      <div class="text-text-muted text-xs">
        {{ t("traces.serviceGraph.settingsDescription") }}
        <OTooltip :content="t('traces.serviceGraph.settingsTooltip')" />
      </div>
    </div>
  </ODialog>
</template>

<script lang="ts">
import {
  defineComponent,
  ref,
  shallowRef,
  markRaw,
  onMounted,
  onActivated,
  onBeforeUnmount,
  onDeactivated,
  computed,
  watch,
  nextTick,
  type PropType,
} from "vue";
import { useRoute, useRouter } from "vue-router";
import { debounce } from "lodash-es";
import { useStore } from "vuex";
import useTheme from "@/composables/useTheme";
import { raw, useI18nTyped } from "@/types/i18n";
import useBreakpoint from "@/composables/useBreakpoint";
import serviceGraphService from "@/services/service_graph";
import ChartRenderer from "@/components/dashboards/panels/ChartRenderer.vue";
import ServiceGraphSidePanel from "./ServiceGraphNodeSidePanel.vue";
import {
  convertServiceGraphToTree,
  convertServiceGraphToNetwork,
  serviceGraphFocusIds,
  serviceGraphNodeImage,
  SERVICE_GRAPH_HOVER_FOCUS_MAX_NODES,
  type LabelOverlapGate,
  type ServiceGraphFocusIds,
} from "@/utils/traces/convertTraceData";
import { onIconsRasterized } from "@/utils/traces/serviceIconRaster";
import {
  drawServiceGraphFocus,
  NO_FOCUS,
  restoreFocusLabels,
  showFocusLabels,
  swapNodeImages,
  type FocusLabels,
} from "@/utils/traces/serviceGraphSelection";
import { isPendingRouteQuery, replaceRouteQuery } from "@/utils/url/replaceRouteQuery";
import {
  serviceHealthFromErrorRate,
  serviceNodeErrorRate,
  type ServiceHealthStatus,
} from "@/utils/traces/serviceHealth";
import {
  readServiceGraphFilterQuery,
  toHealthLevels,
  writeServiceGraphFilterQuery,
} from "@/utils/traces/serviceGraphFilterQuery";
import {
  applyGraphCollapse,
  GROUP_PREFIX,
  type GEdge,
  type GNode,
} from "@/utils/traces/applyGraphCollapse";
import {
  pointToBezierDistance,
  generateNodeTooltipContent,
  generateEdgeTooltipContent,
  findIncomingEdgeForNode,
} from "@/utils/traces/treeTooltipHelpers";
import useStreams from "@/composables/useStreams";
import useTraces from "@/composables/useTraces";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import ODialog from "@/lib/overlay/Dialog/ODialog.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import type { SelectModelValue } from "@/lib/forms/Select/OSelect.types";
import OSearchInput from "@/lib/forms/SearchInput/OSearchInput.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownGroup from "@/lib/overlay/Dropdown/ODropdownGroup.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import ServiceGraphNoDataState from "./ServiceGraphNoDataState.vue";
import ChartZoomControls from "@/components/traces/ChartZoomControls.vue";
import useChartZoom from "@/composables/traces/useChartZoom";
import { getEffectiveTimeRange } from "@/utils/date";
import { useServicePanelRoute } from "./composables/useServicePanelRoute";

export default defineComponent({
  name: "ServiceGraph",
  components: {
    ChartZoomControls,
    OSeparator,
    ChartRenderer,
    ServiceGraphSidePanel,
    OButton,
    ODialog,
    OSpinner,
    OTooltip,
    OSelect,
    OSearchInput,
    OIcon,
    OCard,
    OEmptyState,
    OCardSection,
    ODropdown,
    ODropdownItem,
    ODropdownGroup,
    ODropdownSeparator,
    OCheckbox,
    OToggleGroup,
    OToggleGroupItem,
    ServiceGraphNoDataState,
  },
  props: {
    // Optional external stream override. When set (e.g. by the standalone
    // Agent Graph page, which selects by agent → its source_stream), it seeds
    // the internal selectedStreamFilter and keeps it in sync, instead of the component
    // sourcing the stream from the shared traces store.
    streamFilter: {
      type: String,
      default: undefined,
    },
    // Hide the built-in stream dropdown when the parent owns selection.
    hideStreamSelector: {
      type: Boolean,
      default: false,
    },
    // Same idea as `hideStreamSelector`: the standalone Service Graph page
    // renders the search box in its own subnav row beside the stream picker,
    // so the built-in one must not render twice.
    hideSearchInput: {
      type: Boolean,
      default: false,
    },
    // Only the Agent Graph page tints, enlarges and rings agents; elsewhere they look like any node.
    agentHighlight: {
      type: Boolean,
      default: false,
    },
    // Optional external control of visualization + layout type. When set (the
    // Agent Graph page owns its own Tree/Graph + layout selection), these win
    // over the shared traces store `searchObj.meta.serviceGraph*Type`. This
    // keeps the Agent Graph fully decoupled from the Traces Service Graph tab:
    // its type no longer bleeds in from that tab, and a remount can't paint the
    // stale shared state. Undefined = fall back to the shared store (the Traces
    // Service Graph tab, which is driven by the SearchBar toolbar).
    vizType: {
      type: String as PropType<"tree" | "graph" | undefined>,
      default: undefined,
    },
    layoutType: {
      type: String,
      default: undefined,
    },
    // Agent scoping (Agent Graph page). When set, the topology is scoped to the
    // selected agent + its environment. ENV-ONLY: version is deliberately NOT a
    // prop and is never forwarded — the graph is version-agnostic.
    agentId: {
      type: String as PropType<string | null>,
      default: null,
    },
    agentName: {
      type: String as PropType<string | null>,
      default: null,
    },
    agentEnv: {
      type: String as PropType<string | null>,
      default: null,
    },
    // env/version may be UNSET (not set); null outside Agent mode.
    agentScope: {
      type: Object as PropType<{
        name: string;
        env: string | null;
        version: string | null;
      } | null>,
      default: null,
    },
    // Optional external time window (Agent Graph page owns its own date picker
    // via useAiDateController). When set it drives the topology query instead of
    // the shared traces store's `searchObj.data.datetime` — otherwise the page's
    // date selection and the graph's query window would be two disconnected
    // clocks, and the graph would show "No service graph data" for a window that
    // actually has topology. Undefined = fall back to the shared traces store
    // (the Traces Service Graph tab, driven by the SearchBar toolbar).
    timeRange: {
      type: Object as PropType<{ startTime: number; endTime: number } | undefined>,
      default: undefined,
    },
  },
  emits: ["view-traces", "request:stream-change", "jump-to-stream-data"],
  setup(props, { emit, expose }) {
    const store = useStore();
    const { isDark } = useTheme();
    const { t } = useI18nTyped();
    const { isMobile } = useBreakpoint();
    const { getStreams } = useStreams(t);
    const { searchObj } = useTraces();

    // Resolved visualization + layout type. A parent that owns its own type
    // selection (the Agent Graph page) passes `vizType`/`layoutType` props;
    // those win. Otherwise fall back to the shared traces store, which the
    // Traces Service Graph tab drives via the SearchBar toolbar. All reads below
    // go through these — never `searchObj.meta.serviceGraph*Type` directly — so
    // the two surfaces stay decoupled.
    const resolvedVizType = computed<"tree" | "graph">(
      () => props.vizType ?? searchObj.meta.serviceGraphVisualizationType,
    );
    const resolvedLayoutType = computed<string>(
      () => props.layoutType ?? searchObj.meta.serviceGraphLayoutType,
    );

    const loading = ref(false);
    // Stamped when a graph load settles — lets a parent page show a
    // "last refreshed" time next to its refresh control.
    const lastRunAt = ref<number | null>(null);
    const error = ref<string | null>(null);
    const showSettings = ref(false);
    const lastUpdated = ref("");

    // Node side panel state
    const selectedNode = ref<any>(null);
    const showSidePanel = ref(false);
    // The selection outlives the panel's close animation, unless another node opens it meanwhile.
    const hideSidePanel = () => {
      showSidePanel.value = false;
      setTimeout(() => {
        if (!showSidePanel.value) selectedNode.value = null;
      }, 300);
    };
    const panelRoute = useServicePanelRoute();
    // The node whose panel entry is still being pushed.
    let openingId: string | undefined;
    // Stored relative start/end go stale, so "now" is resolved on each call.
    const effectiveTimeRange = () =>
      props.timeRange && props.timeRange.startTime && props.timeRange.endTime
        ? { startTime: props.timeRange.startTime, endTime: props.timeRange.endTime }
        : getEffectiveTimeRange(searchObj.data.datetime);
    // The panel shows the window the graph loaded with, so both always cover the same span.
    const sidePanelTimeRange = ref(effectiveTimeRange());

    const chartRendererRef = ref<any>(null);
    const graphContainerRef = ref<HTMLElement | null>(null);

    const route = useRoute();
    const router = useRouter();
    // A cached graph keeps its watchers, so it reads and writes the URL only while shown on its own page.
    const graphPath = route.path;
    const active = ref(true);
    const onGraphRoute = () => active.value && route.path === graphPath;
    // A shared or reloaded link reopens with the same filters; invalid values are dropped.
    const urlFilters = readServiceGraphFilterQuery(route.query);
    const searchFilter = ref(urlFilters.search);
    // What the search box shows; it reaches searchFilter once typing pauses.
    const searchInput = ref(urlFilters.search);
    const selectedHealth = ref<ServiceHealthStatus[]>(urlFilters.health);
    const errorsOnly = ref(urlFilters.errorsOnly);
    const hasErrorFilter = computed(() => errorsOnly.value || selectedHealth.value.length > 0);

    // Stream filter — an external `streamFilter` prop (Agent Graph page) wins;
    // otherwise sync from the traces page selected stream / localStorage.
    const tracesStream = searchObj.data.stream?.selectedStream?.value || "";
    const storedStreamFilter = localStorage.getItem("serviceGraph_streamFilter");
    const selectedStreamFilter = ref(
      props.streamFilter || tracesStream || storedStreamFilter || "default",
    );
    // Keep the internal ref in sync when the parent drives the stream (e.g. the
    // Agent Graph page selecting by agent → its source_stream) AND reload the
    // graph. The built-in dropdown delegates reload to its parent via
    // `request:stream-change`; a parent-driven stream has no such round-trip, so
    // we refetch here directly. `loadServiceGraph` is hoisted (defined later in
    // setup) — safe because the watcher callback only runs on later changes.
    watch(
      () => props.streamFilter,
      (next) => {
        if (next && next !== selectedStreamFilter.value) {
          selectedStreamFilter.value = next;
          loadServiceGraph();
        }
      },
    );
    // Agent scoping (Agent Graph page) changes id/name/env when a different
    // agent is selected. The topology must be re-fetched so it scopes to the
    // newly selected agent + env. ENV-ONLY: no version in the deps — the graph
    // is version-agnostic, so a version switch alone must NOT trigger a refetch.
    watch(
      () => [props.agentId, props.agentName, props.agentEnv],
      () => {
        loadServiceGraph();
      },
    );
    const availableStreams = ref<string[]>([]);

    // Replaced wholesale on every load or filter, so deep reactivity only adds proxy cost.
    const graphData = shallowRef<any>({
      nodes: [],
      edges: [],
    });

    const filteredGraphData = shallowRef<any>({
      nodes: [],
      edges: [],
    });

    // Services that pass the health, error and search filters, before collapse folds any of them.
    const matchedNodes = shallowRef<GNode[]>([]);

    // The panel follows the URL and the drawn graph: a deep link opens once its node loads, and Back,
    // a filter, a hidden kind or a collapsed group that removes the node closes it.
    watch(
      () => [panelRoute.state.value, filteredGraphData.value, active.value] as const,
      ([state, drawn]) => {
        if (!onGraphRoute()) return;
        // The exact spelling wins over a folded one, so a hidden node never hands its panel to a namesake.
        const named = state.open ? panelRoute.find(graphData.value.nodes as GNode[]) : undefined;
        const node = named && (drawn.nodes as GNode[]).some((n) => n.id === named.id) && named;
        if (!node) {
          // Dropping the key keeps a later filter change from reopening a panel the user saw close.
          if (state.open && graphData.value.nodes.length) void panelRoute.close();
          // A clicked node waits here for its panel entry to land.
          if (selectedNode.value && (state.open || openingId !== selectedNode.value.id))
            hideSidePanel();
          return;
        }
        if (!showSidePanel.value || selectedNode.value?.id !== node.id) {
          selectedNode.value = node;
          showSidePanel.value = true;
        }
      },
      { immediate: true },
    );

    // Adaptive-collapse state: when the graph is large, inferred dependency kinds
    // (database/queue/external/rpc) collapse into per-kind boundary nodes so the
    // overview stays readable. Users can drill into a kind, hide a kind, or
    // override the mode. Services are never collapsed.
    const collapseMode = ref<"auto" | "expanded" | "collapsed">("auto");
    const collapseThreshold = ref(40);
    // Per-KIND expand (whole-kind drill-in, e.g. from a future "expand all
    // externals" control) and per-GROUP expand (one caller's boundary, by its
    // full `__group_<kind>__<caller>` id). Clicking a single group toggles only
    // that group so one caller's externals expand without touching another's.
    const expandedKinds = ref<Set<string>>(new Set());
    const expandedGroups = ref<Set<string>>(new Set());
    const hiddenKinds = ref<Set<string>>(new Set());

    /** Toggle a single boundary group by its id (`__group_<kind>__<caller>`). */
    const toggleGroupExpansion = (groupId: string) => {
      const s = new Set(expandedGroups.value);
      s.has(groupId) ? s.delete(groupId) : s.add(groupId);
      expandedGroups.value = s;
      applyFilters();
    };
    const setCollapseMode = (m: "auto" | "expanded" | "collapsed") => {
      collapseMode.value = m;
      applyFilters();
    };

    const toggleKindVisibility = (kind: string) => {
      const s = new Set(hiddenKinds.value);
      s.has(kind) ? s.delete(kind) : s.add(kind);
      hiddenKinds.value = s;
      applyFilters();
    };

    const stats = ref<any>(null);

    // Count nodes by kind (from backend service_type) for the legend. Nodes with
    // no inferred type are instrumented services; the rest are inferred deps.
    const kindCounts = computed(() => {
      const counts = {
        service: 0,
        database: 0,
        queue: 0,
        external: 0,
        rpc: 0,
        agent: 0,
        tool: 0,
        model: 0,
      };
      // Count the RAW backend topology, not the collapsed view — the legend must
      // report the true entity counts regardless of collapse/expand state, and
      // must never count a boundary node (which represents N members) as one.
      for (const n of graphData.value.nodes || []) {
        if ((n as any).is_group) continue;
        const t = (n as any).service_type;
        if (t === "database") counts.database++;
        else if (t === "queue") counts.queue++;
        else if (t === "external") counts.external++;
        else if (t === "rpc") counts.rpc++;
        else if (t === "agent") counts.agent++;
        else if (t === "tool") counts.tool++;
        else if (t === "model") counts.model++;
        else counts.service++;
      }
      return counts;
    });

    // Total entity count for the header inventory chip. Sums every kind.
    const totalEntities = computed(() =>
      Object.values(kindCounts.value).reduce((sum, count) => sum + count, 0),
    );

    // The kind rows for the "Show types" control: label + count + whether the
    // user can hide it. Services are always shown, so only the dependency kinds
    // are toggleable. Order matches the graph's reading order.
    // Health levels for the "Border Color | Errors" legend: label + error-rate
    // range + the CSS class carrying its color token. Data-driven so the legend
    // markup is one v-for.
    const healthLevels = computed(() => [
      {
        key: "healthy",
        label: t("traces.serviceGraph.status.healthy"),
        range: t("traces.serviceGraph.range.healthy"),
      },
      {
        key: "degraded",
        label: t("traces.serviceGraph.status.degraded"),
        range: t("traces.serviceGraph.range.degraded"),
      },
      {
        key: "warning",
        label: t("traces.serviceGraph.status.warning"),
        range: t("traces.serviceGraph.range.warning"),
      },
      {
        key: "critical",
        label: t("traces.serviceGraph.status.critical"),
        range: t("traces.serviceGraph.range.critical"),
      },
    ]);

    const kindRows = computed(() => [
      {
        key: "service",
        label: t("traces.serviceGraph.kind.service"),
        count: kindCounts.value.service,
        toggleable: false,
      },
      {
        key: "database",
        label: t("traces.serviceGraph.kind.database"),
        count: kindCounts.value.database,
        toggleable: true,
      },
      {
        key: "queue",
        label: t("traces.serviceGraph.kind.queue"),
        count: kindCounts.value.queue,
        toggleable: true,
      },
      {
        key: "external",
        label: t("traces.serviceGraph.kind.external"),
        count: kindCounts.value.external,
        toggleable: true,
      },
      {
        key: "rpc",
        label: t("traces.serviceGraph.kind.rpc"),
        count: kindCounts.value.rpc,
        toggleable: true,
      },
      {
        key: "agent",
        label: t("traces.serviceGraph.kind.agent"),
        count: kindCounts.value.agent,
        toggleable: true,
      },
      {
        key: "tool",
        label: t("traces.serviceGraph.kind.tool"),
        count: kindCounts.value.tool,
        toggleable: true,
      },
      {
        key: "model",
        label: t("traces.serviceGraph.kind.model"),
        count: kindCounts.value.model,
        toggleable: true,
      },
    ]);

    // How many entity types the user has hidden. Non-zero means the graph is
    // filtered — the "Show types" button reflects this (active state + count).
    const activeFilterCount = computed(() => hiddenKinds.value.size);

    const { chartKey, zoomIn, zoomOut, fitToScreen } = useChartZoom(
      () => chartRendererRef.value?.chart,
    );

    const chartData = computed(() => {
      if (!filteredGraphData.value.nodes.length) {
        return {
          options: {} as any,
          notMerge: true,
          labelOverlap: undefined,
        };
      }

      const vizType = resolvedVizType.value;
      const layoutType = resolvedLayoutType.value;
      // Fit-to-screen bumps chartKey; re-reading the container size there re-fits a resized panel.
      void chartKey.value;

      const newOptions: { options: any; labelOverlap?: LabelOverlapGate } =
        vizType === "tree"
          ? convertServiceGraphToTree(
              filteredGraphData.value,
              layoutType,
              isDark.value,
              // Pass the live panel height so the tree can auto-shrink its
              // label font + node size to the fit-to-view compression, keeping
              // labels from overlapping on tall (many-leaf) graphs.
              graphContainerRef.value?.clientHeight || 700,
              // Agent highlighting (tint/size/halo) only on the Agent Graph page.
              props.agentHighlight,
              undefined,
              true,
            )
          : convertServiceGraphToNetwork(
              filteredGraphData.value,
              // Graph view defaults to the layered directional layout (deps as
              // terminal leaves); honor an explicit 'force' choice from the user.
              layoutType === "force" ? "force" : "layered",
              new Map(),
              isDark.value,
              undefined,
              graphContainerRef.value?.clientWidth || 1200,
              graphContainerRef.value?.clientHeight || 700,
              // Agent highlighting (tint/size/halo) only on the Agent Graph page.
              props.agentHighlight,
              true,
            );

      return {
        // Read-only for ECharts; markRaw keeps Vue from walking thousands of nodes.
        options: markRaw(newOptions.options),
        labelOverlap: newOptions.labelOverlap,
        // A merge cannot swap the series type (tree <-> graph), so a rebuild replaces the options.
        notMerge: true,
        lazyUpdate: true, // Prevent viewport reset when only styles change
        silent: true, // Disable animations during update to prevent position jumps
      };
    });

    // The selection is drawn on the live chart's elements, never into the options, so a click
    // restyles only the nodes and edges whose focus changes and keeps the user's pan and zoom.
    let drawnFocus: ServiceGraphFocusIds = NO_FOCUS;
    // The series data drawnFocus is on; dropped with the chart, so a cached graph keeps no disposed chart alive.
    let focusData: object | undefined;
    const focusLabels: FocusLabels = { hidden: new Set(), shown: new Set() };

    const liveChart = () => {
      const chart = chartRendererRef.value?.chart;
      return chart && !chart.isDisposed?.() ? chart : undefined;
    };

    const drawFocus = () => {
      const chart = liveChart();
      const series = chartData.value.options.series?.[0];
      if (!chart || !series) return;
      const seriesData = chart.getModel?.()?.getSeriesByIndex(0)?.getData();
      // ECharts may reuse elements, focus states included, across new data, so then all are restyled.
      const fresh = !seriesData || focusData !== seriesData;
      const next = serviceGraphFocusIds(series, selectedNode.value?.id);
      drawServiceGraphFocus(chart, fresh ? undefined : drawnFocus, next, (item) =>
        serviceGraphNodeImage(item.nodeIcon, isDark.value, true),
      );
      drawnFocus = next;
      focusData = seriesData;
      showFocusLabels(chart, next, focusLabels);
    };

    watch(() => selectedNode.value?.id as string | undefined, drawFocus);
    // New bitmaps replace only the images of the nodes that use them, keeping the user's pan and zoom.
    const stopIconListener = onIconsRasterized(() => {
      const chart = liveChart();
      if (!chart) return;
      swapNodeImages(chart, drawnFocus.selected, (item, selected) =>
        serviceGraphNodeImage(item.nodeIcon, isDark.value, selected),
      );
    });

    // Watch for stream filter changes and restore chart viewport
    watch(
      () => selectedStreamFilter.value,
      async () => {
        // Wait for chart to update with new data
        await nextTick();
        setTimeout(() => {
          if (!chartRendererRef.value?.chart) {
            return;
          }

          const chart = chartRendererRef.value.chart;

          // Restore chart to default zoom/pan to fit all content
          chart.dispatchAction({
            type: "restore",
          });
        }, 500); // Longer delay to ensure chart has recalculated positions
      },
    );

    // ECharts' emphasis.lineStyle fires on direct edge hover only, never for a hovered node,
    // so node hover dashes the adjacent links itself.
    const updateEdgeStylesForHover = (hoveredNodeId: string | null) => {
      const chart = chartRendererRef.value?.chart;
      if (!chart) return;

      // Tree view: emphasis.focus:'relative' in the series config handles dimming natively.
      if (resolvedVizType.value !== "graph") return;
      if (filteredGraphData.value.nodes.length > SERVICE_GRAPH_HOVER_FOCUS_MAX_NODES) return;

      const links: any[] = chartData.value.options.series?.[0]?.links ?? [];
      const updatedLinks = links.map((link) => {
        const isAdj =
          hoveredNodeId !== null &&
          (link.source === hoveredNodeId || link.target === hoveredNodeId);
        return {
          ...link,
          lineStyle: {
            ...link.lineStyle,
            type: isAdj ? "dashed" : "solid",
            opacity: hoveredNodeId !== null ? (isAdj ? 1 : 0.15) : 0.6,
          },
        };
      });

      chart.setOption(
        { series: [{ links: updatedLinks }] },
        { notMerge: false, lazyUpdate: false },
      );
    };

    // --- Tree edge tooltip: show node tooltip when hovering edge lines ---
    const setupTreeEdgeTooltips = (chart: any, data: any) => {
      const zr = chart.getZr();
      let hideTimer: ReturnType<typeof setTimeout> | null = null;

      // Custom tooltip element — node tooltips use innerHTML, edge tooltips use an ECharts mini chart
      const tooltipEl = document.createElement("div");
      const isDarkInit = isDark.value;
      /* eslint-disable local/no-hardcoded-px -- raw cssText string for the ECharts tooltip chrome: backdrop blur, hairline border and drop shadow are optical effects, not text-relative lengths */
      tooltipEl.style.cssText = `
        position: absolute; pointer-events: none; z-index: 9999;
        background: ${isDarkInit ? "rgba(22, 22, 26, 0.90)" : "rgba(255, 255, 255, 0.88)"};
        backdrop-filter: blur(24px) saturate(180%);
        -webkit-backdrop-filter: blur(24px) saturate(180%);
        border: 1px solid ${isDarkInit ? "rgba(255,255,255,0.07)" : "rgba(0,0,0,0.06)"};
        border-radius: 0.875rem;
        display: none;
        box-shadow: 0 12px 40px rgba(0,0,0,${isDarkInit ? "0.5" : "0.14"}), 0 1px 0 rgba(255,255,255,${isDarkInit ? "0.04" : "0"}) inset;
        overflow: hidden;
      `;
      /* eslint-enable local/no-hardcoded-px */
      const chartDom = chart.getDom();
      if (!chartDom.style.position || chartDom.style.position === "static") {
        chartDom.style.position = "relative";
      }
      chartDom.appendChild(tooltipEl);

      // Keep tooltip open when user hovers over it (for button interaction)
      tooltipEl.addEventListener("mouseenter", () => {
        if (hideTimer) {
          clearTimeout(hideTimer);
          hideTimer = null;
        }
      });
      tooltipEl.addEventListener("mouseleave", () => {
        if (!hideTimer) {
          hideTimer = setTimeout(() => {
            hideTimer = null;
            activeKey = null;
            hideTooltip();
          }, 150);
        }
      });

      let edgesGroupEl: any = null;
      const bezierEdges: Array<{
        shape: any;
        childName: string;
        parentName: string;
      }> = [];
      const nodePositions: Array<{
        x: number;
        y: number;
        name: string;
        value: number;
      }> = [];

      // TreeView draws each curve between the exact layout coordinates of its two symbols.
      // Roam transforms their common parent, so these local coordinates survive pan and zoom.
      if (data) {
        const ids = new Map<string, string>();
        for (let i = 0; i < data.count(); i++) {
          const layout = data.getItemLayout(i);
          if (!layout) continue;
          const rawNode = data.getRawDataItem(i);
          if (!rawNode?.id) continue;
          const { x, y } = layout;
          ids.set(`${x},${y}`, rawNode.id);
          nodePositions.push({ x, y, name: data.getName(i), value: data.get("value", i) });
          edgesGroupEl ??= data.getItemGraphicEl(i)?.parent;
        }
        for (const el of edgesGroupEl?.children() ?? []) {
          if (el.type !== "bezier-curve") continue;
          const { x1, y1, x2, y2 } = el.shape;
          const parentName = ids.get(`${x1},${y1}`);
          const childName = ids.get(`${x2},${y2}`);
          if (parentName && childName) bezierEdges.push({ shape: el.shape, childName, parentName });
        }
      }

      // Position and show the tooltip at mouse coords
      const positionTooltip = (mouseX: number, mouseY: number) => {
        const cw = chartDom.clientWidth;
        const ch = chartDom.clientHeight;
        let left = mouseX + 15;
        let top = mouseY + 15;
        tooltipEl.style.display = "block";
        if (left + tooltipEl.offsetWidth > cw) left = mouseX - tooltipEl.offsetWidth - 10;
        if (top + tooltipEl.offsetHeight > ch) top = mouseY - tooltipEl.offsetHeight - 10;
        tooltipEl.style.left = left + "px";
        tooltipEl.style.top = top + "px";
      };

      const resetToTextTooltip = () => {
        tooltipEl.style.pointerEvents = "none";
        tooltipEl.style.width = "";
        tooltipEl.style.height = "";
        tooltipEl.style.padding = "0.5625rem 0.8125rem";
        tooltipEl.style.fontSize = "0.75rem";
        tooltipEl.style.lineHeight = "1.5";
        tooltipEl.style.fontFamily = '-apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif';
        tooltipEl.style.letterSpacing = "0.01em";
        tooltipEl.style.whiteSpace = "nowrap";
        tooltipEl.style.color = isDark.value ? "rgba(255,255,255,0.88)" : "rgba(0,0,0,0.82)";
      };

      const showNodeTooltip = (
        mouseX: number,
        mouseY: number,
        nodeName: string,
        requestsOverride?: number,
      ) => {
        resetToTextTooltip();

        // Always use node-level data for the tooltip — same source as border color
        const nodes = graphData.value?.nodes || [];
        const node = nodes.find((n: any) => (n.label || n.id) === nodeName);
        if (!node) {
          tooltipEl.style.display = "none";
          return;
        }

        // Use direction-aware value from tree node when available (matches the
        // label), else fall back to the backend's node-level aggregate.
        const requests = requestsOverride !== undefined ? requestsOverride : node.requests || 0;
        const errors = node.errors || 0;
        const errRate =
          node.error_rate ?? (node.requests > 0 ? (node.errors / node.requests) * 100 : 0);
        tooltipEl.innerHTML = generateNodeTooltipContent(nodeName, requests, errors, errRate);
        positionTooltip(mouseX, mouseY);
      };

      const showStatsTooltip = (
        mouseX: number,
        mouseY: number,
        parentName: string,
        childName: string,
      ) => {
        const edges = graphData.value?.edges || [];
        const edge = findIncomingEdgeForNode(childName, parentName, edges);
        if (!edge) {
          tooltipEl.style.display = "none";
          return;
        }

        resetToTextTooltip();

        const total = edge.total_requests || 0;
        const failed = edge.failed_requests || 0;
        const errRate = edge.error_rate ?? (total > 0 ? (failed / total) * 100 : 0);
        tooltipEl.innerHTML = generateEdgeTooltipContent(
          total,
          failed,
          errRate,
          edge.p50_latency_ns,
          edge.p95_latency_ns,
          edge.p99_latency_ns,
        );
        positionTooltip(mouseX, mouseY);
      };

      const showEdgeTooltip = (
        mouseX: number,
        mouseY: number,
        parentName: string,
        childName: string,
      ) => {
        showStatsTooltip(mouseX, mouseY, parentName, childName);
      };

      const hideTooltip = () => {
        tooltipEl.style.display = "none";
        tooltipEl.style.pointerEvents = "none";
      };

      let activeKey: string | null = null; // tracks current tooltip target
      const HIT_PIXELS = 12; // edge hit area in screen pixels

      const onMouseMove = (e: any) => {
        if (!edgesGroupEl?.transformCoordToLocal) return;
        if (e.event?.buttons || e.event?.touches?.length) {
          if (activeKey) onGlobalOut();
          return;
        }

        // Convert mouse pixel coords → edges group local coords
        const [mx, my] = edgesGroupEl.transformCoordToLocal(e.offsetX, e.offsetY);

        // Compute pixel-to-layout scale so hit area is consistent across zoom levels
        const [ox] = edgesGroupEl.transformCoordToLocal(0, 0);
        const [ox1] = edgesGroupEl.transformCoordToLocal(1, 0);
        const pxToLayout = Math.abs(ox1 - ox) || 1;
        const hitThreshold = HIT_PIXELS * pxToLayout;
        const nodeRadius = 42 * pxToLayout; // half of max symbolSize=80 + small margin

        // Check if mouse is near a node center
        let nearestNode: (typeof nodePositions)[0] | null = null;
        let nearestNodeDist = Infinity;
        for (const np of nodePositions) {
          if (Math.abs(np.x - mx) > nodeRadius || Math.abs(np.y - my) > nodeRadius) continue;
          const d = Math.hypot(np.x - mx, np.y - my);
          if (d < nodeRadius && d < nearestNodeDist) {
            nearestNodeDist = d;
            nearestNode = np;
          }
        }

        if (nearestNode) {
          // Show node tooltip
          if (hideTimer) {
            clearTimeout(hideTimer);
            hideTimer = null;
          }
          const key = `node:${nearestNode.name}`;
          if (key === activeKey) {
            if (tooltipEl.style.display !== "none") positionTooltip(e.offsetX, e.offsetY);
            return;
          }
          activeKey = key;
          showNodeTooltip(e.offsetX, e.offsetY, nearestNode.name, nearestNode.value);
          return;
        }

        // Find nearest bezier edge
        let bestDist = Infinity;
        let bestIdx = -1;
        for (let i = 0; i < bezierEdges.length; i++) {
          // Orthogonal tree control points stay inside the rectangle between the endpoints.
          const { shape } = bezierEdges[i];
          if (
            mx < Math.min(shape.x1, shape.x2) - hitThreshold ||
            mx > Math.max(shape.x1, shape.x2) + hitThreshold ||
            my < Math.min(shape.y1, shape.y2) - hitThreshold ||
            my > Math.max(shape.y1, shape.y2) + hitThreshold
          )
            continue;
          const d = pointToBezierDistance(mx, my, shape);
          if (d < bestDist) {
            bestDist = d;
            bestIdx = i;
          }
        }

        if (bestIdx >= 0 && bestDist < hitThreshold) {
          if (hideTimer) {
            clearTimeout(hideTimer);
            hideTimer = null;
          }
          const edge = bezierEdges[bestIdx];
          const key = `edge:${edge.parentName}->${edge.childName}`;
          if (key === activeKey) {
            if (tooltipEl.style.display !== "none") positionTooltip(e.offsetX, e.offsetY);
            return;
          }
          activeKey = key;
          showEdgeTooltip(e.offsetX, e.offsetY, edge.parentName, edge.childName);
        } else if (activeKey) {
          if (!hideTimer) {
            hideTimer = setTimeout(() => {
              activeKey = null;
              hideTooltip();
              hideTimer = null;
            }, 100);
          }
        }
      };

      const onGlobalOut = () => {
        if (hideTimer) {
          clearTimeout(hideTimer);
          hideTimer = null;
        }
        activeKey = null;
        hideTooltip();
      };

      // Tree zoom never relayouts labels and graph zoom does it every tick, so both settle
      // label overlap once the wheel stops. The gate is read per event: a rebuild replaces it.
      const labelOverlap = (): LabelOverlapGate | undefined => chartData.value.labelOverlap;
      const hidesOverlap = data ? !!data.hostModel.get("labelLayout")?.hideOverlap : false;
      const refreshLabels = debounce(() => {
        const gate = labelOverlap();
        gate?.resume();
        if (chart.isDisposed?.()) return;
        // Labels the focus pass hid come back first, or a sparse chart would keep them hidden.
        restoreFocusLabels(focusLabels);
        if (gate || hidesOverlap) chart.updateLabelLayout();
        showFocusLabels(chart, drawnFocus, focusLabels);
      }, 100);
      const onRoam = (event: { zoom?: number }) => {
        if (!event.zoom) return;
        labelOverlap()?.pause();
        refreshLabels();
      };
      chart.on(data ? "treeroam" : "graphroam", onRoam);
      // A click that ends a pan never deselects, even when the pan came back to where it started.
      let pressedAt: [number, number] | undefined;
      let panned = false;
      const onPress = (e: any) => {
        pressedAt = [e.offsetX, e.offsetY];
        panned = false;
      };
      const onDrag = (e: any) => {
        if (pressedAt && Math.hypot(e.offsetX - pressedAt[0], e.offsetY - pressedAt[1]) >= 3)
          panned = true;
      };
      const onBlankClick = (e: any) => {
        onDrag(e);
        const blank = !e.target && !panned;
        pressedAt = undefined;
        panned = false;
        if (blank) deselectNode();
      };
      zr.on("mousedown", onPress);
      zr.on("mousemove", onDrag);
      zr.on("click", onBlankClick);
      if (data) zr.on("mousemove", onMouseMove);
      zr.on("globalout", onGlobalOut);
      zr.on("mousewheel", onGlobalOut);
      zr.on("mousedown", onGlobalOut);

      // Graph mode: ECharts fires mouseover/mouseout for graph series edges.
      // These share the same showEdgeTooltip/hideTooltip as tree mode.
      const onEChartsEdgeMouseover = (params: any) => {
        if (params.dataType !== "edge" || params.event?.event?.buttons) return;
        const parentName = params.data?.source ?? "";
        const childName = params.data?.target ?? "";
        if (!parentName || !childName) return;
        if (hideTimer) {
          clearTimeout(hideTimer);
          hideTimer = null;
        }
        const mouseX = params.event?.offsetX ?? params.event?.zrX ?? 0;
        const mouseY = params.event?.offsetY ?? params.event?.zrY ?? 0;
        const key = `edge:${parentName}->${childName}`;
        activeKey = key;
        showEdgeTooltip(mouseX, mouseY, parentName, childName);
      };

      const onEChartsEdgeMouseout = (params: any) => {
        if (params.dataType !== "edge") return;
        if (!hideTimer) {
          hideTimer = setTimeout(() => {
            hideTimer = null;
            activeKey = null;
            hideTooltip();
          }, 100);
        }
      };

      // Node hover → animate adjacent edges
      const onNodeMouseover = (params: any) => {
        if (params.dataType !== "node" || params.event?.event?.buttons) return;
        updateEdgeStylesForHover(params.data?.id ?? params.name ?? null);
      };
      const onNodeMouseout = (params: any) => {
        if (params.dataType !== "node") return;
        updateEdgeStylesForHover(null);
      };

      chart.on("mouseover", onEChartsEdgeMouseover);
      chart.on("mouseout", onEChartsEdgeMouseout);
      chart.on("mouseover", onNodeMouseover);
      chart.on("mouseout", onNodeMouseout);

      return () => {
        refreshLabels.cancel();
        labelOverlap()?.resume();
        if (hideTimer) clearTimeout(hideTimer);
        tooltipEl.remove();
        if (chart.isDisposed?.()) return;
        chart.off(data ? "treeroam" : "graphroam", onRoam);
        zr.off("mousedown", onPress);
        zr.off("mousemove", onDrag);
        zr.off("click", onBlankClick);
        if (data) zr.off("mousemove", onMouseMove);
        zr.off("globalout", onGlobalOut);
        zr.off("mousewheel", onGlobalOut);
        zr.off("mousedown", onGlobalOut);
        chart.off("mouseover", onEChartsEdgeMouseover);
        chart.off("mouseout", onEChartsEdgeMouseout);
        chart.off("mouseover", onNodeMouseover);
        chart.off("mouseout", onNodeMouseout);
      };
    };

    let tooltipChart: any;
    let tooltipData: any;
    let tooltipWidth: number | undefined;
    let tooltipHeight: number | undefined;
    let edgeTooltipCleanup: (() => void) | undefined;

    const clearTooltips = () => {
      edgeTooltipCleanup?.();
      edgeTooltipCleanup = undefined;
      tooltipChart = tooltipData = undefined;
    };
    // Puts back the labels the focus pass changed before their chart or data goes.
    const releaseFocus = () => {
      clearTooltips();
      restoreFocusLabels(focusLabels);
      focusData = undefined;
    };

    const onChartFinished = () => {
      const chart = liveChart();
      if (!chart || !filteredGraphData.value.nodes.length) return;
      const seriesData = chart.getModel?.()?.getSeriesByIndex(0)?.getData();
      const data = resolvedVizType.value === "tree" ? seriesData : null;
      const width = chart.getWidth?.();
      const height = chart.getHeight?.();
      const resized = width !== tooltipWidth || height !== tooltipHeight;
      if (chart !== tooltipChart || data !== tooltipData || resized) {
        clearTooltips();
        edgeTooltipCleanup = setupTreeEdgeTooltips(chart, data);
        tooltipChart = chart;
        tooltipData = data;
        tooltipWidth = width;
        tooltipHeight = height;
      }
      // Every render with new data or a new size re-runs overlap hiding, so the focus is redrawn.
      if (focusData !== seriesData) drawFocus();
      else if (resized) showFocusLabels(chart, drawnFocus, focusLabels);
    };

    watch([chartRendererRef, filteredGraphData], releaseFocus);
    // ChartRenderer disposes its chart on deactivation, so pending label and search work must not outlive it.
    onDeactivated(() => {
      active.value = false;
      applySearch.cancel();
      releaseFocus();
    });
    onActivated(() => {
      if (active.value) return;
      active.value = true;
      if (route.path === graphPath) followRoute(false);
    });
    let unmounted = false;
    onBeforeUnmount(() => {
      unmounted = true;
      applySearch.cancel();
      releaseFocus();
      stopIconListener();
    });

    // A relative range keys on its period, so re-stamping "now" alone never forces a second load.
    const loadInputsKey = () => {
      const dt = searchObj.data.datetime;
      return JSON.stringify([
        props.timeRange?.startTime,
        props.timeRange?.endTime,
        dt.type,
        dt.relativeTimePeriod,
        dt.type === "relative" ? null : [dt.startTime, dt.endTime],
        selectedStreamFilter.value,
        props.agentId,
        props.agentName,
        props.agentEnv,
      ]);
    };
    const loadServiceGraph = async (): Promise<void> => {
      // A call made mid-load joins it; the load reruns only if its inputs moved meanwhile.
      if (loading.value) return;
      const inputs = loadInputsKey();

      loading.value = true;
      error.value = null;

      chartKey.value++;
      try {
        const orgId = store.state.selectedOrganization.identifier;

        if (!orgId) {
          throw new Error(t("traces.serviceGraph.noOrganizationSelected"));
        }

        const { startTime, endTime } = effectiveTimeRange();

        // /topology/current reads the rollup metrics, so a load never re-scans raw traces.
        const streamName =
          selectedStreamFilter.value && selectedStreamFilter.value !== "all"
            ? selectedStreamFilter.value
            : undefined;
        const response = await serviceGraphService.getCurrentTopology(orgId, {
          streamName,
          startTime,
          endTime,
          // ENV-ONLY: forward agent id/name/env for agent-scoped topology.
          // agent_version is intentionally never sent (version-agnostic graph).
          agentId: props.agentId,
          agentName: props.agentName,
          agentEnv: props.agentEnv,
        });
        const raw = response?.data ?? { nodes: [], edges: [] };
        const nodeIds = new Set((raw.nodes ?? []).map((n: any) => n.id));
        const nodes = (raw.nodes ?? []).map((n: any) => ({
          id: n.id,
          label: n.label ?? n.id,
          requests: n.requests ?? 0,
          errors: n.errors ?? 0,
          error_rate: serviceNodeErrorRate(n),
          service_type: n.service_type ?? undefined,
        }));
        const edges = (raw.edges ?? [])
          .filter((e: any) => e.to && nodeIds.has(e.to) && (e.from == null || nodeIds.has(e.from)))
          .map((e: any) => ({
            from: e.from ?? null,
            to: e.to,
            total_requests: e.total_requests ?? 0,
            failed_requests: e.failed_requests ?? 0,
            error_rate: e.error_rate ?? 0,
            p50_latency_ns: e.p50_latency_ns ?? 0,
            p95_latency_ns: e.p95_latency_ns ?? 0,
            p99_latency_ns: e.p99_latency_ns ?? 0,
            connection_type: e.connection_type ?? undefined,
          }));

        // The backend does not guarantee order and every layout is order-sensitive, so sorting keeps
        // an identical topology from rendering as a different graph on each fetch.
        nodes.sort((a: any, b: any) => String(a.id).localeCompare(String(b.id)));
        edges.sort((a: any, b: any) => {
          const f = String(a.from ?? "").localeCompare(String(b.from ?? ""));
          return f !== 0 ? f : String(a.to).localeCompare(String(b.to));
        });

        graphData.value = {
          nodes,
          edges,
        };
        sidePanelTimeRange.value = { startTime, endTime };

        // The side panel reads the clicked node's numbers, so it follows the refreshed node or closes when the node is gone.
        const selectedId = selectedNode.value?.id;
        if (selectedId) {
          const refreshed = nodes.find((n: any) => n.id === selectedId);
          if (refreshed) selectedNode.value = refreshed;
          else handleCloseSidePanel();
        }

        // Calculate stats
        const totalRequests = graphData.value.edges.reduce(
          (sum: number, e: any) => sum + e.total_requests,
          0,
        );
        const totalErrors = graphData.value.edges.reduce(
          (sum: number, e: any) => sum + e.failed_requests,
          0,
        );

        stats.value = {
          services: graphData.value.nodes.length,
          connections: graphData.value.edges.length,
          totalRequests,
          totalErrors,
          errorRate: totalRequests > 0 ? (totalErrors / totalRequests) * 100 : 0,
        };

        lastUpdated.value = new Date().toLocaleTimeString();

        // Apply filters and render
        applyFilters();
        lastRunAt.value = Date.now();
      } catch (err: any) {
        console.error("Failed to load service graph:", err);

        // Provide detailed error messages based on error type
        if (err.message === "Request timeout") {
          error.value = t("traces.serviceGraph.errorRequestTimeout");
        } else if (err.response?.status === 404) {
          error.value = t("traces.serviceGraph.errorApiNotFound");
        } else if (err.response?.status === 403) {
          error.value = t("traces.serviceGraph.errorAccessDenied");
        } else if (err.response?.status === 500) {
          error.value = t("traces.serviceGraph.errorServerError");
        } else if (err.message === "Network Error" || !navigator.onLine) {
          error.value = t("traces.serviceGraph.errorNetwork");
        } else {
          error.value =
            err.response?.data?.message || err.message || t("traces.serviceGraph.errorLoadFailed");
        }
      } finally {
        loading.value = false;
      }
      if (!unmounted && loadInputsKey() !== inputs) await loadServiceGraph();
    };

    const onStreamFilterChange = (stream: SelectModelValue) => {
      emit("request:stream-change", stream);
    };

    const applyFilters = () => {
      // ECharts can retain stale edges when a filtered tree loses branches, even with notMerge;
      // clearing drops the old tree in place, without remounting the chart.
      if (!loading.value && resolvedVizType.value === "tree")
        chartRendererRef.value?.chart?.clear();
      let nodes: GNode[] = graphData.value.nodes;
      let edges: GEdge[] = graphData.value.edges;

      if (hasErrorFilter.value) {
        const levels = selectedHealth.value;
        nodes = nodes.filter((node) => {
          const rate = serviceNodeErrorRate(node);
          if (errorsOnly.value && !(node.errors > 0 || rate > 0)) return false;
          return !levels.length || levels.includes(serviceHealthFromErrorRate(rate));
        });
        const visible = new Set(nodes.map((node) => node.id));
        edges = edges.filter((e) => visible.has(e.to) && (e.from == null || visible.has(e.from)));
      }

      // Filter by search
      const trimmedSearch = searchFilter.value?.trim();
      if (trimmedSearch) {
        const search = trimmedSearch.toLowerCase();
        const matchingNodeIds = new Set(
          nodes.filter((n) => n.label.toLowerCase().includes(search)).map((n) => n.id),
        );

        edges = edges.filter(
          (e) => (e.from != null && matchingNodeIds.has(e.from)) || matchingNodeIds.has(e.to),
        );

        const usedNodeIds = new Set([
          ...matchingNodeIds,
          ...edges.map((e) => e.from),
          ...edges.map((e) => e.to),
        ]);
        nodes = nodes.filter((n) => usedNodeIds.has(n.id));
      }
      matchedNodes.value = nodes;

      // Adaptive collapse: fold large dependency fan-outs into boundary nodes,
      // drop hidden kinds, honoring the current mode/expand/hide state.
      filteredGraphData.value = applyGraphCollapse(
        { nodes, edges },
        {
          mode: collapseMode.value,
          expandedKinds: expandedKinds.value,
          expandedGroups: expandedGroups.value,
          hiddenKinds: hiddenKinds.value,
          threshold: collapseThreshold.value,
        },
      );
    };

    const setErrorsOnly = (value: boolean) => {
      errorsOnly.value = value;
      applyFilters();
    };

    const setSelectedHealth = (value: unknown) => {
      selectedHealth.value = toHealthLevels(value);
      applyFilters();
    };

    const clearErrorFilter = () => {
      errorsOnly.value = false;
      selectedHealth.value = [];
      applyFilters();
    };

    // Applies a search once its effective text changes, so a repeated value never rebuilds the graph.
    const commitSearch = (value: string): Promise<void> | undefined => {
      applySearch.cancel();
      searchInput.value = value;
      if (value.trim() === searchFilter.value.trim()) return undefined;
      searchFilter.value = value;
      applyFilters();
      return writeFilterQuery();
    };
    const applySearch = debounce(commitSearch, 300);
    const onSearchInput = (value: string | number | null | undefined) => {
      searchInput.value = String(value ?? "");
      if (searchInput.value) applySearch(searchInput.value);
      else commitSearch("");
    };

    const clearFilters = () => {
      applySearch.cancel();
      searchInput.value = searchFilter.value = "";
      hiddenKinds.value = new Set();
      errorsOnly.value = false;
      selectedHealth.value = [];
      applyFilters();
    };

    const writeFilterQuery = (): Promise<void> | undefined => {
      if (!onGraphRoute()) return undefined;
      return replaceRouteQuery(router, route, (query) =>
        writeServiceGraphFilterQuery(query, {
          health: selectedHealth.value,
          errorsOnly: errorsOnly.value,
          search: searchFilter.value,
        }),
      );
    };
    watch([selectedHealth, errorsOnly, searchFilter], writeFilterQuery, { immediate: true });

    // The graph follows the URL that Back, Forward or another writer leaves.
    const followRoute = (own: boolean) => {
      const next = readServiceGraphFilterQuery(route.query);
      // Invalid or repeated values are rewritten to the form the graph shows.
      void replaceRouteQuery(router, route, (query) => writeServiceGraphFilterQuery(query, next));
      if (!own) {
        // A search still waiting for its pause belongs to the entry the user left.
        applySearch.cancel();
        searchInput.value =
          searchFilter.value.trim() === next.search ? searchFilter.value : next.search;
      }
      if (
        next.errorsOnly === errorsOnly.value &&
        next.search === searchFilter.value.trim() &&
        next.health.join() === selectedHealth.value.join()
      )
        return;
      errorsOnly.value = next.errorsOnly;
      searchFilter.value = next.search;
      selectedHealth.value = next.health;
      applyFilters();
    };
    watch(
      () => route.query,
      () => {
        // A write through replaceRouteQuery keeps a typed draft; Back, Forward and other navigation drop it,
        // even to equal filters.
        if (onGraphRoute()) followRoute(isPendingRouteQuery(route));
        else applySearch.cancel();
      },
      // Synchronous, so a local edit made later in the same tick is never overwritten by this URL.
      { flush: "sync" },
    );

    watch(
      () => resolvedLayoutType.value,
      () => {
        chartKey.value++;
      },
    );

    // Watch shared datetime — reload when SearchBar changes time range
    watch(
      () => searchObj.data.datetime,
      () => {
        loadServiceGraph();
      },
      { deep: true },
    );

    // Watch the parent-supplied window (Agent Graph page's date picker) — reload
    // when it changes, so the graph tracks that page's date selection rather than
    // the disconnected shared traces datetime.
    watch(
      () => props.timeRange,
      () => {
        if (props.timeRange) loadServiceGraph();
      },
      { deep: true },
    );

    // Keep selectedStreamFilter in sync when Traces/Spans tab changes the global stream
    watch(
      () => searchObj.data.stream.selectedStream.value,
      (newStream) => {
        if (newStream && newStream !== selectedStreamFilter.value) {
          selectedStreamFilter.value = newStream;
          localStorage.setItem("serviceGraph_streamFilter", newStream);
          loadServiceGraph();
        }
      },
    );

    const formatNumber = (num: number) => {
      if (num >= 1000000) return (num / 1000000).toFixed(1) + "M";
      if (num >= 1000) return (num / 1000).toFixed(1) + "K";
      return num.toString();
    };

    // Load trace streams using the same method as the Traces search page
    const loadTraceStreams = async () => {
      try {
        const res = (await getStreams("traces", false, false)) as {
          list?: { name: string }[];
        };
        if (res?.list && res.list.length > 0) {
          availableStreams.value = res.list.map((stream) => stream.name);
        }
      } catch (e) {
        console.error("Error loading trace streams:", e);
      }
    };

    // Settings handler
    const resetSettings = () => {
      // Reset to default settings if needed
      showSettings.value = false;
    };

    // Side Panel Handlers
    const handleNodeClick = (params: any) => {
      // A collapsed boundary node: clicking it expands/collapses that kind
      // instead of opening the side panel.
      const d = params?.data;
      if (d?.isVirtualRoot) return;
      const clickedId: string | undefined = d?.id ?? d?.name;
      if (d?.is_group || clickedId?.startsWith?.(GROUP_PREFIX)) {
        // Boundary id is `__group_<kind>__<caller>`. Toggle THIS specific group
        // (one caller's dependencies) — not the whole kind — so expanding
        // payment's externals leaves product's externals collapsed.
        if (clickedId) toggleGroupExpansion(clickedId);
        return;
      }
      // Check if it's a node click (for graph visualization)
      if (params.dataType === "node" && params.data) {
        // Check if clicking the same node - if so, close the panel
        if (selectedNode.value && selectedNode.value.id === params.data.id) {
          deselectNode();
        } else {
          void openPanel(params.data);
        }
      }
      // For tree visualization, check if it's a tree node
      else if (params.componentType === "series" && params.data && params.data.name) {
        // Find the actual node data from graphData
        const nodeData = graphData.value.nodes.find(
          (n: any) => n.label === params.data.name || n.id === params.data.name,
        );

        if (nodeData) {
          // Check if clicking the same node - if so, close the panel
          if (selectedNode.value && selectedNode.value.id === nodeData.id) {
            deselectNode();
          } else {
            void openPanel(nodeData);
          }
        } else {
          console.warn("[ServiceGraph] Could not find node data for:", params.data.name);
        }
      }
    };

    const openPanel = async (node: any) => {
      selectedNode.value = node;
      showSidePanel.value = true;
      const id = node.id;
      openingId = id;
      try {
        // A typed search lands in the entry it was typed on, before the panel entry is pushed.
        await applySearch.flush();
        if (selectedNode.value?.id !== id) return;
        await panelRoute.open(
          node.name || node.label || node.id,
          node.where_key || "",
          "operations",
          node.service_type || "",
        );
      } finally {
        if (openingId === id) openingId = undefined;
      }
    };

    // Clicking the selected node again or the empty canvas drops the selection and its panel.
    const deselectNode = () => {
      if (panelRoute.state.value.open) void panelRoute.close();
      showSidePanel.value = false;
      selectedNode.value = null;
    };

    const handleCloseSidePanel = () => {
      if (panelRoute.state.value.open) void panelRoute.close();
      hideSidePanel();
    };

    onMounted(async () => {
      await loadTraceStreams();
      loadServiceGraph();
    });

    // Public API for parent pages (e.g. Agent Graph page's header refresh, and
    // the standalone Service Graph page, whose subnav-row stream picker calls
    // `onStreamFilterChange` — it owns its own stream list because `expose()`
    // unwraps refs, which would hand the parent a non-reactive snapshot).
    expose({
      refresh: loadServiceGraph,
      loading,
      lastRunAt,
      onStreamFilterChange,
      setSearchFilter: (v: string) => {
        applySearch.cancel();
        searchInput.value = searchFilter.value = v;
        applyFilters();
      },
    });

    return {
      isMobile,
      raw,
      t,
      loading,
      lastRunAt,
      error,
      graphData,
      filteredGraphData,
      matchedNodes,
      kindCounts,
      totalEntities,
      kindRows,
      activeFilterCount,
      healthLevels,
      selectedHealth,
      errorsOnly,
      hasErrorFilter,
      clearErrorFilter,
      clearFilters,
      setErrorsOnly,
      setSelectedHealth,
      stats,
      showSettings,
      lastUpdated,
      searchFilter,
      searchInput,
      onSearchInput,
      selectedStreamFilter,
      availableStreams,
      chartData,
      chartKey,
      chartRendererRef,
      graphContainerRef,
      onChartFinished,
      searchObj,
      resolvedVizType,
      loadServiceGraph,
      formatNumber,
      applyFilters,
      onStreamFilterChange,
      resetSettings,
      // Adaptive collapse
      collapseMode,
      collapseThreshold,
      expandedKinds,
      expandedGroups,
      hiddenKinds,
      toggleGroupExpansion,
      setCollapseMode,
      toggleKindVisibility,
      zoomIn,
      zoomOut,
      fitToScreen,
      // Node side panel
      selectedNode,
      showSidePanel,
      sidePanelTimeRange,
      handleNodeClick,
      handleCloseSidePanel,
    };
  },
});
</script>
