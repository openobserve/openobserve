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
  <div ref="treeRef" v-bind="$attrs" :style="isSidebarOpen && { width: leftWidth + 'px' }">
    <!-- Virtualizer outer: sets the full scrollable height -->
    <div :style="{ position: 'relative', height: totalSize + 'px', width: '100%' }">
      <div
        v-for="virtualRow in virtualRows"
        :key="getVirtualRowKey(virtualRow)"
        :style="{
          position: 'absolute',
          top: 0,
          left: 0,
          width: '100%',
          transform: `translateY(${virtualRow.start}px)`,
          height: (spanDimensions?.height ?? 30) + 'px',
        }"
      >
        <!-- CSS tree connector lines (no DOM queries needed — derived from span.depth) -->
        <template v-if="(spans as any[])[virtualRow.index]?.depth > 0">
          <!-- Vertical segment at the parent badge column -->
          <template
            v-for="depth in (spans as any[])[virtualRow.index]?.depth"
            :key="virtualRow.key + depth"
          >
            <div
              v-if="
                depth === 1 ||
                ancestorSiblingMap.get(
                  `${virtualRow.index}-${(spans as any[])[virtualRow.index]?.depth - depth + 1}`,
                )
              "
              data-test="vertical-segment"
              :data-left="parseInt((spans as any[])[virtualRow.index].style.left)"
              :data-depth="depth"
              class="border-card-glass-border pointer-events-none absolute top-0 z-1 border-s"
              :style="{
                left:
                  parseInt((spans as any[])[virtualRow.index].style.left) -
                  (spanDimensions?.gap ?? 15) * (depth - 1) +
                  'px',
                height: nextSiblingMap[virtualRow.index as number]
                  ? spanDimensions.height + 'px'
                  : depth === 1
                    ? spanDimensions.height / 2 + 'px'
                    : spanDimensions.height + 'px',
              }"
            />
          </template>
          <!-- Horizontal stub from parent column to this badge -->
          <div
            data-test="horizontal-segment"
            class="border-card-glass-border pointer-events-none absolute top-1/2 z-1 border-t"
            :style="{
              left: parseInt((spans as any[])[virtualRow.index].style.left) + 'px',
              width: (spans as any[])[virtualRow.index].hasChildSpans
                ? (spanDimensions?.gap ?? 15) / 2 + 'px'
                : (spanDimensions?.gap ?? 15) + 5 + 'px',
            }"
          />
        </template>

        <!-- Span row -->
        <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions, vuejs-accessibility/mouse-events-have-key-events -- hover highlight only; keyboard selection highlights the row through the select button -->
        <div
          :style="{
            position: 'relative',
            width: '100%',
            flexWrap: 'nowrap',
            height: '100%',
          }"
          class="span-row relative flex min-h-7.5"
          :class="{
            'span-row-selected': (spans as any[])[virtualRow.index].spanId === highlightedSpanId,
          }"
          @mouseleave="onUnhoverSpan"
          :data-test="`trace-tree-span-container-${(spans as any[])[virtualRow.index].spanId}`"
          :aria-current="
            (spans as any[])[virtualRow.index].spanId === selectedSpanId ? 'true' : undefined
          "
        >
          <div :style="{ width: leftWidth + 'px' }" class="@container/name ps-1.5">
            <div
              :style="{
                height: '100%',
                margin: `0 0 0 ${
                  (spans as any[])[virtualRow.index].hasChildSpans
                    ? (spans as any[])[virtualRow.index].style.left
                    : parseInt((spans as any[])[virtualRow.index].style.left) +
                      spanDimensions.collapseWidth +
                      'px'
                }`,
              }"
              class="flex flex-col items-start justify-start truncate"
            >
              <!-- eslint-disable-next-line vuejs-accessibility/no-static-element-interactions, vuejs-accessibility/click-events-have-key-events, vuejs-accessibility/mouse-events-have-key-events -- mouse shortcut for the stretched select button inside, which is a Tab stop -->
              <div
                class="operation-name-container bg-surface-base relative flex h-7.5 w-full cursor-pointer flex-nowrap items-center overflow-visible"
                :data-test="`trace-tree-span-operation-name-container-${(spans as any[])[virtualRow.index].spanId}`"
                @click="selectSpan((spans as any[])[virtualRow.index].spanId)"
                @mouseenter="onHoverSpan((spans as any[])[virtualRow.index].spanId)"
              >
                <!-- Stretched over the row for the keyboard only; its click bubbles to the row's own handler. -->
                <button
                  type="button"
                  class="rounded-default focus-visible:ring-accent pointer-events-none absolute inset-0 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
                  :aria-label="spanRowLabel((spans as any[])[virtualRow.index])"
                  :aria-pressed="(spans as any[])[virtualRow.index].spanId === selectedSpanId"
                  :data-select-span="(spans as any[])[virtualRow.index].spanId"
                  :data-test="`trace-tree-span-select-key-${(spans as any[])[virtualRow.index].spanId}`"
                />
                <div
                  v-if="(spans as any[])[virtualRow.index].hasChildSpans"
                  role="button"
                  tabindex="0"
                  :aria-expanded="!!collapseMapping[(spans as any[])[virtualRow.index].spanId]"
                  :aria-label="collapseLabel((spans as any[])[virtualRow.index])"
                  class="span-count-box focus-visible:ring-accent text-2xs border-card-glass-border! hover:bg-interactive-hover-bg relative me-1 flex h-5 min-w-5 shrink-0 cursor-pointer items-center justify-center rounded-full border px-1 py-0 font-semibold transition-colors duration-200 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
                  :style="{
                    color: (spans as any[])[virtualRow.index].style.color,
                  }"
                  @click.stop="toggleSpanCollapse((spans as any[])[virtualRow.index].spanId)"
                  @keydown.enter.self.prevent="
                    toggleSpanCollapse((spans as any[])[virtualRow.index].spanId)
                  "
                  @keydown.space.self.prevent="
                    toggleSpanCollapse((spans as any[])[virtualRow.index].spanId)
                  "
                  :data-test="`trace-tree-span-badge-collapse-btn-${(spans as any[])[virtualRow.index].spanId}`"
                >
                  <OTooltip
                    :content="
                      collapseMapping[(spans as any[])[virtualRow.index].spanId]
                        ? t('traces.traceTree.clickToCollapse')
                        : t('traces.traceTree.clickToExpand')
                    "
                  />
                  {{ getChildCount((spans as any[])[virtualRow.index]) }}
                  <div
                    v-if="collapseMapping[(spans as any[])[virtualRow.index].spanId]"
                    data-test="vertical-segment"
                    class="border-card-glass-border pointer-events-none absolute -bottom-1.5 left-2 z-1 h-1.25 border-s"
                  />
                </div>

                <div
                  v-else
                  class="me-1 h-1.5 w-1.5 shrink-0 self-center rounded-full"
                  :style="{
                    backgroundColor: (spans as any[])[virtualRow.index].style.color,
                  }"
                ></div>

                <div class="flex min-w-0 flex-1 justify-between">
                  <div
                    class="flex min-w-0 flex-1 cursor-pointer items-center truncate ps-1"
                    :data-test="`trace-tree-span-select-btn-${(spans as any[])[virtualRow.index].spanId}`"
                  >
                    <!-- flex-1: content-sized, this box shrinks with its own text, so the service name's cap would resolve against the text it is meant to bound. -->
                    <div
                      class="span-name-section-content flex min-w-0 flex-1 items-center truncate"
                    >
                      <OIcon
                        v-if="(spans as any[])[virtualRow.index].spanStatus === 'ERROR'"
                        name="error"
                        size="sm"
                        class="text-status-error-text! me-1"
                        :data-test="`trace-tree-span-error-icon-${(spans as any[])[virtualRow.index].spanId}`"
                      >
                        <OTooltip :content="t('traces.traceTree.errorSpan')" />
                      </OIcon>
                      <!-- The chip on a rule issue's last evidence span. -->
                      <OIcon
                        v-if="issueSpans[(spans as any[])[virtualRow.index].spanId]"
                        name="report-problem"
                        size="sm"
                        class="text-status-warning-text! me-1 cursor-pointer"
                        :data-test="`trace-tree-span-issue-chip-${(spans as any[])[virtualRow.index].spanId}`"
                        @click.stop="$emit('open-issue', (spans as any[])[virtualRow.index].spanId)"
                      >
                        <OTooltip
                          :content="issueSpans[(spans as any[])[virtualRow.index].spanId]"
                        />
                      </OIcon>
                      <!-- shrink-0 + a cap, not plain shrink: flex shrinks in proportion to width, so a long operation name would eat a short service name first. -->
                      <OTruncatedText
                        class="me-2 max-w-[50%] shrink-0 text-sm font-bold font-medium"
                        :class="{
                          'bg-table-highlight-bg text-table-highlight-text font-bold':
                            isHighlighted((spans as any[])[virtualRow.index].spanId),
                          'bg-table-highlight-bg text-status-error-text font-bold':
                            currentSelectedValue === (spans as any[])[virtualRow.index].spanId,
                        }"
                        :data-test="`trace-tree-span-service-name-${(spans as any[])[virtualRow.index].spanId}`"
                      >
                        {{ (spans as any[])[virtualRow.index].resolvedIdentity }}
                      </OTruncatedText>
                      <SpanKindBadge
                        v-if="(spans as any[])[virtualRow.index]?.spanKind"
                        :kind="(spans as any[])[virtualRow.index]?.spanKind"
                        class="me-1"
                      />

                      <OTooltip
                        v-if="getSpanTechIcon((spans as any[])[virtualRow.index])"
                        :content="raw(getSpanTech((spans as any[])[virtualRow.index]))"
                      >
                        <img
                          :src="getSpanTechIcon((spans as any[])[virtualRow.index])"
                          class="me-1 inline-block h-3.5 w-3.5 shrink-0 opacity-60"
                          aria-hidden="true"
                          alt=""
                          :data-test="`trace-tree-span-tech-icon-${(spans as any[])[virtualRow.index].spanId}`"
                        />
                      </OTooltip>
                      <OTruncatedText
                        class="text-text-secondary text-sm"
                        :data-test="`trace-tree-span-operation-name-${(spans as any[])[virtualRow.index].spanId}`"
                        >{{ (spans as any[])[virtualRow.index].operationName }}</OTruncatedText
                      >
                    </div>
                    <!-- Fixed-width columns keep tokens, cost and cache aligned down the tree on the row's single line. -->
                    <div
                      v-if="isLLMTrace((spans as any[])[virtualRow.index]) && metricColumns >= 1"
                      class="text-2xs text-text-secondary ms-2 flex shrink-0 items-center gap-2 pe-1 tabular-nums"
                    >
                      <span
                        class="flex w-16 items-center justify-end gap-0.5"
                        :data-test="`trace-tree-span-tokens-${rowMetrics(virtualRow.index).spanId}`"
                      >
                        <template v-if="rowMetrics(virtualRow.index).tokens">
                          <span class="inline-flex items-center gap-0.5">
                            <OIcon name="functions" size="xs" />
                            {{ rowMetrics(virtualRow.index).tokens?.text }}
                          </span>
                          <OTooltip :content="rowMetrics(virtualRow.index).tokens?.tip" />
                        </template>
                      </span>
                      <span
                        v-if="metricColumns >= 2"
                        class="flex w-16 items-center justify-end gap-0.5"
                        :data-test="`trace-tree-span-cost-${rowMetrics(virtualRow.index).spanId}`"
                      >
                        <template v-if="rowMetrics(virtualRow.index).cost">
                          <span class="inline-flex items-center gap-0.5">
                            <OIcon name="attach-money" size="xs" />
                            {{ rowMetrics(virtualRow.index).cost?.text }}
                          </span>
                          <OTooltip :content="rowMetrics(virtualRow.index).cost?.tip" />
                        </template>
                      </span>
                      <span
                        v-if="metricColumns >= 3"
                        class="flex w-28 items-center justify-end gap-0.5 whitespace-nowrap"
                        :class="{
                          'text-status-warning-text font-medium': rowMetrics(virtualRow.index).cache
                            ?.miss,
                        }"
                        :data-test="`trace-tree-span-cache-${rowMetrics(virtualRow.index).spanId}`"
                      >
                        <template v-if="rowMetrics(virtualRow.index).cache">
                          <span class="inline-flex items-center gap-0.5">
                            <OIcon
                              :name="
                                rowMetrics(virtualRow.index).cache?.miss
                                  ? 'warning-amber'
                                  : 'cached'
                              "
                              size="xs"
                            />
                            {{ rowMetrics(virtualRow.index).cache?.text }}
                          </span>
                          <OTooltip :content="rowMetrics(virtualRow.index).cache?.tip" />
                        </template>
                      </span>
                    </div>
                  </div>

                  <div class="sticky end-0 flex shrink-0 items-center gap-1">
                    <!-- Hidden at rest, not merely invisible: `invisible` would keep
                         the box in layout and reserve a permanent gutter to the left
                         of the badges, which is the thing this arrangement exists to
                         avoid. `hidden` gives the operation name the full width until
                         the row is hovered, and the button then takes its 1.5rem from
                         the already-truncating name — never from the badges, which
                         stay pinned to the right edge. The cost is that the text's
                         truncation point shifts on hover; the reflow is one row wide.

                         It sits before the status badge because it used to sit *on
                         top of* it: the old `.view-logs-container` was an absolute
                         overlay pinned to `right-0`, so hovering a row covered both
                         the HTTP status and the event count — and the event count is
                         the honest fallback for spans whose markers cannot be drawn,
                         so hover hid the one channel that is always true. -->
                    <div
                      class="view-span-logs hidden"
                      :data-test="`trace-tree-span-view-logs-container-${(spans as any[])[virtualRow.index].spanId}`"
                    >
                      <span v-if="logsLocked" class="inline-flex">
                        <OButton
                          variant="outline"
                          size="icon"
                          disabled
                          :aria-label="t('traces.viewLogs')"
                          :data-test="`trace-tree-span-view-logs-btn-${(spans as any[])[virtualRow.index].spanId}`"
                        >
                          <OIcon name="lock" class="text-icon-locked" size="sm" />
                        </OButton>
                        <OTooltip :content="logsLockedReason" />
                      </span>
                      <OButton
                        v-else
                        variant="outline"
                        size="icon"
                        @click.stop="viewSpanLogs((spans as any[])[virtualRow.index])"
                        :data-test="`trace-tree-span-view-logs-btn-${(spans as any[])[virtualRow.index].spanId}`"
                      >
                        <OTooltip :content="t('traces.viewLogs')" />
                        <OIcon name="search" size="xs" />
                      </OButton>
                    </div>
                    <span
                      v-if="getHttpStatusVars((spans as any[])[virtualRow.index])"
                      class="rounded-default me-1 px-1 py-[0.4rem] text-xs leading-none font-semibold whitespace-nowrap"
                      :style="{
                        backgroundColor: getHttpStatusVars((spans as any[])[virtualRow.index])?.bg,
                        color: getHttpStatusVars((spans as any[])[virtualRow.index])?.text,
                      }"
                      :data-test="`trace-tree-span-http-status-${(spans as any[])[virtualRow.index].spanId}`"
                    >
                      <OTooltip
                        :content="
                          t('traces.traceTree.httpStatus', {
                            status: getHttpStatus((spans as any[])[virtualRow.index]),
                          })
                        "
                      />
                      {{ getHttpStatus((spans as any[])[virtualRow.index]) }}
                    </span>
                    <!-- Honest fallback for the event markers: a marker can only
                         be drawn for an event that positions inside the trace
                         window, and a sub-pixel span has nowhere to draw one at
                         all. This count is always true.

                         Two tallies, each with its own glyph: the badge's icon
                         counts every event, the trailing segment counts the
                         subset that failed. Severity therefore still travels on
                         a non-colour channel — the glyph, and the icon's own
                         `label`, which is what a screen reader reads — rather
                         than on the error variant's red alone. -->
                    <OBadge
                      v-if="getEventSummary((spans as any[])[virtualRow.index]).total > 0"
                      size="xs"
                      shape="square"
                      :variant="
                        getEventSummary((spans as any[])[virtualRow.index]).errors > 0
                          ? 'error-outline'
                          : 'default-outline'
                      "
                      icon="event-note"
                      class="me-1 rounded! @max-3xs/name:hidden"
                      data-test="span-event-count-badge"
                      :data-test-span="`trace-tree-span-event-count-${(spans as any[])[virtualRow.index].spanId}`"
                    >
                      <OTooltip :content="getEventCountLabel((spans as any[])[virtualRow.index])" />
                      {{ getEventSummary((spans as any[])[virtualRow.index]).total }}
                      <template
                        v-if="getEventSummary((spans as any[])[virtualRow.index]).errors > 0"
                        #trailing
                      >
                        <span class="flex items-center gap-0.5" data-test="span-event-error-count">
                          <OIcon
                            name="error"
                            size="xs"
                            :label="getEventErrorLabel((spans as any[])[virtualRow.index])"
                          />
                          {{ getEventSummary((spans as any[])[virtualRow.index]).errors }}
                        </span>
                      </template>
                    </OBadge>
                  </div>
                </div>
              </div>
              <div
                class="span-background-wrapper relative grow"
                :style="{
                  backgroundColor: (spans as any[])[virtualRow.index].style.backgroundColor,
                  borderLeft: `0.1875rem solid ${(spans as any[])[virtualRow.index].style.color}`,
                  marginLeft: (spans as any[])[virtualRow.index].hasChildSpans ? '0.875rem' : '0',
                  width: '100%',
                }"
                :data-test="`trace-tree-span-background-${(spans as any[])[virtualRow.index].spanId}`"
              />
            </div>
          </div>
          <div v-if="!isSidebarOpen" :style="{ width: `calc(100% - ${leftWidth}px)` }">
            <SpanBlock
              :span="(spans as any[])[virtualRow.index]"
              :depth="depth"
              :baseTracePosition="baseTracePosition"
              :styleObj="{
                position: 'absolute',
                top: (spans as any[])[virtualRow.index].style.top,
                left: (spans as any[])[virtualRow.index].style.left,
                height: '3.75rem',
              }"
              :spanDimensions="spanDimensions"
              :isCollapsed="collapseMapping[(spans as any[])[virtualRow.index].spanId]"
              :spanData="spanMap[(spans as any[])[virtualRow.index].spanId]"
              :showCriticalPath="showCriticalPath"
              @toggle-collapse="toggleSpanCollapse"
              @select-span="selectSpan"
              @select-span-event="selectSpanEvent"
              @view-logs="viewSpanLogs((spans as any[])[virtualRow.index])"
            />
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script lang="ts">
import {
  defineComponent,
  nextTick,
  ref,
  watch,
  computed,
  onMounted,
  onBeforeUnmount,
  type PropType,
} from "vue";
import useTraces from "@/composables/useTraces";
import { useStore } from "vuex";
import useTheme from "@/composables/useTheme";
import SpanBlock from "./SpanBlock.vue";
import { summarizeSpanEvents } from "@/composables/traces/useSpanEvents";
import SpanKindBadge from "./components/SpanKindBadge.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { toast } from "@/lib/feedback/Toast/useToast";

import { formatTokens, formatCost, isLLMTrace } from "@/utils/llmUtils";
import type { CacheUse } from "./threadView.utils";
import { getSpanTechIconDataUrl } from "@/utils/traces/convertTraceData";
import { useVirtualizer, type VirtualItem } from "@tanstack/vue-virtual";
import { useRouter } from "vue-router";
import { useTraceNavigate } from "@/plugins/traces/composables/useTraceNavigation";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { useLicenseLock } from "@/composables/useFeatureLock";
import config from "@/aws-exports";

export default defineComponent({
  name: "TraceTree",
  inheritAttrs: false,
  props: {
    spans: {
      type: Array,
      default: () => [],
    },
    isCollapsed: {
      type: Boolean,
      default: false,
    },
    collapseMapping: {
      type: Object,
      default: () => {},
    },
    baseTracePosition: {
      type: Object,
      default: () => null,
    },
    depth: {
      type: Number,
      default: 0,
    },
    spanDimensions: {
      type: Object as PropType<{
        height: number;
        collapseWidth: number;
        gap: number;
      }>,
      default: () => {},
    },
    spanMap: {
      type: Object,
      default: () => ({}),
    },
    leftWidth: {
      type: Number,
      default: 0,
    },
    searchQuery: {
      type: String,
      default: "",
    },
    spanList: {
      type: Array,
      default: () => [],
    },
    selectedSpanId: {
      type: String,
      default: "",
    },
    hoveredSpanId: {
      type: String,
      default: "",
    },
    isSidebarOpen: {
      type: Boolean,
      default: false,
    },
    showCriticalPath: {
      type: Boolean,
      default: false,
    },
    scrollContainer: {
      // DOM Element ref from parent — no runtime type check needed
      default: null,
    },
    /** Span id → rule label, for spans that carry an issue chip. */
    issueSpans: {
      type: Object as PropType<Record<string, I18nText>>,
      default: () => ({}),
    },
    /** Span id → prompt-cache outcome, for LLM calls that report cache tokens. */
    cacheUses: {
      type: Object as PropType<Record<string, CacheUse>>,
      default: () => ({}),
    },
  },
  emits: [
    "toggleCollapse",
    "selectSpan",
    "selectSpanEvent",
    "hoverSpan",
    "unhoverSpan",
    "update-current-index",
    "search-result",
    "view-correlated-logs",
    "open-issue",
  ],
  setup(props, { emit }) {
    const { buildQueryDetails, navigateToLogs, searchObj } = useTraces();
    const { locked: logsLocked, lockedReason: logsLockedReason } = useLicenseLock("logs");
    const store = useStore();
    const { isDark } = useTheme();

    const { t } = useI18nTyped();
    useRouter();
    const navigate = useTraceNavigate();

    // As there are some UX issues, disabling it for now
    const enableHoverSelection = false;

    // ── Virtualizer ──────────────────────────────────────────────────────────
    const rowVirtualizer = useVirtualizer(
      computed(() => ({
        count: (props.spans as any[]).length,
        getScrollElement: () => props.scrollContainer,
        estimateSize: () => props.spanDimensions?.height ?? 30,
        overscan: 10,
      })),
    );

    const virtualRows = computed(() => rowVirtualizer.value.getVirtualItems());
    // The tree's spans are untyped rows; these are the LLM fields the metric columns read.
    const rowMetrics = (index: number) => {
      const span = props.spans[index] as {
        spanId: string;
        genAiUsage?: { input?: number; output?: number; total?: number };
        genAiCost?: { total?: number };
      };
      const tokens = span.genAiUsage?.total ?? 0;
      const cost = span.genAiCost?.total ?? 0;
      const cache = props.cacheUses[span.spanId];
      const costText = t("traces.sessionDetail.currencySymbol") + formatCost(cost);
      return {
        spanId: span.spanId,
        tokens:
          tokens > 0
            ? {
                text: formatTokens(tokens),
                tip: t("traces.threadView.tokensDetail", {
                  input: formatTokens(span.genAiUsage?.input ?? 0),
                  output: formatTokens(span.genAiUsage?.output ?? 0),
                }),
              }
            : null,
        cost:
          cost > 0
            ? { text: formatCost(cost), tip: t("traces.threadView.costDetail", { cost: costText }) }
            : null,
        cache: cache
          ? {
              miss: cache.state === "miss",
              text:
                cache.state === "miss"
                  ? t("traces.threadView.cacheMiss")
                  : cache.state === "hit"
                    ? t("traces.threadView.cacheHit", { tokens: formatTokens(cache.readTokens) })
                    : t("traces.threadView.cacheWrite", {
                        tokens: formatTokens(cache.writeTokens),
                      }),
              tip:
                cache.state === "hit"
                  ? t("traces.threadView.cacheReadDetail", {
                      tokens: formatTokens(cache.readTokens),
                    })
                  : cache.state === "cold"
                    ? t("traces.threadView.cacheWriteDetail", {
                        tokens: formatTokens(cache.writeTokens),
                      })
                    : t("traces.threadView.cacheDetail", {
                        read: formatTokens(cache.readTokens),
                        written: formatTokens(cache.writeTokens),
                      }),
            }
          : null,
      };
    };
    // Narrow label columns drop cache, then cost, then tokens, so the span name stays readable.
    const metricColumns = computed(() =>
      props.leftWidth >= 440 ? 3 : props.leftWidth >= 340 ? 2 : props.leftWidth >= 250 ? 1 : 0,
    );
    const totalSize = computed(() => rowVirtualizer.value.getTotalSize());

    const getVirtualRowKey = (row: VirtualItem): string | number => row.key as string | number;

    const highlightedSpanId = computed(() => props.hoveredSpanId || props.selectedSpanId);

    // ── Focus follows selection ──────────────────────────────────────────────
    // J/K and the arrows move the selection, so a focused row must move too or Enter reselects the old one.
    const treeRef = ref<HTMLElement | null>(null);
    let pendingFocusSpanId: string | null = null;

    const focusPendingRow = () => {
      if (!pendingFocusSpanId) return;
      const active = document.activeElement;
      if (active && active !== document.body && !treeRef.value?.contains(active)) {
        pendingFocusSpanId = null;
        return;
      }
      const buttons = treeRef.value?.querySelectorAll<HTMLElement>("[data-select-span]") ?? [];
      const target = [...buttons].find((el) => el.dataset.selectSpan === pendingFocusSpanId);
      if (!target) return;
      pendingFocusSpanId = null;
      target.focus({ preventScroll: true });
    };

    watch(
      () => props.selectedSpanId,
      (spanId) => {
        const active = document.activeElement;
        const onRow =
          active?.matches("[data-select-span]") && Boolean(treeRef.value?.contains(active));
        pendingFocusSpanId = spanId && (onRow || pendingFocusSpanId) ? spanId : null;
        focusPendingRow();
      },
      { flush: "post" },
    );
    // The new row may be outside the rendered window until the scroll reaches it.
    watch(virtualRows, focusPendingRow, { flush: "post" });

    onMounted(() => {
      if (props.selectedSpanId) {
        scrollToSpan(props.selectedSpanId as string, 300);
      }
    });

    onBeforeUnmount(() => {
      // Drop any queued scroll so it can't fire against a torn-down virtualizer
      // (the tree can remount since searchObj is a module-level singleton).
      cancelScroll();
    });

    // ── CSS connector helpers (pre-computed, O(n) total) ────────────────────
    // nextSiblingMap[i] = true when spans[i] has a next sibling at the same
    // depth with no shallower span in between. Built in a single RTL scan so
    // the template reads O(1) instead of O(n) per row per depth level.
    const nextSiblingMap = computed((): boolean[] => {
      const spans = props.spans as any[];
      const result = new Array<boolean>(spans.length).fill(false);
      // lastSeenAtDepth[d] = index of the most-recently-seen span at depth d
      // (undefined once a shallower span has been encountered)
      const lastSeenAtDepth: (number | undefined)[] = [];

      for (let i = spans.length - 1; i >= 0; i--) {
        const d: number = spans[i]?.depth ?? 0;
        result[i] = lastSeenAtDepth[d] !== undefined;
        // Invalidate all deeper entries — they belong to a subtree we've passed
        for (let j = d + 1; j < lastSeenAtDepth.length; j++) {
          lastSeenAtDepth[j] = undefined;
        }
        lastSeenAtDepth[d] = i;
      }
      return result;
    });

    // ancestorSiblingMap key: `${spanIndex}-${ancestorTreeDepth}` → true when
    // the ancestor of spans[spanIndex] at tree depth ancestorTreeDepth has a
    // next sibling. Built in a single LTR scan using an ancestor index stack.
    const ancestorSiblingMap = computed((): Map<string, boolean> => {
      const spans = props.spans as any[];
      const ns = nextSiblingMap.value;
      const map = new Map<string, boolean>();
      // ancestorStack[d] = index of the most-recent span seen at tree depth d
      const ancestorStack: (number | undefined)[] = [];

      for (let i = 0; i < spans.length; i++) {
        const d: number = spans[i]?.depth ?? 0;
        // Self entry (depthOffset = 0)
        map.set(`${i}-${d}`, ns[i]);
        // Ancestor entries for each ancestor depth level
        for (let td = 0; td < d; td++) {
          const ancestorIdx = ancestorStack[td];
          if (ancestorIdx !== undefined) {
            map.set(`${i}-${td}`, ns[ancestorIdx]);
          }
        }
        // Update stack: clear deeper entries, record self at depth d
        for (let j = d + 1; j < ancestorStack.length; j++) {
          ancestorStack[j] = undefined;
        }
        ancestorStack[d] = i;
      }
      return map;
    });

    // ── Actions ──────────────────────────────────────────────────────────────
    function toggleSpanCollapse(spanId: number | string) {
      emit("toggleCollapse", spanId);
    }
    const selectSpan = (spanId: string) => {
      emit("selectSpan", spanId);
    };

    const selectSpanEvent = (payload: { spanId: string; eventIndex: number }) => {
      emit("selectSpanEvent", payload);
    };
    const onHoverSpan = (spanId: string) => {
      if (enableHoverSelection) emit("hoverSpan", spanId);
    };
    const onUnhoverSpan = () => {
      if (enableHoverSelection) emit("unhoverSpan");
    };

    const viewSpanLogs = (span: any) => {
      if (config.isEnterprise === "true") {
        emit("view-correlated-logs", span);
        return;
      }
      // OSS resolves the target stream from the header's picker. Without a
      // selection we would navigate to `/logs?stream=`, which drops the filter
      // and dumps an unfiltered result set on the user. The header's own View
      // Logs button is disabled in this state; this row-level one is not, so
      // say why instead of leaving it a silent dead end (same handling as #13722).
      if (!searchObj.data.traceDetails.selectedLogStreams.length) {
        toast({
          variant: "warning",
          message: t("search.selectLogsStreamFirst"),
        });
        return;
      }
      // `spans` are formatted nodes (camelCase, microseconds); `buildQueryDetails`
      // reads the raw API shape (`start_time`/`end_time`, nanoseconds). Resolve the
      // raw span the same way the rest of this component does rather than making the
      // shared helper tolerate two shapes — passing a formatted node produced
      // `from=NaN&to=NaN`. A span missing `span_id` gets a synthetic `spanId` that is
      // absent from `spanMap`, so the lookup can miss.
      const rawSpan = props.spanMap[span.spanId];
      if (!rawSpan) {
        toast({
          variant: "warning",
          message: t("traces.viewLogsUnavailable"),
        });
        return;
      }
      const queryDetails = buildQueryDetails(rawSpan);
      navigateToLogs(queryDetails, navigate);
    };

    const getChildCount = (span: any): number => {
      if (!span.spans || !Array.isArray(span.spans)) return 0;
      return span.spans.length;
    };

    // aria-expanded carries the state, so the name only says what it opens.
    const collapseLabel = (span: any) => {
      const count = getChildCount(span);
      return t("traces.traceTree.childCount", { count }, count);
    };

    const spanRowLabel = (span: any) =>
      raw(
        [
          span.spanStatus === "ERROR" ? t("traces.traceTree.errorSpan") : "",
          span.resolvedIdentity,
          span.operationName,
        ]
          .filter(Boolean)
          .join(" "),
      );

    // ── Search ───────────────────────────────────────────────────────────────
    const searchResults = ref<any[]>([]);
    const currentIndex = ref<number | null>(null);
    const currentSelectedValue = computed(() => {
      if (
        currentIndex.value === -1 ||
        currentIndex.value === null ||
        searchResults.value.length === 0
      ) {
        return null;
      }
      return searchResults.value[currentIndex.value];
    });

    const findMatches = (spanList: any, searchQuery: any) => {
      const query = searchQuery.toLowerCase().trim();
      if (!query) return [];
      return spanList
        .map((span: any) => {
          const matches = Object.entries(span).some(([key, value]) => {
            if (typeof value === "string" || typeof value === "number") {
              if (key === "duration") {
                const formattedDuration = `${value}us`;
                return (
                  String(value).toLowerCase().includes(query) ||
                  formattedDuration.toLowerCase().includes(query)
                );
              }
              return String(value).toLowerCase().includes(query);
            }
            return false;
          });
          return matches ? span.span_id : -1;
        })
        .filter((index: any) => index !== -1);
    };

    // Tracks the pending scrollToSpan setTimeout so a newer scroll or an
    // explicit cancel can clear an in-flight one. Non-reactive — never used in
    // the template.
    let pendingScrollTimeout: ReturnType<typeof setTimeout> | null = null;

    const scrollToSpan = (spanId: string, delay: number = 0) => {
      const spanIndex = (props.spans as any[]).findIndex(
        (s: any) => s.spanId === spanId || s.span_id === spanId,
      );

      if (spanIndex !== -1) {
        // Clear any previously queued scroll so only the latest one runs.
        if (pendingScrollTimeout !== null) {
          clearTimeout(pendingScrollTimeout);
        }
        pendingScrollTimeout = setTimeout(() => {
          pendingScrollTimeout = null;
          rowVirtualizer.value.scrollToIndex(spanIndex, { align: "center" });
        }, delay);
      }
    };

    // Cancels any pending and in-flight programmatic scroll. Called when the
    // selection is cleared (e.g. sidebar close) so the virtualizer stops
    // forcing the previously-selected span back into view while the user
    // scrolls manually.
    const cancelScroll = () => {
      if (pendingScrollTimeout !== null) {
        clearTimeout(pendingScrollTimeout);
        pendingScrollTimeout = null;
      }
      // TanStack's scrollToIndex runs a requestAnimationFrame retry loop that
      // keeps re-scrolling until the target offset is reached; the loop only
      // bails when its captured `currentScrollToIndex` no longer matches the
      // instance's. Resetting it to null (the value the library inits it to)
      // makes the next frame bail. There is no public API for this, so guard
      // the access in case the internal field is renamed in a future
      // @tanstack/virtual-core release.
      const virtualizer = rowVirtualizer.value as any;
      if (virtualizer && "currentScrollToIndex" in virtualizer) {
        virtualizer.currentScrollToIndex = null;
      }
    };

    const scrollToMatch = () => {
      if (searchResults.value.length === 0 || currentIndex.value === null) return;
      scrollToSpan(searchResults.value[currentIndex.value]);
    };

    const matchKey = (entry: unknown) => (Array.isArray(entry) ? entry.join(",") : entry);

    const updateSearch = (queryChanged = true) => {
      if (props.searchQuery?.trim()) {
        const previous =
          currentIndex.value !== null ? searchResults.value[currentIndex.value] : undefined;
        const matches = findMatches(props.spanList, props.searchQuery);
        searchResults.value = matches;
        if (!matches.length) {
          currentIndex.value = null;
          return;
        }
        const preserved =
          !queryChanged && previous !== undefined
            ? matches.findIndex((entry: unknown) => matchKey(entry) === matchKey(previous))
            : -1;
        currentIndex.value = preserved >= 0 ? preserved : 0;
        // Rows that join the list must not pull the view away from the open span.
        if (queryChanged || (preserved < 0 && !props.selectedSpanId)) {
          nextTick(() => {
            scrollToMatch();
          });
        }
      } else {
        if (searchResults.value.length) searchResults.value = [];
        if (currentIndex.value !== null) currentIndex.value = null;
      }
    };

    const isHighlighted = (path: any) => {
      if (Array.isArray(path)) {
        return searchResults.value.some(
          (resultPath: any) => resultPath.join(",") === path.join(","),
        );
      }
      return searchResults.value.includes(path);
    };

    const nextMatch = () => {
      if (currentIndex.value !== null && currentIndex.value < searchResults.value.length - 1) {
        currentIndex.value++;
        nextTick(() => {
          scrollToMatch();
        });
      }
    };

    const prevMatch = () => {
      if (currentIndex.value !== null && currentIndex.value > 0) {
        currentIndex.value--;
        nextTick(() => {
          scrollToMatch();
        });
      }
    };

    watch(currentIndex, (newValue) => {
      emit("update-current-index", newValue);
    });
    watch(searchResults, (newValue) => {
      emit("search-result", newValue.length);
    });
    watch(
      [() => props.searchQuery, () => props.spanList],
      ([query], [previousQuery]) => {
        if (previousQuery === undefined && !query?.trim()) return;
        updateSearch(query !== previousQuery);
      },
      { immediate: true },
    );

    const getSpanTech = (span: any): string | undefined => {
      const attrs = span || {};
      return (
        attrs["db_system"] ||
        attrs["messaging_system"] ||
        attrs["rpc_system"] ||
        (span.spanKind?.toUpperCase() === "CLIENT" && attrs["http_url"] ? "http" : null) ||
        undefined
      );
    };

    // Resolve the tech icon URL for a span; undefined when no tech/icon.
    const getSpanTechIcon = (span: any): string | undefined => {
      const tech = getSpanTech(span);
      return tech ? spanTechIconUrlMap.value.get(tech) : undefined;
    };

    const spanTechIconUrlMap = computed(() => {
      const map = new Map<string, string>();
      for (const span of props.spans as any[]) {
        const tech = getSpanTech(span);
        if (tech && !map.has(tech)) {
          const url = getSpanTechIconDataUrl(tech, isDark.value);
          if (url) map.set(tech, url);
        }
      }
      return map;
    });

    // ── HTTP status helpers ──────────────────────────────────────────────────
    const getHttpStatus = (span: any): number | null => {
      const spanData = props.spanMap[span.spanId] || {};
      const code = spanData["http_status_code"] ?? null;
      return code !== null ? Number(code) : null;
    };

    const getHttpStatusVars = (span: any): { text: string; bg: string } | null => {
      const code = getHttpStatus(span);
      if (code === null || code < 200) return null;
      if (code < 300)
        return {
          text: "var(--color-status-success-text)",
          bg: "var(--color-status-success-bg)",
        };
      if (code < 400)
        return {
          text: "var(--color-status-info-text)",
          bg: "var(--color-status-info-bg)",
        };
      if (code < 500)
        return {
          text: "var(--color-status-warning-text)",
          bg: "var(--color-status-warning-bg)",
        };
      return {
        text: "var(--color-status-error-text)",
        bg: "var(--color-status-error-bg)",
      };
    };

    interface SpanEventSummary {
      total: number;
      errors: number;
    }

    /** Shared result for a span the trace carries no event payload for. */
    const NO_SPAN_EVENTS: SpanEventSummary = Object.freeze({ total: 0, errors: 0 });

    /**
     * Every span's event tally, computed once per `spanMap`.
     *
     * The badge reads this five or six times per row — `v-if`, `:class`,
     * `:title`, the text, and the label helper — and the row list is virtualized,
     * so it re-renders on every scroll tick. Summarizing on demand meant
     * re-running `JSON.parse` over the raw events payload 150+ times per frame
     * for a screenful of rows. Keying the whole map off `spanMap` collapses that
     * to one parse per span per trace.
     */
    const eventSummaryMap = computed<Record<string, SpanEventSummary>>(() => {
      const timestampField = store.state.zoConfig?.timestamp_column;
      const summaries: Record<string, SpanEventSummary> = {};

      for (const [spanId, spanData] of Object.entries(props.spanMap ?? {})) {
        summaries[spanId] = summarizeSpanEvents((spanData as any)?.events, timestampField);
      }

      return summaries;
    });

    const getEventSummary = (span: any): SpanEventSummary =>
      eventSummaryMap.value[span.spanId] ?? NO_SPAN_EVENTS;

    /**
     * The badge is the honest fallback: markers can only show events that
     * position inside the trace window, and 10.3% of spans in the `default`
     * stream render narrower than one pixel. The badge shows the two tallies
     * as icon-and-number pairs, so this full sentence is what its tooltip says.
     */
    const getEventCountLabel = (span: any): I18nText => {
      const { total, errors } = getEventSummary(span);
      if (!errors)
        return total === 1
          ? t("traces.spanEventCount", { count: total })
          : t("traces.spanEventCountPlural", { count: total });
      return errors === 1
        ? t("traces.spanEventCountWithErrors", { count: total, errors })
        : t("traces.spanEventCountWithErrorsPlural", { count: total, errors });
    };

    /**
     * The error icon's accessible name. Without it the error tally reaches a
     * screen reader as a bare number beside a red glyph — severity by colour
     * alone, which is the defect the badge exists to fix.
     */
    const getEventErrorLabel = (span: any): I18nText => {
      const { errors } = getEventSummary(span);
      return errors === 1
        ? t("traces.spanEventErrorCount", { errors })
        : t("traces.spanEventErrorCountPlural", { errors });
    };

    return {
      toggleSpanCollapse,
      selectSpan,
      selectSpanEvent,
      onHoverSpan,
      onUnhoverSpan,
      highlightedSpanId,
      viewSpanLogs,
      logsLocked,
      logsLockedReason,
      t,
      searchResults,
      getVirtualRowKey,
      currentIndex,
      updateSearch,
      nextMatch,
      prevMatch,
      isHighlighted,
      currentSelectedValue,
      scrollToSpan,
      cancelScroll,
      scrollToMatch,
      findMatches,
      getChildCount,
      collapseLabel,
      spanRowLabel,
      treeRef,
      getEventSummary,
      getEventCountLabel,
      getEventErrorLabel,
      formatTokens,
      formatCost,
      metricColumns,
      isLLMTrace,
      rowMetrics,
      getSpanTech,
      raw,
      getSpanTechIcon,
      getHttpStatus,
      getHttpStatusVars,
      // virtualizer
      virtualRows,
      totalSize,
      nextSiblingMap,
      ancestorSiblingMap,
    };
  },
  components: { SpanBlock, SpanKindBadge, OBadge, OButton, OIcon, OTruncatedText, OTooltip },
});
</script>

<style scoped>
/* keep(complex-state): span-row hover/selected ::before overlay tints plus
   parent-state child reveal chains target descendants and pseudo-overlays that
   Tailwind utilities can't express. The overlay is always present (transparent
   at rest) so its background-color can transition — matching OTable row hover
   (transition-colors duration-150) instead of snapping in abruptly. */
.span-row::before {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  top: 0;
  bottom: 0;
  background-color: transparent;
  pointer-events: none;
  z-index: 999;
  transition: background-color 150ms ease;
}

.span-row:hover::before {
  background-color: color-mix(in srgb, var(--color-accent) 20%, transparent);
}

.span-row:hover .operation-name-container {
  background-color: transparent !important;
}

.span-row:hover .view-span-logs,
.span-row:has(:focus-visible) .view-span-logs {
  display: flex;
}

/* Touch has no row hover — keep the span quick-action visible while the names have room for it. */
@media (max-width: 47.99rem) {
  @container name (min-width: 18rem) {
    .view-span-logs {
      display: flex;
    }
  }
}

.span-row.span-row-selected::before {
  background-color: color-mix(in srgb, var(--color-accent) 35%, transparent);
}

.span-row.span-row-selected .operation-name-container {
  background-color: transparent !important;
}

.span-row > * {
  position: relative;
  z-index: 2;
}
</style>
