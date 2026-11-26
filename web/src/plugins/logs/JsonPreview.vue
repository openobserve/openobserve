<template>
  <div>
    <div class="copy-log-btn flex justify-start px-3 pb-1">
      <AppTabs
        v-if="filteredTabs.length"
        class="border-card-glass-border rounded-default me-2 mb-1.5 h-fit overflow-hidden border-s border-e border-t border-solid"
        data-test="logs-json-preview-tabs"
        :tabs="filteredTabs"
        v-model:active-tab="activeTab"
        @update:active-tab="handleTabChange"
      />

      <OButton
        size="xs"
        variant="outline"
        class="me-2 mb-1.5"
        data-test="logs-json-preview-copy-btn"
        @click="copyLogToClipboard"
        ><OIcon name="content-copy" size="xs" class="me-1" />{{
          t("common.copyToClipboard")
        }}</OButton
      >
      <OTooltip
        v-if="showViewRelatedBtn && correlationAccess.allowed && correlationLicense.locked.value"
        :content="correlationLicense.lockedReason.value"
      >
        <span class="inline-flex">
          <OButton
            size="xs"
            variant="outline"
            class="me-2 mb-1.5"
            disabled
            data-test="log-correlation-btn"
          >
            <template #icon-left>
              <OIcon name="lock" class="lock-chip" size="sm" data-test="log-correlation-btn-lock" />
            </template>
            {{ t("search.viewRelated") }}
          </OButton>
        </span>
      </OTooltip>
      <OButton
        v-else-if="showViewRelatedBtn"
        size="xs"
        variant="outline"
        class="me-2 mb-1.5"
        @click="openCorrelation"
        data-test="log-correlation-btn"
      >
        <OIcon name="link" size="xs" class="me-1" />{{ t("search.viewRelated") }}
        <OIcon v-if="!correlationAccess.allowed" name="lock" size="xs" class="lock-chip ms-1" />
        <OTooltip v-if="correlationAccess.allowed" :content="t('search.viewRelatedTooltip')" />
      </OButton>
      <!-- Stream picker and its action read as one control, sized to sit level
           with the toolbar buttons above rather than towering over them. -->
      <div
        v-if="
          !hideViewTrace &&
          showViewTraceBtn &&
          (tracesLocked || tracesStreams.length || isTracesStreamsLoading)
        "
        class="mb-1.5 flex items-center gap-2"
      >
        <OTooltip v-if="tracesLocked" :content="tracesLockedReason">
          <span class="inline-flex">
            <OButton
              data-test="trace-view-logs-btn"
              size="xs"
              variant="outline"
              icon-left="lock"
              disabled
              >{{ t("search.viewTrace") }}</OButton
            >
          </span>
        </OTooltip>
        <template v-else>
          <OSelect
            :aria-label="t('search.selectStream')"
            data-test="log-search-index-list-select-stream"
            v-model="searchObj.meta.selectedTraceStream"
            :options="tracesStreams"
            class="w-auto shrink-0"
            :loading="isTracesStreamsLoading"
            :disabled="isTracesStreamsLoading"
            size="sm"
          />
          <OButton
            data-test="trace-view-logs-btn"
            size="xs"
            variant="outline"
            icon-left="account-tree"
            @click="redirectToTraces"
            >{{ t("search.viewTrace") }}</OButton
          >
        </template>
      </div>
    </div>
    <div v-show="activeTab === 'unflattened'" class="ps-3">
      <OSpinner size="md" />
      <div v-if="!loading">
        <!-- Editor sizing is inlined (not scoped CSS) so it doesn't leak onto
             every .monaco-editor app-wide. The focus-border is left off so this
             editor stays borderless like the others. -->
        <!-- eslint-disable local/no-hardcoded-px -- mixed with vh/vw — vh tracks the window while rem tracks font-size; keep the expression unit-consistent -->
        <CodeQueryEditor
          v-model:query="unflattendData"
          ref="queryEditorRef"
          :editor-id="`logs-json-preview-unflattened-json-editor-${previewId}`"
          class="w-[calc(100%-1rem)]!"
          :class="[mode, mode === 'expanded' ? 'h-75! max-w-256!' : 'h-[calc(100vh-250px)]!']"
          language="json"
        />
        <!-- eslint-enable local/no-hardcoded-px -->
      </div>
    </div>
    <div v-show="activeTab !== 'unflattened'" class="ps-3">
      {
      <div
        class="log_json_content group/jrow hover:bg-surface-subtle-hover rounded-default flex font-mono text-xs whitespace-pre-wrap hover:transition-colors hover:duration-(--duration-control) hover:ease-(--ease-control) motion-reduce:transition-none"
        v-for="(key, index) in Object.keys(value)"
        :key="key"
        :data-test="`log-detail-row-${key}`"
      >
        <ODropdown
          v-if="!hideFieldOptions"
          v-model:open="dropdownOpenMap[key]"
          side="bottom"
          align="start"
        >
          <template #trigger>
            <OButton
              data-test="log-details-include-exclude-field-btn"
              size="xs"
              variant="ghost"
              class="ms-2 h-5! min-h-5! w-5! min-w-5! p-0! align-middle"
              :class="
                dropdownOpenMap[key]
                  ? 'opacity-100'
                  : 'opacity-0 group-hover/jrow:opacity-100 focus-visible:opacity-100'
              "
              :aria-label="t('logs.jsonPreview.addIcon')"
              :icon-left="dropdownOpenMap[key] ? 'arrow-drop-up' : 'arrow-drop-down'"
            >
              <OTooltip :content="t('logs.jsonPreview.addIcon')" />
            </OButton>
          </template>
          <ODropdownItem
            v-if="!hideSearchTermActions && canFilterOnField(key)"
            data-test="log-details-include-field-btn"
            @select.stop="addSearchTerm(key, value[key], 'include')"
          >
            <template #icon-left><EqualIcon class="size-2.5" /></template>
            {{ t("common.include") }}
          </ODropdownItem>
          <ODropdownItem
            v-if="!hideSearchTermActions && canFilterOnField(key)"
            data-test="log-details-exclude-field-btn"
            @select.stop="addSearchTerm(key, value[key], 'exclude')"
          >
            <template #icon-left><NotEqualIcon class="size-2.5" /></template>
            {{ t("common.exclude") }}
          </ODropdownItem>
          <ODropdownItem
            v-if="key !== store.state.zoConfig.timestamp_column && !hideAddFieldToTable"
            data-test="log-details-add-field-btn"
            @select.stop="addFieldToTable(key)"
            icon-left="visibility"
          >
            {{ addOrRemoveLabel(key) }}
          </ODropdownItem>
          <!-- Cross-link options -->
          <template v-if="getCrossLinksForField(key).length > 0">
            <ODropdownSeparator />
            <ODropdownItem
              v-for="crossLink in getCrossLinksForField(key)"
              :key="crossLink.name"
              :data-test="`log-details-cross-link-${crossLink.name}`"
              @select.stop="openCrossLink(crossLink.resolvedUrl)"
              icon-left="open-in-new"
            >
              {{ crossLink.name }}
            </ODropdownItem>
          </template>
          <AiEntryButton
            v-bind="fieldDoor(String(key), value[key])"
            appearance="menu-item"
            @opened="closeOnAdd"
          />
          <AiEntryButton
            v-if="regexDoorShown"
            v-bind="regexDoor(String(key), value[key])"
            appearance="menu-item"
          />
          <!-- Without the assistant the field still opens the regex editor with its value to test. -->
          <ODropdownItem
            v-else
            data-test="redirect-to-regex-pattern-btn"
            @select.stop="regexHandoff(String(key), value[key])"
          >
            <template #icon-left>
              <img :src="regexIconForContextMenu" width="14" height="14" alt="" />
            </template>
            {{ t("regex_patterns.create_regex_pattern_field") }}
            <template v-if="!regexPatternsAccess.allowed" #icon-right>
              <OIcon name="lock" size="xs" class="lock-chip shrink-0" />
            </template>
          </ODropdownItem>
        </ODropdown>

        <span class="min-w-0 ps-1" :data-test="`log-expand-detail-key-${key}`">
          <span class="log-key">{{ key }}</span
          ><span class="log-separator">: </span
          ><span
            ><span v-if="value[key] === null" class="log-null">{{ raw("null") }}</span
            ><ChunkedContent
              v-else-if="getContentSize(value[key]) > 50000"
              :data="value[key]"
              :field-key="`json_preview_${key}`"
              :query-string="scopeHighlightQuery(highlightQuery, String(key))"
              :simple-mode="false" /><LogsHighLighting
              v-else
              :data="getDisplayValue(key, value[key])"
              :show-braces="false"
              :show-quotes="typeof value[key] === 'string'"
              :query-string="scopeHighlightQuery(highlightQuery, String(key))" /></span
          ><span v-if="index < Object.keys(value).length - 1">,</span>
        </span>
      </div>
      }
      <div
        v-if="showMenu"
        class="context-menu rounded-default [font-size: var(--text-compact)] bg-surface-overlay border-border-default text-text-body min-w-50 border py-1 shadow-lg"
        :style="{
          position: 'fixed',
          top: `${menuY}px`,
          left: `${menuX}px`,
          zIndex: 9999,
        }"
      >
        <div
          class="hover:bg-dropdown-item-hover-bg flex cursor-pointer items-center px-3 py-1.5 [transition:background-color_0.2s]"
          data-test="logs-json-preview-copy-selection-btn"
          @click="copySelectedText"
        >
          <OIcon name="content-copy" size="sm" class="me-2" />
          {{ t("logs.jsonPreview.copy") }}
        </div>
        <div
          class="hover:bg-dropdown-item-hover-bg flex cursor-pointer items-center px-3 py-1.5 [transition:background-color_0.2s]"
          data-test="ai-entry-regex-field-ask-menu"
          @click="handoffSelection()"
        >
          <img
            :src="regexIconForContextMenu"
            class="me-2"
            style="width: 0.875rem; height: 0.875rem"
            alt=""
          />
          {{ t("logs.jsonPreview.createRegexPattern") }}
        </div>
      </div>
    </div>
  </div>
</template>

<script lang="ts">
import {
  ref,
  reactive,
  onBeforeMount,
  computed,
  nextTick,
  onMounted,
  watch,
  onUnmounted,
} from "vue";
import { getImageURL, getUUID } from "@/utils/zincutils";
import { useStore } from "vuex";
import { scopeHighlightQuery } from "@/composables/useTextHighlighter";
import { useTheme } from "@/composables/useTheme";
import EqualIcon from "@/components/icons/EqualIcon.vue";
import NotEqualIcon from "@/components/icons/NotEqualIcon.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import { useRouter } from "vue-router";
import AppTabs from "@/components/common/AppTabs.vue";
import searchService from "@/services/search";
import { generateTraceContext } from "@/utils/zincutils";
import { defineAsyncComponent, type PropType } from "vue";
import { useAssistantGate } from "@/composables/assistant/pure";
import { useLoadedOrg } from "@/utils/assistant/doorBinding";
import {
  logFieldBuild,
  logsDoorBase,
  regexFieldHandoff,
  regexPatternsOpener,
  rowKeyOf,
  type LogsDoorBase,
} from "@/plugins/logs/logsDoors";
import config from "@/aws-exports";
import { useEnterpriseUpgradeDialog } from "@/composables/useEnterpriseUpgradeDialog";
import { useLicenseLock } from "@/composables/useFeatureLock";
import { checkFeatureAccess, buildFeatureGateContext } from "@/utils/enterpriseFeatures";
import LogsHighLighting from "@/components/logs/LogsHighLighting.vue";
import ChunkedContent from "@/components/logs/ChunkedContent.vue";
import { searchState } from "@/composables/useLogs/searchState";
import { crossLinkQueryText } from "@/composables/useLogs/freeTextSearch";
import useViewTraceAction from "@/composables/useLogs/useViewTraceAction";
import { useServiceCorrelation } from "@/composables/useServiceCorrelation";
import OButton from "@/lib/core/Button/OButton.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import ODropdownSeparator from "@/lib/overlay/Dropdown/ODropdownSeparator.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import { copyToClipboard } from "@/utils/clipboard";
import { COPY_CONFIRM_MS } from "@/lib/feedback/Toast/copyConfirm";
import { timestampToTimezoneDate } from "@/utils/timezone";
import { toast } from "@/lib/feedback/Toast/useToast";
import { isSafeNavigableUrl } from "@/utils/safeUrl";
import { isFilterableLogField, STREAM_NAME_FIELD } from "@/utils/logs/streamNameColumn";

export default {
  name: "JsonPreview",
  props: {
    /** The org the host loaded this row under; its doors carry it so a stale row is refused. */
    boundOrg: {
      type: String,
      default: undefined,
    },
    value: {
      type: Object,
      required: true,
      default: () => ({}),
    },
    showCopyButton: {
      type: Boolean,
      default: true,
    },
    /** Copy here and confirm on the clicked control instead of emitting `copy` to the parent. */
    copyInPlace: {
      type: Boolean,
      default: false,
    },
    mode: {
      type: String,
      default: "sidebar",
    },
    streamName: {
      type: String,
      default: "",
      required: false,
    },
    highlightQuery: {
      type: String,
      default: "",
      required: false,
    },
    hideViewRelated: {
      type: Boolean,
      default: false,
    },
    // Set by DetailTable's drawer, which renders the View Trace action in its
    // own header row instead so it stays reachable from every tab.
    hideViewTrace: {
      type: Boolean,
      default: false,
    },
    hideSearchTermActions: {
      type: Boolean,
      default: false,
    },
    hideFieldOptions: {
      type: Boolean,
      default: false,
    },
    // Hide only the "Add field to the table" action (not the whole field menu) —
    // used where there is no logs results table to add columns to.
    hideAddFieldToTable: {
      type: Boolean,
      default: false,
    },
    /** The page a field door describes; defaults to the Logs search and this row. */
    doorContext: {
      type: Function as PropType<() => LogsDoorBase>,
      default: undefined,
    },
  },
  components: {
    AiEntryButton: defineAsyncComponent(
      () => import("@/components/ai-assistant/entry/AiEntryButton.vue"),
    ),
    NotEqualIcon,
    EqualIcon,
    AppTabs,
    LogsHighLighting,
    ChunkedContent,
    OButton,
    OIcon,
    ODropdown,
    ODropdownItem,
    ODropdownSeparator,
    CodeQueryEditor: defineAsyncComponent(() => import("@/components/CodeQueryEditor.vue")),
    OSpinner,
    OTooltip,
    OSelect,
  },
  emits: [
    "copy",
    "addSearchTerm",
    "addFieldToTable",
    "view-trace",
    "closeTable",
    "show-correlation",
  ],
  setup(props: any, { emit }: any) {
    const { t } = useI18nTyped();
    const store = useStore();
    const { isDark } = useTheme();
    const activeTab = ref("flattened");

    const streamSearchValue = ref<string>("");

    const router = useRouter();

    const queryEditorRef = ref<any>();

    const previewId = ref("");
    const schemaToBeSearch = ref({});
    const dropdownOpenMap = reactive<Record<string, boolean>>({});

    const unflattendData: any = ref("");
    const loading = ref(false);

    const showMenu = ref(false);
    const menuX = ref(0);
    const menuY = ref(0);
    const selectedText = ref("");

    const tabs = [
      {
        value: "flattened",
        label: t("search.flattened"),
        icon: "align-left",
      },
      {
        value: "unflattened",
        label: t("search.original"),
        icon: "description",
      },
    ];

    const copyLogToClipboard = () => {
      const log =
        activeTab.value === "unflattened" ? JSON.parse(unflattendData.value) : props.value;
      if (props.copyInPlace) {
        copyToClipboard(JSON.stringify(log), t);
        return;
      }
      emit("copy", log);
    };
    const addSearchTerm = (
      field: string,
      field_value: string | number | boolean,
      action: string,
    ) => {
      emit("addSearchTerm", field, field_value, action);
    };
    const addFieldToTable = (value: string) => {
      emit("addFieldToTable", value);
    };
    const { searchObj, searchAggData } = searchState();

    // Shared with DetailTable's drawer header so both renderings of the
    // View Trace action apply the same rules. See useViewTraceAction.
    const {
      tracesStreams,
      filteredTracesStreamOptions,
      isTracesStreamsLoading,
      showViewTraceBtn,
      tracesLocked,
      tracesLockedReason,
      getTracesStreams,
      setViewTraceBtn: setViewTraceBtnFor,
      filterStreamFn,
    } = useViewTraceAction(t, searchObj);

    const setViewTraceBtn = () => setViewTraceBtnFor(props.value);

    // Cross-linking: get all matching cross-links for a field using result_schema data
    const getCrossLinksForField = (
      fieldName: string,
    ): Array<{ name: string; resolvedUrl: string }> => {
      if (!store.state.zoConfig?.enable_cross_linking) return [];

      const crossLinks = searchObj.data.crossLinks;
      if (!crossLinks) return [];

      const { stream_links = [], org_links = [] } = crossLinks;

      // Build alias→original map
      const aliasToOriginal: Record<string, string> = {};
      for (const link of [...stream_links, ...org_links]) {
        for (const f of link.fields || []) {
          if (f.alias) aliasToOriginal[f.alias] = f.name;
        }
      }

      const originalFieldName = aliasToOriginal[fieldName] || fieldName;
      const fieldValue = props.value?.[fieldName];

      const streamCoveredFields = new Set<string>();
      for (const link of stream_links) {
        for (const f of link.fields || []) {
          if (f.alias) streamCoveredFields.add(f.name);
        }
      }

      const results: Array<{ name: string; resolvedUrl: string }> = [];

      for (const link of stream_links) {
        if (link.fields?.some((f: any) => f.name === originalFieldName && f.alias)) {
          const resolved = resolveCrossLinkUrl(link.url, originalFieldName, fieldValue);
          results.push({ name: link.name, resolvedUrl: resolved });
        }
      }

      if (!streamCoveredFields.has(originalFieldName)) {
        for (const link of org_links) {
          if (link.fields?.some((f: any) => f.name === originalFieldName && f.alias)) {
            const resolved = resolveCrossLinkUrl(link.url, originalFieldName, fieldValue);
            results.push({ name: link.name, resolvedUrl: resolved });
          }
        }
      }

      return results;
    };

    const resolveCrossLinkUrl = (
      urlTemplate: string,
      fieldName: string,
      fieldValue: any,
    ): string => {
      const startTime = searchObj.data.datetime?.startTime || 0;
      const endTime = searchObj.data.datetime?.endTime || 0;
      const query = crossLinkQueryText(searchObj, store.state.zoConfig);

      return urlTemplate
        .replace(/\$\{field\.__name\}/g, encodeURIComponent(String(fieldName)))
        .replace(/\$\{field\.__value\}/g, encodeURIComponent(String(fieldValue ?? "")))
        .replace(/\$\{start_time\}/g, String(startTime))
        .replace(/\$\{end_time\}/g, String(endTime))
        .replace(/\$\{query\}/g, encodeURIComponent(query))
        .replace(/\$\{query_encoded\}/g, btoa(query));
    };

    // Dropdown state for multi-link fields
    const crossLinkDropdownVisible = ref(false);

    const openCrossLink = (url: string) => {
      // Guard the RESOLVED url, not just the saved template: links stored
      // before save-time validation existed are still in the DB, and a field
      // VALUE substituted into the template can carry a hostile scheme too.
      if (!isSafeNavigableUrl(url)) {
        crossLinkDropdownVisible.value = false;
        return;
      }
      window.open(url, "_blank", "noopener,noreferrer");
      crossLinkDropdownVisible.value = false;
    };
    let multiStreamFields: any = ref([]);

    const showViewRelatedBtn = ref(false);
    // Shown locked (not hidden) in builds that don't unlock it — clicking
    // opens the enterprise upgrade dialog instead of the real action.
    const correlationAccess = computed(() =>
      checkFeatureAccess("correlation", buildFeatureGateContext(store.state.zoConfig)),
    );
    // Same locked-visible treatment for the per-field "Send to AI Chat" and
    // "Create regex pattern" menu items below — `ai_enabled` is a separate
    // runtime toggle layered on top (hide, not lock) for the AI item only.
    const aiAssistantAccess = computed(() =>
      checkFeatureAccess("aiAssistant", buildFeatureGateContext(store.state.zoConfig)),
    );
    const regexPatternsAccess = computed(() =>
      checkFeatureAccess("regexPatterns", buildFeatureGateContext(store.state.zoConfig)),
    );
    const { open: openUpgradeDialog } = useEnterpriseUpgradeDialog();
    const correlationLicense = useLicenseLock("correlation");

    // Initialize service correlation composable
    const { isCorrelationAvailable } = useServiceCorrelation();

    // Simple check: just verify correlation feature is available
    // The actual metric availability check happens when the button is clicked (in SearchResult.vue)
    onMounted(async () => {
      try {
        // Show button if we're in detail view (sidebar or expanded) AND
        // service_streams is enabled in config AND hideViewRelated prop is
        // not set (used by DetailTable drawer to hide the button).
        // Mode can be 'sidebar' (when opened from sidebar) or 'expanded' (when log row is expanded in table)
        const isDetailView = props.mode === "sidebar" || props.mode === "expanded";
        const serviceStreamsEnabled = store.state.zoConfig.service_streams_enabled !== false; // Default to true if not set
        const wantsButton = isDetailView && serviceStreamsEnabled && !props.hideViewRelated;

        if (!wantsButton) {
          showViewRelatedBtn.value = false;
          return;
        }

        if (!correlationAccess.value.allowed || correlationLicense.locked.value) {
          // Locked — show it locked, but skip the correlation-availability
          // probe entirely: that call hits a backend route an OSS build 403s
          // on, so there's nothing useful to check before unlocking.
          showViewRelatedBtn.value = true;
          return;
        }

        const available = await isCorrelationAvailable();
        showViewRelatedBtn.value = available;
      } catch (err) {
        console.error("[JsonPreview] Error checking correlation availability:", err);
        showViewRelatedBtn.value = false;
      }
    });

    // `value` can arrive after this component mounts: DetailTable fills its
    // `rowData` in an async created() hook, so the row-detail drawer's preview
    // mounts with `{}`. The onBeforeMount check below then ran against an empty
    // record, left `showViewTraceBtn` false and never fetched the traces
    // streams, so the drawer's View Trace button stayed hidden for good.
    // Re-evaluate whenever the previewed record changes.
    watch(
      () => props.value,
      () => {
        setViewTraceBtn();
      },
    );

    onBeforeMount(() => {
      setViewTraceBtn();
      updateMultiStreamFields();
      previewId.value = getUUID();
    });

    onMounted(() => {
      // Handler for closing menu on outside click
      //because when user clicks on the log content with right click, the context menu is shown and when user clicks outside the log content, the context menu is closed
      const handleOutsideClick = (e: MouseEvent) => {
        // Guard on the menu itself: its items close it via their own handlers.
        if (!(e.target as HTMLElement).closest(".context-menu")) {
          showMenu.value = false;
        }
      };
      //this is used to show the context menu when user right clicks on the log content
      // Handler for context menu using event delegation
      const handleContextMenu = (e: MouseEvent) => {
        // Only handle right clicks on the log content area
        const target = e.target as HTMLElement;
        if (target.closest(".log_json_content")) {
          e.preventDefault();
          e.stopPropagation();

          const selection = window.getSelection()?.toString().trim() || "";
          selectedText.value = selection;

          // Get window width
          const windowWidth = window.innerWidth;
          // Context menu width (from CSS) plus some padding
          const menuWidth = 220;
          // Calculate if menu would overflow
          const wouldOverflow = e.clientX + menuWidth > windowWidth;

          // Position menu to the left if it would overflow, otherwise to the right
          menuX.value = wouldOverflow ? e.clientX - menuWidth - 5 : e.clientX + 15;
          menuY.value = e.clientY + 15;

          showMenu.value = true;
        }
      };

      // Add event listeners
      if (config.isEnterprise == "true" && store.state.zoConfig.ai_enabled) {
        window.addEventListener("click", handleOutsideClick);
        window.addEventListener("contextmenu", handleContextMenu);
      }

      // Cleanup
      //this is used to remove the event listeners when the component is unmounted
      //it is used to avoid memory leaks
      onUnmounted(() => {
        if (config.isEnterprise == "true" && store.state.zoConfig.ai_enabled) {
          window.removeEventListener("click", handleOutsideClick);
          window.removeEventListener("contextmenu", handleContextMenu);
        }
      });
    });

    const getOriginalData = async () => {
      setViewTraceBtn();

      if (
        !props.value._o2_id ||
        searchAggData.hasAggregation ||
        searchObj.data.stream.selectedStream.length > 1
      ) {
        return;
      }
      // Check if data exists in searchObj cache
      const cacheKey = `${props.value._o2_id}_${props.value._timestamp}`;
      if (searchObj.data.originalDataCache[cacheKey]) {
        unflattendData.value = searchObj.data.originalDataCache[cacheKey];
        return;
      }

      loading.value = true;

      try {
        const { traceparent } = generateTraceContext();

        const res = await searchService.search(
          {
            org_identifier: searchObj.organizationIdentifier,
            query: {
              query: {
                sql: `SELECT _original FROM "${props.streamName ? props.streamName : searchObj.data.stream.selectedStream}" where _o2_id = ${props.value._o2_id} and _timestamp = ${props.value._timestamp}`,
                start_time: props.value._timestamp - 10 * 60 * 1000,
                end_time: props.value._timestamp + 10 * 60 * 1000,
                size: 1,
                from: 0,
                quick_mode: false,
              },
            },
            page_type: searchObj.data.stream.streamType,
            traceparent,
          },
          "ui",
        );
        const formattedData = JSON.stringify(JSON.parse(res.data.hits[0]._original), null, 2);
        unflattendData.value = formattedData;
        //store the data in cache of searchObj
        searchObj.data.originalDataCache[cacheKey] = formattedData;
      } catch (err: any) {
        loading.value = false;
        toast({
          message: err.response?.data?.message || t("logs.jsonPreview.failedToGetOriginalData"),
          variant: "error",
        });
      } finally {
        loading.value = false;
      }
    };

    // `_stream_name` is in no schema; a filter on it is rewritten per stream.
    const canFilterOnField = (key: string) =>
      key === STREAM_NAME_FIELD ||
      (isFilterableLogField(key, searchObj.data.stream.selectedStreamFields) &&
        multiStreamFields.value.includes(key));

    const updateMultiStreamFields = () => {
      searchObj.data.stream.selectedStreamFields.forEach((item: any) => {
        if (item.streams?.length == searchObj.data.stream.selectedStream.length) {
          multiStreamFields.value.push(item.name);
        }
      });
    };

    watch(activeTab, async () => {
      if (activeTab.value === "unflattened") {
        unflattendData.value = "";
        await getOriginalData();
      }
    });

    watch(
      () => searchObj.data.stream.selectedStreamFields,
      () => {
        updateMultiStreamFields();
      },
      {
        deep: true,
      },
    );

    // The previewed log rides along with the event: a listener bound by
    // reference (`@view-trace="handler"`) otherwise receives `undefined` and
    // throws on `log[timestamp_column]` (issue #13708). Same contract as
    // `show-correlation` below.
    const redirectToTraces = () => {
      emit("view-trace", props.value);
    };

    const openCorrelation = () => {
      if (!correlationAccess.value.allowed) {
        openUpgradeDialog();
        return;
      }
      if (correlationLicense.locked.value) return;
      emit("show-correlation", props.value);
    };

    const handleTabChange = async () => {
      if (activeTab.value === "unflattened") {
        await nextTick();
        if (!loading.value) {
          queryEditorRef.value.formatDocument();
        }
      }
    };

    const filteredTabs = computed(() => {
      return tabs.filter(() => {
        if (
          props.value._o2_id == undefined ||
          searchAggData.hasAggregation ||
          searchObj.data.stream.selectedStream.length > 1
        ) {
          return false;
        }
        return true;
      });
    });
    const addOrRemoveLabel = (key: string) => {
      if (searchObj.data.stream.selectedFields.includes(key)) {
        return t("common.removeFieldFromTable");
      }
      return t("common.addFieldToTable");
    };

    const loadedOrg = useLoadedOrg(
      () => props.value,
      () => store.state.selectedOrganization?.identifier ?? "",
    );
    const fieldDoorBase = (): LogsDoorBase => {
      if (props.doorContext) return props.doorContext();
      const base = logsDoorBase(searchObj, store.state, props.value);
      return props.streamName ? { ...base, stream: props.streamName } : base;
    };
    // As on main, Add opens the chat and closes the drawer around this preview.
    const closeOnAdd = (result: { ok: boolean }) => {
      if (result.ok) emit("closeTable");
    };
    const fieldDoor = (key: string, fieldValue: unknown) => ({
      verb: "add_to_chat" as const,
      entryKind: "object_verb" as const,
      boundOrg: props.boundOrg ?? loadedOrg.value,
      objectKind: "log_field" as const,
      label: t("assistant.entry.addField"),
      tooltip: t("assistant.entry.tooltip.add"),
      dataTest: "ai-entry-log-field-add" as const,
      build: logFieldBuild(fieldDoorBase, key, fieldValue, props.value),
      objectKey: `${rowKeyOf(props.value)}:${key}`,
    });

    // The field menu shows the AI regex door only while the assistant can take it.
    const gate = useAssistantGate();
    const regexDoorShown = computed(() => ["available", "unhealthy"].includes(gate.value));
    // The regex drawer receives the prompt in its own dock; the sidebar never also gets it.
    const openRegexPatterns = regexPatternsOpener(store, router, () => emit("closeTable"));
    const regexHandoff = (field: string, sample: unknown) => {
      if (!regexPatternsAccess.value.allowed) return openUpgradeDialog();
      return regexFieldHandoff(fieldDoorBase(), field, sample, openRegexPatterns);
    };
    const regexDoor = (key: string, fieldValue: unknown) => ({
      verb: "ask" as const,
      entryKind: "object_verb" as const,
      boundOrg: props.boundOrg ?? loadedOrg.value,
      objectKind: "log_field" as const,
      label: t("assistant.entry.createRegex"),
      tooltip: t("assistant.entry.tooltip.createRegex"),
      dataTest: "ai-entry-regex-field-ask" as const,
      build: () => undefined,
      handoff: () => regexHandoff(key, fieldValue),
    });
    const handoffSelection = () => {
      showMenu.value = false;
      const bound = props.boundOrg ?? loadedOrg.value;
      // A row left on screen after an org switch never hands its text to the next org's regex editor.
      if (bound && bound !== store.state.selectedOrganization?.identifier) {
        toast({ variant: "default", message: t("assistant.entry.orgChanged") });
        return;
      }
      void regexHandoff("", selectedText.value);
    };

    const regexIconForContextMenu = computed(() => {
      return getImageURL(
        isDark.value
          ? "images/regex_pattern/regex_icon_dark.svg"
          : "images/regex_pattern/regex_icon_light.svg",
      );
    });

    const copySelectedText = (event?: MouseEvent) => {
      if (selectedText.value && props.copyInPlace) {
        // The menu item is not a button, so it is named as the anchor; the menu stays open briefly so the bubble is seen there.
        copyToClipboard(selectedText.value, t, {
          anchor: event?.currentTarget as HTMLElement | null,
        }).then((success) => {
          if (success) setTimeout(() => (showMenu.value = false), COPY_CONFIRM_MS / 2);
        });
        return;
      }
      if (selectedText.value) {
        copyToClipboard(selectedText.value, t, {
          successMessage: t("logs.jsonPreview.textCopiedToClipboard"),
          errorMessage: t("logs.jsonPreview.failedToCopyText"),
          timeout: 1500,
        }).then((success) => {
          if (success) {
            showMenu.value = false;
          }
        });
      }
    };

    const getContentSize = (data: any): number => {
      if (data === null || data === undefined) return 0;
      if (typeof data === "string") return data.length;
      if (typeof data === "object") {
        try {
          return JSON.stringify(data).length;
        } catch {
          return 0;
        }
      }
      return String(data).length;
    };

    // Display-only: render the timestamp column in a human-readable format in
    // the user-selected timezone (same representation as the traces detail
    // sidebar). The raw value is kept intact for include/exclude search terms
    // and all other field actions.
    const getDisplayValue = (key: string, val: any): any => {
      if (
        key === store.state.zoConfig.timestamp_column &&
        val !== null &&
        val !== undefined &&
        val !== "" &&
        !isNaN(Number(val))
      ) {
        return timestampToTimezoneDate(
          Number(val) / 1000,
          store.state.timezone,
          "MMM dd, yyyy HH:mm:ss.SSS ZZZ",
        );
      }
      return val;
    };

    return {
      scopeHighlightQuery,
      t,
      raw,
      copyLogToClipboard,
      getImageURL,
      addSearchTerm,
      addFieldToTable,
      dropdownOpenMap,
      store,
      searchObj,
      multiStreamFields,
      canFilterOnField,
      redirectToTraces,
      openCorrelation,
      filteredTracesStreamOptions,
      filterStreamFn,
      streamSearchValue,
      activeTab,
      showViewTraceBtn,
      tracesLocked,
      tracesLockedReason,
      showViewRelatedBtn,
      correlationLicense,
      correlationAccess,
      aiAssistantAccess,
      regexPatternsAccess,
      queryEditorRef,
      previewId,
      loading,
      unflattendData,
      schemaToBeSearch,
      filteredTabs,
      handleTabChange,
      isTracesStreamsLoading,
      tracesStreams,
      setViewTraceBtn,
      getOriginalData,
      getTracesStreams,
      addOrRemoveLabel,
      regexDoor,
      regexDoorShown,
      regexHandoff,
      handoffSelection,
      fieldDoor,
      closeOnAdd,
      config,
      showMenu,
      menuX,
      menuY,
      selectedText,
      copySelectedText,
      regexIconForContextMenu,
      getContentSize,
      getDisplayValue,
      getCrossLinksForField,
      openCrossLink,
    };
  },
};
</script>

<style scoped>
/* keep(complex-state): the highlight spans are rendered by a child, so :deep() carries the roomier 13px JSON size to them. */
.log_json_content,
.log_json_content :deep(.log-highlight) {
  font-size: 0.8125rem;
  line-height: 1.5;
}
/* keep(complex-state): values use the heading tone so they read brighter than the keys, also in dark. */
.log_json_content {
  --log-syntax-value: var(--color-text-heading);
}
/* keep(complex-state): keys take the same accent as keys in the results table, so a field reads the same in both places. */
.log_json_content :deep(.log-key) {
  color: var(--color-log-key);
}
</style>
