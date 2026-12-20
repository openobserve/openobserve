<template>
  <OCard class="flex h-full flex-col">
    <!-- The graph's own legend lives in the canvas, so switching Graph/Tree never resizes this row. -->
    <div
      data-test="service-graph-toolbar"
      class="flex flex-wrap items-center gap-2 gap-y-1"
      :class="pageEdge ? 'px-page-edge pt-1.5' : 'p-1.5 pb-0'"
    >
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
          v-model="searchFilter"
          class="w-56! max-lg:w-40!"
          :placeholder="t('traces.serviceGraph.searchPlaceholder')"
          :debounce="300"
          @update:model-value="applyFilters"
          clearable
        />
      </div>
      <OStatStrip
        :items="healthStats"
        :loading="lastRunAt === null"
        compact
        selectable
        multiple
        :row="false"
        :selected-keys="healthFilters"
        data-test="service-graph-health-filter"
        @update:selected-keys="onHealthFiltersUpdate"
      />
      <OButton
        variant="ghost"
        size="icon-xs"
        icon-left="info-outline"
        :aria-label="t('traces.serviceGraph.healthTiersInfo', healthRanges)"
        data-test="service-graph-health-info"
      >
        <OTooltip :content="t('traces.serviceGraph.healthTiersInfo', healthRanges)" />
      </OButton>
      <div class="flex-1" />
      <!-- "Show types" filter: the total entity count, the layout mode and each kind's count + show/hide. -->
      <ODropdown side="bottom" align="end">
        <template #trigger>
          <OButton
            data-test="service-graph-density-btn"
            variant="outline"
            size="xs"
            icon-left="filter-list"
            :active="activeFilterCount > 0"
          >
            {{ entityCountLabel }}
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
          <div class="text-3xs font-bold opacity-60">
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
          <div class="text-3xs mt-1 font-bold opacity-60">
            {{ t("traces.serviceGraph.types") }}
          </div>
          <!-- Services are always shown, so their row is count-only. -->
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
            <span v-else class="inline-block w-3.5 shrink-0" />
            <span class="flex-1">{{ row.label }}</span>
            <span class="tabular-nums opacity-70">{{ row.count }}</span>
          </div>
        </div>
      </ODropdown>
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
              <slot name="empty">
                <ServiceGraphNoDataState
                  @jump-to-stream-data="(from, to) => $emit('jump-to-stream-data', from, to)"
                />
              </slot>
            </div>
            <div v-else ref="graphContainerRef" class="relative h-full overflow-hidden">
              <ChartRenderer
                ref="chartRendererRef"
                data-test="service-graph-chart"
                :data="chartData"
                :key="chartKey"
                render-type="svg"
                class="h-full"
                :class="{ invisible: !filteredGraphData.nodes.length }"
                @click="handleNodeClick"
              />

              <!-- Laid over the chart: the hover handlers are bound to its instance. -->
              <OEmptyState
                v-if="!filteredGraphData.nodes.length"
                size="hero"
                filtered
                :title="t('emptyState.noServicesCatalog.title')"
                class="absolute! inset-0"
                data-test="service-graph-filter-empty"
                @action="clearFilters"
              />

              <ChartZoomControls
                v-if="filteredGraphData.nodes.length"
                data-test-prefix="service-graph"
                @zoom-in="zoomIn"
                @zoom-out="zoomOut"
                @fit="fitToScreen"
              />

              <div
                v-if="filteredGraphData.nodes.length"
                data-test="service-graph-legend"
                class="rounded-default border-border-default bg-surface-panel text-text-secondary pointer-events-none absolute start-3 bottom-3 z-10 flex flex-col gap-1 border px-2 py-1.5 text-xs"
              >
                <div class="flex items-center gap-1.5" data-test="sg-legend-inferred-dependency">
                  <span
                    class="border-text-secondary h-3 w-3 flex-none rounded-full border-2 border-dashed bg-transparent"
                  />
                  <span>{{ t("traces.serviceGraph.dashedRingInferred") }}</span>
                </div>
                <div
                  v-if="incidentOverlay && resolvedVizType === 'graph'"
                  class="flex items-center gap-1.5"
                  data-test="sg-legend-linked-incidents"
                >
                  <span class="text-text-label font-semibold">{{
                    t("traces.serviceGraph.legendLinkedIncidents")
                  }}</span>
                  <span class="border-incident-link w-5 flex-none border-t-2" />
                  <span>{{ t("traces.serviceGraph.legendLikelyCause") }}</span>
                  <span class="border-incident-link w-5 flex-none border-t-2 border-dashed" />
                  <span>{{ t("traces.serviceGraph.legendPossiblyRelated") }}</span>
                </div>
              </div>

              <!-- Service Graph Side Panel (node) -->
              <ServiceGraphSidePanel
                v-if="selectedNode"
                :selected-node="selectedNode"
                :graph-data="callGraphData"
                :time-range="sidePanelTimeRange"
                :visible="showSidePanel"
                :stream-filter="selectedStreamFilter"
                :agent-scope="agentScope"
                :container-el="graphContainerRef"
                :width="sidePanelWidth"
                :traces-navigable="!incidents"
                @close="handleCloseSidePanel"
                @view-traces="$emit('view-traces', $event)"
              >
                <template #before-content>
                  <IncidentMapNodeIncidents
                    v-if="incidentOverlay"
                    :overlay="incidentOverlay"
                    :node="selectedNode"
                    @open-incident="$emit('open-incident', $event)"
                  />
                </template>
              </ServiceGraphSidePanel>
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
  onMounted,
  onBeforeUnmount,
  computed,
  watch,
  nextTick,
  shallowRef,
  markRaw,
  type PropType,
} from "vue";
import { useStore } from "vuex";
import useTheme from "@/composables/useTheme";
import useBreakpoint from "@/composables/useBreakpoint";
import { raw, useI18nTyped } from "@/types/i18n";
import serviceGraphService from "@/services/service_graph";
import ChartRenderer from "@/components/dashboards/panels/ChartRenderer.vue";
import ServiceGraphSidePanel from "./ServiceGraphNodeSidePanel.vue";
import {
  cableDownColor,
  cableLinksText,
  convertServiceGraphToTree,
  convertServiceGraphToNetwork,
  restingEdgeOpacity,
} from "@/utils/traces/convertTraceData";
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
  isHiddenTreeEdge,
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
import OCard from "@/lib/core/Card/OCard.vue";
import OCardSection from "@/lib/core/Card/OCardSection.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import OStatStrip from "@/lib/data/StatStrip/OStatStrip.vue";
import type { StatItem, StatTone } from "@/lib/data/StatStrip/OStatStrip.types";
import type { ServiceHealthStatus } from "@/utils/traces/serviceHealth";
import {
  HEALTH_TIERS,
  countNodesByHealth,
  countNodesByKind,
  filterServiceGraph,
  searchMatches,
} from "@/utils/traces/serviceGraphHealthFilter";
import { mapTopologyResponse, type TopologyResponse } from "@/utils/traces/serviceGraphTopology";
import {
  findFocusNode,
  incidentProtectedIds,
  overlayView,
  type IncidentOverlay,
} from "@/utils/incidents/incidentMap";
import { foldAnchors, foldIncidentNeighbours, isFoldId } from "@/utils/incidents/incidentFold";
import IncidentMapNodeIncidents from "@/components/alerts/incidentMap/IncidentMapNodeIncidents.vue";
import OCheckbox from "@/lib/forms/Checkbox/OCheckbox.vue";
import OToggleGroup from "@/lib/core/ToggleGroup/OToggleGroup.vue";
import OToggleGroupItem from "@/lib/core/ToggleGroup/OToggleGroupItem.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import ServiceGraphNoDataState from "./ServiceGraphNoDataState.vue";
import ChartZoomControls from "@/components/traces/ChartZoomControls.vue";
import useChartZoom from "@/composables/traces/useChartZoom";
import { getEffectiveTimeRange } from "@/utils/date";
import { useServicePanelRoute } from "./composables/useServicePanelRoute";
import {
  createHoverScheduler,
  dedupeHoverEdges,
  hoverLinks,
} from "./composables/useGraphEdgeHover";

export default defineComponent({
  name: "ServiceGraph",
  components: {
    ChartZoomControls,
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
    OCardSection,
    ODropdown,
    OStatStrip,
    OCheckbox,
    OToggleGroup,
    OToggleGroupItem,
    OEmptyState,
    ServiceGraphNoDataState,
    IncidentMapNodeIncidents,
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
    /** A full-bleed page: the toolbar sits on the page's edge, in line with the scope row above. */
    pageEdge: {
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
    // Agent-node highlighting (indigo tint, larger size, radar-ping halo) is a
    // treatment for the dedicated Agent Graph page ONLY. On the regular Service
    // Graph tab agents are rendered like any other node. The Agent Graph page
    // sets this true; every other mount leaves it false.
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
    // Incident Map: also reads the incidents placed on the graph and their links.
    incidents: {
      type: Boolean,
      default: false,
    },
    // With `incidents`: reads only the placed incidents' neighbourhoods.
    aroundIncidents: {
      type: Boolean,
      default: false,
    },
    // With `incidents`: the incident whose Service map tab this is.
    subject: {
      type: String as PropType<string | null>,
      default: null,
    },
    // Reads only edges that touch these services (an incident's Service map tab).
    around: {
      type: Array as PropType<string[]>,
      default: () => [],
    },
    // A node to centre on; a service opens its side panel, an entity opens none.
    focusNode: {
      type: String as PropType<string | null>,
      default: null,
    },
  },
  emits: [
    "view-traces",
    "request:stream-change",
    "jump-to-stream-data",
    "open-incident",
    "incidents-loaded",
    "load-failed",
  ],
  setup(props, { emit, expose }) {
    const store = useStore();
    const { isDark } = useTheme();
    const { t } = useI18nTyped();
    const { xl2Up } = useBreakpoint();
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
    // The clicked ECharts data item is only ever replaced, never edited in place.
    const selectedNode = shallowRef<any>(null);
    const showSidePanel = ref(false);
    const panelRoute = useServicePanelRoute();
    // Stored relative start/end go stale, so "now" is resolved on each call.
    const effectiveTimeRange = () =>
      props.timeRange && props.timeRange.startTime && props.timeRange.endTime
        ? { startTime: props.timeRange.startTime, endTime: props.timeRange.endTime }
        : getEffectiveTimeRange(searchObj.data.datetime);
    // The panel shows the window the graph loaded with, so both always cover the same span.
    const sidePanelTimeRange = ref(effectiveTimeRange());

    const chartRendererRef = ref<any>(null);
    const graphContainerRef = ref<HTMLElement | null>(null);
    // clientWidth is not reactive, so the layout tracks the container through an observer; whole pixels stop sub-pixel rebuilds.
    const containerWidth = ref(0);
    let containerObserver: ResizeObserver | null = null;
    const measureContainer = (el: HTMLElement) => {
      const width = Math.round(el.clientWidth);
      if (width !== containerWidth.value) containerWidth.value = width;
    };
    watch(
      graphContainerRef,
      (el) => {
        containerObserver?.disconnect();
        containerObserver = null;
        if (!el) return;
        measureContainer(el);
        if (typeof ResizeObserver === "undefined") return;
        containerObserver = new ResizeObserver(() => measureContainer(el));
        containerObserver.observe(el);
      },
      { immediate: true, flush: "post" },
    );

    const searchFilter = ref("");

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

    // Both are only ever replaced whole, so deep proxies over every node and edge buy nothing.
    const graphData = shallowRef<any>({
      nodes: [],
      edges: [],
    });

    // The panel lists callers and callees, so entity edges stay out of it.
    const callGraphData = computed(() =>
      props.incidents
        ? {
            nodes: graphData.value.nodes,
            edges: graphData.value.edges.filter((e: any) => !e.edge_kind),
          }
        : graphData.value,
    );

    const filteredGraphData = shallowRef<any>({
      nodes: [],
      edges: [],
    });

    // The incidents block of the last response; null unless this view asks for incidents.
    const incidentOverlay = shallowRef<IncidentOverlay | null>(null);
    // Below 2xl a 36% panel is too narrow for its header, so it takes the Traces width.
    const sidePanelWidth = computed(() => (incidentOverlay.value && xl2Up.value ? 36 : 60));

    // A refreshed deep link arrives before the graph nodes load, so the panel opens once its node appears.
    watch(
      () => [panelRoute.state.value, graphData.value.nodes] as const,
      ([state, nodes]) => {
        if (!state.open) {
          showSidePanel.value = false;
          return;
        }
        const node = panelRoute.find<any>(nodes);
        // An entity has no panel, whatever the link names.
        if (node && !node.entity && (!showSidePanel.value || selectedNode.value?.id !== node.id)) {
          selectedNode.value = node;
          showSidePanel.value = true;
        }
      },
      { immediate: true },
    );

    // A focus opens its node's side panel once; closing the panel afterwards sticks.
    // A different focus later is a new link, so it replaces whatever panel is open.
    let focusedFor: string | null = null;
    watch(
      [() => props.focusNode, () => graphData.value.nodes],
      ([focus, nodes]) => {
        if (!focus || focus === focusedFor) return;
        const node = findFocusNode(nodes, focus);
        if (!node) return;
        const refocused = focusedFor !== null;
        focusedFor = focus;
        if (node.entity) {
          // The panel an earlier focus opened would show a node the map no longer centres on.
          if (refocused && showSidePanel.value) handleCloseSidePanel();
          return;
        }
        // A panel already in the URL at load is the user's own; the sync watcher above opens it.
        if (panelRoute.state.value.open && !refocused) return;
        selectedNode.value = node;
        showSidePanel.value = true;
        void panelRoute.open(
          node.label || node.id,
          "",
          "operations",
          node.service_type || "",
          undefined,
          true,
        );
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
      lastChartOptions = null;
      applyFilters();
    };
    const setCollapseMode = (m: "auto" | "expanded" | "collapsed") => {
      collapseMode.value = m;
      // "Expanded" turns folds off; without this, the folds a user opened would come back open.
      if (props.incidents && m === "expanded") {
        expandedGroups.value = new Set([...expandedGroups.value].filter((id) => !isFoldId(id)));
      }
      lastChartOptions = null;
      applyFilters();
    };

    const toggleKindVisibility = (kind: string) => {
      const s = new Set(hiddenKinds.value);
      s.has(kind) ? s.delete(kind) : s.add(kind);
      hiddenKinds.value = s;
      lastChartOptions = null;
      applyFilters();
    };

    const stats = ref<any>(null);

    // Counts the raw topology, so a boundary node never counts as one entity and collapse state never changes the totals.
    const kindCounts = computed(() => countNodesByKind(graphData.value.nodes || []));

    const shownEntityCount = ref(0);

    const entityCountLabel = computed(() => {
      if (lastRunAt.value === null) return t("traces.serviceGraph.entityCount", { count: "—" }, 2);
      const total = kindCounts.value.total;
      const count = isFiltered.value
        ? t("common.countOfTotal", { count: shownEntityCount.value, total })
        : total;
      return t("traces.serviceGraph.entityCount", { count }, total);
    });

    const healthCounts = computed(() => countNodesByHealth(graphData.value.nodes || []));
    const healthFilters = ref<ServiceHealthStatus[]>([]);
    const HEALTH_TONES: Record<ServiceHealthStatus, StatTone> = {
      healthy: "success",
      degraded: "warning",
      warning: "orange",
      critical: "error",
    };
    const healthStats = computed<StatItem[]>(() =>
      HEALTH_TIERS.map((tier) => ({
        key: tier,
        label: t(`traces.serviceGraph.status.${tier}`),
        value: healthCounts.value[tier],
        tone: HEALTH_TONES[tier],
        dataTest: `service-graph-health-${tier}`,
      })),
    );
    const healthRanges = computed(() => ({
      healthy: t("traces.serviceGraph.range.healthy"),
      degraded: t("traces.serviceGraph.range.degraded"),
      warning: t("traces.serviceGraph.range.warning"),
      critical: t("traces.serviceGraph.range.critical"),
    }));
    const onHealthFiltersUpdate = (keys: string[]) => {
      healthFilters.value = HEALTH_TIERS.filter((tier) => keys.includes(tier));
      lastChartOptions = null;
      applyFilters();
    };
    const overlayDraw = computed(() =>
      incidentOverlay.value
        ? overlayView(incidentOverlay.value, filteredGraphData.value, graphData.value)
        : null,
    );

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
      // Entities exist only where the incident overlay reads them.
      ...(props.incidents
        ? [
            {
              key: "workload",
              label: t("traces.serviceGraph.kind.workload"),
              count: kindCounts.value.workload,
              toggleable: true,
            },
            {
              key: "pod",
              label: t("traces.serviceGraph.kind.pod"),
              count: kindCounts.value.pod,
              toggleable: true,
            },
            {
              key: "k8s_node",
              label: t("traces.serviceGraph.kind.k8s_node"),
              count: kindCounts.value.k8s_node,
              toggleable: true,
            },
            {
              key: "host",
              label: t("traces.serviceGraph.kind.host"),
              count: kindCounts.value.host,
              toggleable: true,
            },
            {
              key: "managed_db",
              label: t("traces.serviceGraph.kind.managed_db"),
              count: kindCounts.value.managed_db,
              toggleable: true,
            },
            {
              key: "net_device",
              label: t("traces.serviceGraph.kind.net_device"),
              count: kindCounts.value.net_device,
              toggleable: true,
            },
          ]
        : []),
    ]);

    // How many entity types the user has hidden. Non-zero means the graph is
    // filtered — the "Show types" button reflects this (active state + count).
    const activeFilterCount = computed(() => hiddenKinds.value.size);

    const isFiltered = computed(
      () =>
        !!searchFilter.value?.trim() ||
        healthFilters.value.length > 0 ||
        hiddenKinds.value.size > 0,
    );
    const clearFilters = () => {
      searchFilter.value = "";
      healthFilters.value = [];
      hiddenKinds.value = new Set();
      lastChartOptions = null;
      applyFilters();
    };

    const { chartKey, zoomIn, zoomOut, fitToScreen } = useChartZoom(
      () => chartRendererRef.value?.chart,
      () => {
        lastChartOptions = null;
      },
    );

    // Restore drag-to-pan (map-style). The shared ChartRenderer arms the
    // `dataZoomSelect` global cursor on every render, which turns a drag into a
    // rectangle-select and HIJACKS it away from the graph's `roam` pan — the
    // reason you couldn't move the graph left/right/up/down. This graph has no
    // dataZoom, so we turn that cursor mode OFF: once the chart exists, and again
    // each time something arms it (ChartRenderer re-arms it on every setOption).
    const disablePanBlockingCursor = (chart: any) => {
      chart?.dispatchAction?.({
        type: "takeGlobalCursor",
        key: "dataZoomSelect",
        dataZoomSelectActive: false,
      });
    };
    // The action is a full chart update, so clearing on every `finished` render re-renders forever.
    const onGlobalCursorTaken = (payload: any) => {
      if (payload?.key === "dataZoomSelect" && payload.dataZoomSelectActive) {
        disablePanBlockingCursor(chartRendererRef.value?.chart);
      }
    };
    watch(
      [chartKey, () => chartRendererRef.value?.chart],
      () => {
        const chart = chartRendererRef.value?.chart;
        if (!chart) return;
        disablePanBlockingCursor(chart);
        chart.off?.("globalcursortaken", onGlobalCursorTaken);
        chart.on?.("globalcursortaken", onGlobalCursorTaken);
      },
      { immediate: true, flush: "post" },
    );

    // Non-reactive memo to prevent unnecessary recreation for graph view.
    // Kept as a plain variable so writes are not reactive side effects.
    let lastChartOptions: { key: number; canvas: string; data: any } | null = null;

    // A focus view opens its side panel, so the graph is laid out in the width beside it and drawn
    // there at full size; a redraw keeps it there with no pan or zoom.
    const focusOpensPanel = () => {
      const focus = props.focusNode;
      if (!focus) return false;
      const node = findFocusNode(graphData.value.nodes, focus);
      return !node?.entity;
    };
    const networkCanvas = () => {
      const chartWidth = containerWidth.value || 1200;
      return {
        width: focusOpensPanel() ? chartWidth * (1 - sidePanelWidth.value / 100) : chartWidth,
        height: graphContainerRef.value?.clientHeight || 700,
        chartWidth,
      };
    };

    const chartData = computed(() => {
      if (!filteredGraphData.value.nodes.length) {
        return { options: {}, notMerge: true };
      }

      const vizType = resolvedVizType.value;
      const layoutType = resolvedLayoutType.value;

      const hasActiveFilters = searchFilter.value?.trim() || healthFilters.value.length > 0;
      const canvas = networkCanvas();
      const canvasKey = `${canvas.width}x${canvas.height}/${canvas.chartWidth}`;

      // Use cached options if chartKey hasn't changed (prevents double rendering)
      // BUT only if no filters are active and no new baselines have arrived
      if (
        vizType === "graph" &&
        lastChartOptions &&
        chartKey.value === lastChartOptions.key &&
        lastChartOptions.canvas === canvasKey &&
        !hasActiveFilters
      ) {
        return {
          options: lastChartOptions.data.options,
          // Full-replace even on a cache hit: graph uses fixed node positions,
          // so replacing re-renders at the same coordinates (no jump) while
          // never leaving a stale wrong-type series behind. Consistent with the
          // fresh-compute path below.
          notMerge: true,
          lazyUpdate: true,
          silent: true,
        };
      }

      const newOptions =
        vizType === "tree"
          ? convertServiceGraphToTree(
              filteredGraphData.value,
              layoutType,
              isDark.value,
              // Pass the live panel height so the tree can auto-shrink its
              // label font + node size to the fit-to-view compression, keeping
              // labels from overlapping on tall (many-leaf) graphs.
              graphContainerRef.value?.clientHeight || 700,
              // Agent highlighting (tint/size/ping) only on the Agent Graph page.
              props.agentHighlight,
              canvas.chartWidth,
            )
          : convertServiceGraphToNetwork(
              filteredGraphData.value,
              // Graph view defaults to the layered directional layout (deps as
              // terminal leaves); honor an explicit 'force' choice from the user.
              layoutType === "force" ? "force" : "layered",
              new Map(),
              isDark.value,
              undefined,
              canvas.width,
              canvas.height,
              // Agent highlighting (tint/size/ping) only on the Agent Graph page.
              props.agentHighlight,
              {
                badges: overlayDraw.value?.badges,
                incidentLinks: overlayDraw.value?.links,
              },
              canvas.chartWidth,
            );

      // Cache the options for graph view
      // BUT only if no filters are active (to avoid caching filtered states)
      if (vizType === "graph" && !hasActiveFilters) {
        lastChartOptions = { key: chartKey.value, canvas: canvasKey, data: newOptions };
      } else if (hasActiveFilters) {
        // Clear cache when filtering to ensure fresh render on filter removal
        lastChartOptions = null;
      }

      // ChartRenderer deep-watches the options; a raw tree skips that walk, a new wrapper still triggers it.
      if (newOptions.options) markRaw(newOptions.options);
      return {
        ...newOptions,
        // Always full-replace. ECharts cannot swap a series TYPE via a merge, so
        // a merge leaves the previous `tree` series in place and Graph View
        // renders blank after a tree→graph switch. Both views use fixed node
        // positions (tree: computeTreeLayout; graph: layered layout with explicit
        // x/y), so a replace re-renders at the same coordinates — no zoom/pan
        // jump — while guaranteeing the series swaps.
        notMerge: true,
        lazyUpdate: true, // Prevent viewport reset when only styles change
        silent: true, // Disable animations during update to prevent position jumps
      };
    });

    // Use ECharts select action to persistently highlight selected node
    watch(
      () => selectedNode.value?.id,
      async (newId, oldId) => {
        await nextTick();

        if (!chartRendererRef.value?.chart) {
          return;
        }

        const chart = chartRendererRef.value.chart;

        // Unselect the old node (if any)
        if (oldId) {
          chart.dispatchAction({
            type: "unselect",
            seriesIndex: 0,
            name: oldId,
          });
        }

        // Select the new node (if any)
        if (newId) {
          chart.dispatchAction({
            type: "select",
            seriesIndex: 0,
            name: newId,
          });
        }
      },
      { flush: "post" },
    );

    // Watch for theme changes and re-apply selection
    watch(
      () => store.state.theme,
      async () => {
        // Increment chartKey to force regeneration with new theme colors
        chartKey.value++;

        // Save the current selected node ID (in case it changes during the delay)
        const nodeIdToReselect = selectedNode.value?.id;

        // Use setTimeout to wait for chart to be fully regenerated after theme change
        setTimeout(() => {
          if (!chartRendererRef.value?.chart || !nodeIdToReselect) {
            return;
          }

          const chart = chartRendererRef.value.chart;

          // Re-apply node selection
          chart.dispatchAction({
            type: "select",
            seriesIndex: 0,
            name: nodeIdToReselect,
          });
        }, 500); // 500ms delay to ensure chart has fully regenerated
      },
    );

    // --- Graph view: flowing edge animation on node hover ---
    //
    // ECharts' emphasis.lineStyle only fires on direct edge hover, NOT when a
    // connected node is hovered. We handle it explicitly: on node mouseover we
    // call setOption to switch adjacent edges to dashed (→ CSS animation fires),
    // on mouseout we restore them to solid.
    //
    // We replicate the same edge deduplication used in convertServiceGraphToNetwork
    // so the links array index order matches ECharts' internal data array.
    let hoverEdgesFor: unknown = null;
    let hoverEdges: any[] = [];
    const dedupedHoverEdges = () => {
      if (hoverEdgesFor !== filteredGraphData.value) {
        hoverEdgesFor = filteredGraphData.value;
        hoverEdges = dedupeHoverEdges(filteredGraphData.value.edges || []);
      }
      return hoverEdges;
    };

    // A merge replaces each link's style, so an infra edge keeps the bend it was drawn with.
    const drawnBends = computed(() => {
      const bends = new Map<string, number>();
      if (!overlayDraw.value) return bends;
      for (const link of chartData.value.options?.series?.[0]?.links ?? []) {
        const bend = link.lineStyle?.curveness;
        if (bend && !link.is_incident_link) bends.set(`${link.source}|||${link.target}`, bend);
      }
      return bends;
    });

    const applyEdgeStylesForHover = (hoveredNodeId: string | null) => {
      const chart = chartRendererRef.value?.chart;
      if (!chart) return false;

      // Tree view: emphasis.focus:'relative' in the series config handles dimming natively.
      // No manual dispatch needed — ECharts triggers it on mouseover automatically.
      if (resolvedVizType.value !== "graph") return false;

      const badges = overlayDraw.value?.badges;
      const bends = drawnBends.value;
      const links: unknown[] = hoverLinks(
        dedupedHoverEdges(),
        hoveredNodeId,
        (edge) => restingEdgeOpacity(badges, edge.from, edge.to),
        (edge) => bends.get(`${edge.from}|||${edge.to}`) ?? 0,
        cableDownColor(isDark.value),
      );
      // A merge replaces the whole links array, so the incident arrows must ride along.
      if (overlayDraw.value?.links.length) {
        const drawn = chartData.value.options?.series?.[0]?.links ?? [];
        links.push(...drawn.filter((link: any) => link.is_incident_link));
      }
      chart.setOption({ series: [{ links }] }, { notMerge: false, lazyUpdate: false });
      return true;
    };

    // ECharts fires mouseout and the next mouseover in one dispatch, so only the last state is applied.
    const edgeHover = createHoverScheduler(applyEdgeStylesForHover);
    const updateEdgeStylesForHover = (hoveredNodeId: string | null) =>
      edgeHover.request(hoveredNodeId);
    // A new option or a new chart instance redraws the original links.
    watch([chartData, chartKey, () => chartRendererRef.value?.chart], () => edgeHover.reset());

    // --- Tree edge tooltip: show node tooltip when hovering edge lines ---
    let edgeTooltipCleanup: (() => void) | null = null;
    let pendingTooltipSetup: ReturnType<typeof setTimeout> | null = null;

    const setupTreeEdgeTooltips = (chart: any) => {
      const zr = chart.getZr();
      // Graph series store [x, y] layouts and draw no bezier curves, so the hit tests below never match there.
      const isTreeView = resolvedVizType.value === "tree";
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

      // Cached edge data: bezier shapes + parent/child names
      let edgesGroupEl: any = null;
      let bezierEdges: Array<{
        shape: any;
        childName: string;
        parentName: string;
      }> = [];
      let nodePositions: Array<{
        idx: number;
        x: number;
        y: number;
        name: string;
        value: number;
      }> = [];

      // Robust child access — handles children(), _children, or childAt/childCount
      const getChildren = (group: any): any[] => {
        if (typeof group.children === "function") return group.children();
        if (Array.isArray(group._children)) return group._children;
        const count = typeof group.childCount === "function" ? group.childCount() : 0;
        const result: any[] = [];
        for (let i = 0; i < count; i++) {
          const c = group.childAt?.(i);
          if (c) result.push(c);
        }
        return result;
      };

      // Check if a group contains bezier-curve children
      const hasBezierChildren = (group: any): boolean => {
        const kids = getChildren(group);
        return kids.some((c: any) => c.type === "bezier-curve");
      };

      // Recursively search for a group containing bezier-curve elements
      const findBezierGroup = (el: any, depth = 0): any => {
        if (!el || depth > 6) return null;
        if (el.type === "group" && hasBezierChildren(el)) return el;
        for (const child of getChildren(el)) {
          const found = findBezierGroup(child, depth + 1);
          if (found) return found;
        }
        return null;
      };

      // Build into local vars, then atomic-swap so onMouseMove never sees partial state
      const buildEdgeData = () => {
        const newBezierEdges: typeof bezierEdges = [];
        let foundCurve = false;
        const newNodePositions: typeof nodePositions = [];
        let newEdgesGroupEl: any = null;

        try {
          const series = chart.getModel()?.getSeriesByIndex(0);
          if (!series) return;
          const data = series.getData();
          const count = data.count();

          if (!isTreeView) {
            for (let i = 0; i < count; i++) {
              const nodeEl = data.getItemGraphicEl(i);
              if (nodeEl) {
                edgesGroupEl = nodeEl.parent;
                bezierEdges = [];
                nodePositions = [];
                return;
              }
            }
            return;
          }

          // Collect node layout positions + names + direction-aware value
          for (let i = 0; i < count; i++) {
            const layout = data.getItemLayout(i);
            if (layout) {
              newNodePositions.push({
                idx: i,
                x: layout.x,
                y: layout.y,
                name: data.getName(i),
                value: data.get("value", i) as number,
              });
            }
          }

          // Find first node with a graphic element (node 0 may be invisible virtual root)
          let firstNodeEl = null;
          for (let i = 0; i < count; i++) {
            firstNodeEl = data.getItemGraphicEl(i);
            if (firstNodeEl) break;
          }
          if (!firstNodeEl) return;

          // Walk up from node, search siblings at each level for bezier-curve group
          let current = firstNodeEl;
          while (current?.parent && !newEdgesGroupEl) {
            const parent = current.parent;
            for (const sibling of getChildren(parent)) {
              if (sibling === current) continue;
              if (sibling.type === "group" && hasBezierChildren(sibling)) {
                newEdgesGroupEl = sibling;
                break;
              }
            }
            current = parent;
          }

          // Fallback: recursive search from ZRender root
          if (!newEdgesGroupEl) {
            const zrStorage = zr.storage;
            const roots = zrStorage?.getRoots?.() || zrStorage?._roots || [];
            for (const root of roots) {
              newEdgesGroupEl = findBezierGroup(root);
              if (newEdgesGroupEl) break;
            }
          }

          if (!newEdgesGroupEl) {
            // A tree with no lines must not keep the previous tree's lines; nodes share the parent's coordinates.
            edgesGroupEl = firstNodeEl.parent;
            bezierEdges = [];
            nodePositions = newNodePositions;
            return;
          }

          // Collect bezier shapes + match endpoints to node names
          for (const bezier of getChildren(newEdgesGroupEl)) {
            if (bezier.type !== "bezier-curve" || !bezier.shape) continue;
            foundCurve = true;
            if (isHiddenTreeEdge(bezier)) continue;
            const { x1, y1, x2, y2 } = bezier.shape;

            let parentName = "";
            let pDist = Infinity;
            let childName = "";
            let cDist = Infinity;
            for (const np of newNodePositions) {
              const dp = Math.hypot(np.x - x1, np.y - y1);
              if (dp < pDist) {
                pDist = dp;
                parentName = np.name;
              }
              const dc = Math.hypot(np.x - x2, np.y - y2);
              if (dc < cDist) {
                cDist = dc;
                childName = np.name;
              }
            }
            newBezierEdges.push({
              shape: { ...bezier.shape },
              childName,
              parentName,
            });
          }
        } catch {
          return; // Keep previous good data on error
        }

        // Skip a frame with no curves yet; an empty list is still valid when every curve is a hidden wrapper line.
        if (newEdgesGroupEl && foundCurve) {
          edgesGroupEl = newEdgesGroupEl;
          bezierEdges = newBezierEdges;
          nodePositions = newNodePositions;
        }
      };

      // Debounce: only rebuild 200ms after the last `finished` event
      // (avoids rebuilding during animation frames where shapes are intermediate)
      let buildTimer: ReturnType<typeof setTimeout> | null = null;
      const debouncedBuild = () => {
        if (buildTimer) clearTimeout(buildTimer);
        buildTimer = setTimeout(buildEdgeData, 200);
      };
      chart.on("finished", debouncedBuild);
      // Also try immediately (works if chart already rendered)
      buildEdgeData();

      // NOTE: the agent "radar ping" halo is NOT drawn here. It is baked into
      // each agent node's own symbol SVG (see getServiceIconDataUrl) as native
      // SMIL <animate> rings — the graph renders in SVG mode, so they animate.
      // Doing it in the symbol (rather than an ECharts `graphic` overlay) keeps
      // the halo perfectly centred on the node and moving/zooming with it; the
      // overlay approach drifted because `graphic` lives outside the roam
      // (pan/zoom) transform applied to the series group.

      // Use imported helper functions for testability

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
        const node = nodeByName().get(nodeName);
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
        // A fold's edges sum several calls and exist only in the drawn graph.
        const drawnEdge =
          isFoldId(parentName) || isFoldId(childName)
            ? filteredGraphData.value.edges.find(
                (e: any) => e.from === parentName && e.to === childName,
              )
            : undefined;
        const edge = drawnEdge ?? findIncomingEdgeForNode(childName, parentName, edges);
        // A cable says how many of its links are down; no other entity edge has anything to say.
        if (edge?.edge_kind === "cabled" && edge.cables != null) {
          resetToTextTooltip();
          tooltipEl.textContent = cableLinksText(t, edge.cables, edge.down ?? 0);
          positionTooltip(mouseX, mouseY);
          return;
        }
        // An entity edge carries no calls, so it has no numbers to show.
        if (!edge || edge.edge_kind) {
          tooltipEl.style.display = "none";
          return;
        }

        resetToTextTooltip();

        // Its numbers are zero placeholders, so only the reason shows.
        if (edge.no_traffic) {
          tooltipEl.textContent = t("serviceVersions.catalog.healthNoTraffic");
          positionTooltip(mouseX, mouseY);
          return;
        }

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

      // The tooltip's content only depends on these, so an unchanged target just moves it.
      let rendered: { key: string; data: unknown; dark: boolean; shown: boolean } | null = null;
      const hideTooltip = () => {
        rendered = null;
        tooltipEl.style.display = "none";
        tooltipEl.style.pointerEvents = "none";
      };

      let nodesFor: unknown = null;
      let nodesByName = new Map<string, any>();
      // First node per name wins, as the linear search it replaces did.
      const nodeByName = () => {
        if (nodesFor !== graphData.value) {
          nodesFor = graphData.value;
          nodesByName = new Map();
          for (const n of graphData.value?.nodes || []) {
            const name = n.label || n.id;
            if (!nodesByName.has(name)) nodesByName.set(name, n);
          }
        }
        return nodesByName;
      };

      const showTarget = (key: string, mouseX: number, mouseY: number, render: () => void) => {
        if (
          rendered &&
          rendered.key === key &&
          rendered.data === graphData.value &&
          rendered.dark === isDark.value
        ) {
          if (rendered.shown) positionTooltip(mouseX, mouseY);
          return;
        }
        render();
        rendered = {
          key,
          data: graphData.value,
          dark: isDark.value,
          shown: tooltipEl.style.display === "block",
        };
      };

      let activeKey: string | null = null; // tracks current tooltip target
      const HIT_PIXELS = 12; // edge hit area in screen pixels

      const scheduleHide = () => {
        if (!hideTimer) {
          hideTimer = setTimeout(() => {
            activeKey = null;
            hideTooltip();
            hideTimer = null;
          }, 100);
        }
      };

      const hitTest = (e: any) => {
        if (!edgesGroupEl?.transformCoordToLocal) return;
        if (!isTreeView) {
          if (activeKey) scheduleHide();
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
          activeKey = key;
          const { name, value } = nearestNode;
          showTarget(`${key}:${value}`, e.offsetX, e.offsetY, () =>
            showNodeTooltip(e.offsetX, e.offsetY, name, value),
          );
          return;
        }

        // Find nearest bezier edge
        let bestDist = Infinity;
        let bestIdx = -1;
        for (let i = 0; i < bezierEdges.length; i++) {
          const d = pointToBezierDistance(mx, my, bezierEdges[i].shape);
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
          activeKey = key;
          showTarget(key, e.offsetX, e.offsetY, () =>
            showEdgeTooltip(e.offsetX, e.offsetY, edge.parentName, edge.childName),
          );
        } else if (activeKey) {
          scheduleHide();
        }
      };

      // At most one hit test per frame: the first move runs at once, the latest of the rest on the next frame.
      let moveFrame = 0;
      let queuedMove: any = null;
      const onMouseMove = (e: any) => {
        if (moveFrame) {
          queuedMove = e;
          return;
        }
        hitTest(e);
        moveFrame = requestAnimationFrame(() => {
          moveFrame = 0;
          const next = queuedMove;
          queuedMove = null;
          if (next) onMouseMove(next);
        });
      };

      const onGlobalOut = () => {
        queuedMove = null;
        if (hideTimer) {
          clearTimeout(hideTimer);
          hideTimer = null;
        }
        activeKey = null;
        hideTooltip();
      };

      zr.on("mousemove", onMouseMove);
      zr.on("globalout", onGlobalOut);

      // Graph mode: ECharts fires mouseover/mouseout for graph series edges.
      // These share the same showEdgeTooltip/hideTooltip as tree mode.
      const onEChartsEdgeMouseover = (params: any) => {
        // An incident link is no call edge; the stats lookup would fall back to an unrelated one.
        if (params.dataType !== "edge" || params.data?.is_incident_link) return;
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
        if (params.dataType !== "edge" || params.data?.is_incident_link) return;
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
        if (params.dataType !== "node") return;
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
        zr.off("mousemove", onMouseMove);
        zr.off("globalout", onGlobalOut);
        chart.off("mouseover", onEChartsEdgeMouseover);
        chart.off("mouseout", onEChartsEdgeMouseout);
        chart.off("mouseover", onNodeMouseover);
        chart.off("mouseout", onNodeMouseout);
        chart.off("finished", debouncedBuild);
        if (moveFrame) cancelAnimationFrame(moveFrame);
        if (buildTimer) clearTimeout(buildTimer);
        if (hideTimer) clearTimeout(hideTimer);
        tooltipEl.remove();
      };
    };

    // Set up edge tooltips whenever chart is (re)created for tree view
    watch(
      chartKey,
      async () => {
        // Clean up previous handlers
        if (edgeTooltipCleanup) {
          edgeTooltipCleanup();
          edgeTooltipCleanup = null;
        }
        // Cancel any pending setup to avoid duplicates
        if (pendingTooltipSetup) {
          clearTimeout(pendingTooltipSetup);
          pendingTooltipSetup = null;
        }
        await nextTick();
        pendingTooltipSetup = setTimeout(() => {
          pendingTooltipSetup = null;
          const chart = chartRendererRef.value?.chart;
          if (chart) {
            edgeTooltipCleanup = setupTreeEdgeTooltips(chart);
          }
        }, 300);
      },
      { flush: "post" },
    );

    // Watch for data loading completion to set up tooltips on initial load
    // This handles the case where chartKey changes before the chart is rendered
    watch(
      () => loading.value,
      async (isLoading, wasLoading) => {
        // Only trigger when loading changes from true to false (data just loaded)
        if (wasLoading && !isLoading) {
          // Clean up previous handlers first
          if (edgeTooltipCleanup) {
            edgeTooltipCleanup();
            edgeTooltipCleanup = null;
          }
          // Cancel any pending setup to avoid duplicates
          if (pendingTooltipSetup) {
            clearTimeout(pendingTooltipSetup);
            pendingTooltipSetup = null;
          }

          await nextTick();
          // Longer delay to ensure chart is fully rendered with new data
          pendingTooltipSetup = setTimeout(() => {
            pendingTooltipSetup = null;
            const chart = chartRendererRef.value?.chart;
            if (chart) {
              edgeTooltipCleanup = setupTreeEdgeTooltips(chart);
            }
          }, 500);
        }
      },
    );

    // When visualization type changes (tree↔graph), the chart component is reused
    // but the series type swaps via setOption. Re-register tooltip handlers so both
    // ZRender (tree) and ECharts edge events (graph) work correctly after the swap.
    watch(
      () => resolvedVizType.value,
      async () => {
        if (edgeTooltipCleanup) {
          edgeTooltipCleanup();
          edgeTooltipCleanup = null;
        }
        // Cancel any pending setup to avoid duplicates
        if (pendingTooltipSetup) {
          clearTimeout(pendingTooltipSetup);
          pendingTooltipSetup = null;
        }
        await nextTick();
        pendingTooltipSetup = setTimeout(() => {
          pendingTooltipSetup = null;
          const chart = chartRendererRef.value?.chart;
          if (chart) {
            edgeTooltipCleanup = setupTreeEdgeTooltips(chart);
          }
        }, 300);
      },
    );

    let unmounted = false;
    // The in-flight topology request, aborted by Cancel and on unmount.
    let loadController: AbortController | null = null;
    const cancel = () => {
      loadController?.abort();
      loadController = null;
      loading.value = false;
    };
    onBeforeUnmount(() => {
      unmounted = true;
      containerObserver?.disconnect();
      containerObserver = null;
      cancel();
      edgeHover.dispose();
      // Clear any pending tooltip setup
      if (pendingTooltipSetup) {
        clearTimeout(pendingTooltipSetup);
        pendingTooltipSetup = null;
      }
      if (edgeTooltipCleanup) {
        edgeTooltipCleanup();
        edgeTooltipCleanup = null;
      }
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
        props.around.join(","),
        props.incidents,
        props.aroundIncidents,
        props.subject,
      ]);
    };
    // Inputs of the last load that returned a graph, so a picker re-stamping the same window does not fetch twice.
    let loadedInputs: string | null = null;
    const loadServiceGraph = async (): Promise<void> => {
      // A call made mid-load joins it; the load reruns only if its inputs moved meanwhile.
      if (loading.value) return;
      const inputs = loadInputsKey();

      loading.value = true;
      error.value = null;
      const controller = new AbortController();
      loadController = controller;

      // Clear cache to force chart regeneration with fresh data
      lastChartOptions = null;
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
          around: props.around,
          incidents: props.incidents,
          aroundIncidents: props.incidents && props.aroundIncidents,
          subject: props.incidents ? (props.subject ?? undefined) : undefined,
          signal: controller.signal,
        });
        const raw: TopologyResponse = response?.data ?? {};
        const { nodes, edges } = mapTopologyResponse(raw);

        graphData.value = {
          nodes,
          edges,
        };
        incidentOverlay.value = props.incidents ? (raw.incidents ?? null) : null;
        emit("incidents-loaded", incidentOverlay.value, raw.meta);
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
        loadedInputs = inputs;
      } catch (err: any) {
        if (controller.signal.aborted) return;
        console.error("Failed to load service graph:", err);
        emit("load-failed", err.response?.status);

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
        if (loadController === controller) {
          loadController = null;
          loading.value = false;
        }
      }
      if (!unmounted && loadInputsKey() !== inputs) await loadServiceGraph();
    };

    const onStreamFilterChange = (stream: SelectModelValue) => {
      emit("request:stream-change", stream);
    };

    const applyFilters = () => {
      const { nodes, edges } = filterServiceGraph<GNode, GEdge>(graphData.value, {
        search: searchFilter.value ?? "",
        tiers: healthFilters.value,
      });

      shownEntityCount.value = countNodesByKind(
        nodes.filter((n) => !hiddenKinds.value.has(n.service_type ?? "")),
      ).total;

      // Adaptive collapse: fold large dependency fan-outs into boundary nodes,
      // drop hidden kinds, honoring the current mode/expand/hide state.
      const collapsed = applyGraphCollapse(
        { nodes, edges },
        {
          mode: collapseMode.value,
          expandedKinds: expandedKinds.value,
          expandedGroups: expandedGroups.value,
          hiddenKinds: hiddenKinds.value,
          threshold: collapseThreshold.value,
          protectedIds: protectedForCollapse(),
        },
      );
      filteredGraphData.value = foldAroundIncidents(collapsed);
    };

    // What an incident sits on or walks through must stay a node of its own, not a collapsed dependency.
    const protectedForCollapse = () => {
      const overlay = incidentOverlay.value;
      if (!props.incidents || !overlay) return undefined;
      const focus = props.focusNode
        ? findFocusNode(graphData.value.nodes, props.focusNode)
        : undefined;
      const protectedIds = incidentProtectedIds(overlay, graphData.value);
      if (focus) protectedIds.add(focus.id);
      return protectedIds;
    };

    // The nodes a fold must leave in place: the focus, the open panel's node and search matches.
    const foldKeep = () => {
      const keep = searchMatches(graphData.value.nodes, searchFilter.value ?? "");
      const focus = props.focusNode;
      const node = focus ? findFocusNode(graphData.value.nodes, focus) : undefined;
      if (node) keep.add(node.id);
      if (selectedNode.value?.id) keep.add(selectedNode.value.id);
      return keep;
    };

    const foldAroundIncidents = (graph: { nodes: GNode[]; edges: GEdge[] }) => {
      const overlay = incidentOverlay.value;
      if (!props.incidents || !overlay) return graph;
      return foldIncidentNeighbours(graph, {
        ...foldAnchors(overlay, graphData.value),
        keep: foldKeep(),
        expanded: expandedGroups.value,
        enabled: collapseMode.value !== "expanded",
        t,
      });
    };

    // A node the user turns to stays drawn; refolding only when one is hidden keeps the view still.
    watch([() => props.focusNode, () => selectedNode.value?.id], () => {
      if (!props.incidents || !incidentOverlay.value) return;
      const keep = foldKeep();
      const hides = filteredGraphData.value.nodes.some(
        (n: GNode) =>
          isFoldId(n.id) && !n.is_expanded && n.member_ids?.some((id: string) => keep.has(id)),
      );
      if (!hides) return;
      lastChartOptions = null;
      applyFilters();
    });

    // Watch resolved viz/layout state changes (SearchBar toolbar for the Traces
    // Service Graph tab, or the Agent Graph page's own selector via props).
    watch(
      () => resolvedVizType.value,
      () => {
        // Only clear the cache — do NOT bump chartKey (that would recreate the
        // ChartRenderer and replay the tree expand animation). The clean series
        // swap comes from chartData rendering with notMerge:true (full replace),
        // which lets a `type:"tree"` series be replaced by a `type:"graph"` one
        // (and vice-versa) — a merge cannot swap series types.
        lastChartOptions = null;
      },
    );

    watch(
      () => resolvedLayoutType.value,
      () => {
        chartKey.value++;
      },
    );

    // An explicit refresh calls loadServiceGraph directly; a window change only reloads when the window moved.
    const loadIfInputsChanged = () => {
      if (!loading.value && loadInputsKey() === loadedInputs) return;
      loadServiceGraph();
    };

    // Watch shared datetime — reload when SearchBar changes time range
    watch(
      () => searchObj.data.datetime,
      () => {
        loadIfInputsChanged();
      },
      { deep: true },
    );

    // Watch the parent-supplied window (Agent Graph page's date picker) — reload
    // when it changes, so the graph tracks that page's date selection rather than
    // the disconnected shared traces datetime.
    watch(
      () => props.timeRange,
      () => {
        if (props.timeRange) loadIfInputsChanged();
      },
      { deep: true },
    );

    // Primitive sources: an array getter would fire on every new `around` identity.
    watch(
      [
        () => props.around.join(","),
        () => props.incidents,
        () => props.aroundIncidents,
        () => props.subject,
      ],
      () => {
        loadServiceGraph();
      },
    );

    // Keep selectedStreamFilter in sync when Traces/Spans tab changes the global stream
    watch(
      () => searchObj.data.stream.selectedStream.value,
      (newStream) => {
        // The Incident Map reads every stream; the shared Traces stream must not narrow it.
        if (props.incidents) return;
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
      if (d?.is_entity) return;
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
          if (panelRoute.state.value.open) void panelRoute.close();
          showSidePanel.value = false;
          selectedNode.value = null;
        } else {
          selectedNode.value = params.data;
          showSidePanel.value = true;
          void panelRoute.open(
            params.data.name || params.data.label || params.data.id,
            params.data.where_key || "",
            "operations",
            params.data.service_type || "",
          );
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
            if (panelRoute.state.value.open) void panelRoute.close();
            showSidePanel.value = false;
            selectedNode.value = null;
          } else {
            selectedNode.value = nodeData;
            showSidePanel.value = true;
            void panelRoute.open(
              nodeData.name || nodeData.label || nodeData.id,
              nodeData.where_key || "",
              "operations",
              nodeData.service_type || "",
            );
          }
        } else {
          console.warn("[ServiceGraph] Could not find node data for:", params.data.name);
        }
      }
    };

    const handleCloseSidePanel = () => {
      if (panelRoute.state.value.open) void panelRoute.close();
      showSidePanel.value = false;
      // Don't clear selectedNode immediately to allow smooth close animation
      const closedId = selectedNode.value?.id;
      setTimeout(() => {
        // An incident view's focus can open another node during the delay, so that panel stays.
        if (props.incidents && (showSidePanel.value || selectedNode.value?.id !== closedId)) return;
        selectedNode.value = null;
      }, 300);
    };

    onMounted(async () => {
      // An incident view hides the stream picker, so its list would only delay the first load.
      if (!props.incidents) await loadTraceStreams();
      loadServiceGraph();
    });

    // Public API for parent pages (e.g. Agent Graph page's header refresh, and
    // the standalone Service Graph page, whose subnav-row stream picker calls
    // `onStreamFilterChange` — it owns its own stream list because `expose()`
    // unwraps refs, which would hand the parent a non-reactive snapshot).
    expose({
      refresh: loadServiceGraph,
      cancel,
      loading,
      lastRunAt,
      onStreamFilterChange,
      setSearchFilter: (v: string) => {
        searchFilter.value = v;
        applyFilters();
      },
    });

    return {
      raw,
      t,
      loading,
      lastRunAt,
      error,
      graphData,
      callGraphData,
      filteredGraphData,
      kindCounts,
      entityCountLabel,
      kindRows,
      activeFilterCount,
      clearFilters,
      healthStats,
      healthFilters,
      healthRanges,
      onHealthFiltersUpdate,
      stats,
      showSettings,
      lastUpdated,
      searchFilter,
      selectedStreamFilter,
      availableStreams,
      chartData,
      chartKey,
      chartRendererRef,
      graphContainerRef,
      searchObj,
      resolvedVizType,
      loadServiceGraph,
      incidentOverlay,
      sidePanelWidth,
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

<!-- Flowing edge animation — non-scoped so it reaches inside ECharts SVG output -->
<style scoped>
/* keep(lib-override:echarts): dashed edge paths are rendered inside ECharts'
   SVG DOM (no scope id, reached via :deep), animated by a keyframe that must
   travel with the rule. ECharts may expose stroke-dasharray as an attribute or
   an inline style depending on version — both are covered. */
@keyframes sg-edge-flow {
  from {
    stroke-dashoffset: 14;
  }
  to {
    stroke-dashoffset: 0;
  }
}

/* Incident links carry no flow, so they stay still. They are marked by their round cap:
   zrender rescales a dash with the view, so its value cannot identify them. */
.graph-container :deep(svg path[stroke-dasharray]:not([stroke-linecap="round"])),
.graph-container :deep(svg path[style*="stroke-dasharray"]:not([stroke-linecap="round"])) {
  animation: sg-edge-flow 0.5s linear infinite;
  animation-fill-mode: both;
}
</style>
