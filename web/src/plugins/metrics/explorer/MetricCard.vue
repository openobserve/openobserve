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
  <div
    ref="root"
    class="group border-border-default rounded-default hover:border-primary focus-within:border-primary relative flex h-full flex-col overflow-hidden border"
    role="group"
    :aria-label="
      t('metrics.explorer.card.ariaLabel', {
        name: card.name,
        type: badgeLabel,
      })
    "
    :data-test="`metrics-explorer-card-${card.name}`"
  >
    <!-- Deliberately NOT a button. Making the whole card clickable meant any
         attempt to select the metric name — or drag across the help text —
         navigated away instead, so this is a plain container and its text stays
         selectable. Drill down is the keyboard's way in. -->
    <!-- The SAME bar the dashboard panels use — box, tint and title type all
         come from PanelBar; only this card's layout is added on top. -->
    <PanelBar class="@container/panelbar relative min-w-0 gap-2">
      <!-- Name, then the type badge tight beside it. The name is the only
           flexible element in the row: it truncates whenever the right-hand
           cluster needs the room. -->
      <div class="flex min-w-0 items-center gap-1.5">
        <!-- Matches the dashboard panel title's classes (PanelContainer's
             dashboard-panel-header): same size, weight, tracking and token. -->
        <!-- The title opens the detail view, not the chart body: that owns drag-to-zoom and right-click. -->
        <OButton
          variant="ghost"
          size="chip"
          class="min-w-0"
          :data-test="`metrics-explorer-card-title-${card.name}`"
          @click="$emit('open-detail', card)"
        >
          <!-- Cut in the middle: similar names differ at their end (_count, _sum, _total). -->
          <!-- Hidden from AT so the cut text never names the button; the sr-only copy below does (WCAG 2.5.3). -->
          <span
            aria-hidden="true"
            class="text-compact text-text-heading flex min-w-0 overflow-hidden font-medium tracking-[0.02em]"
            :data-test="`metrics-explorer-card-title-text-${card.name}`"
          >
            <OTruncatedText v-if="!titleParts.tail" class="min-w-0">{{
              titleParts.head
            }}</OTruncatedText>
            <template v-else>
              <OTooltip :content="raw(card.name)" :disabled="!titleCut" />
              <span
                ref="titleHead"
                class="min-w-0 overflow-hidden whitespace-nowrap"
                :data-test="`metrics-explorer-card-title-head-${card.name}`"
                >{{ titleHeadShown }}</span
              >
              <span class="shrink-0 whitespace-pre">{{ titleParts.tail }}</span>
            </template>
          </span>
          <span class="sr-only">{{ card.name }}</span>
        </OButton>
        <!-- Badge text is never the sole carrier of meaning — the card's aria
             label spells the type out too. -->
        <OTag
          type="metricType"
          :value="card.typeFilterBucket"
          class="shrink-0"
          :data-test="`metrics-explorer-card-badge-${card.name}`"
        />
      </div>

      <!-- Spacer, then the right-hand cluster (PanelContainer: title, `flex-1`
           spacer, then the action row). -->
      <div class="flex-1" />

      <div ref="headerCluster" class="flex shrink-0 flex-nowrap items-center">
        <span
          v-if="restInfo"
          class="text-2xs text-text-secondary whitespace-nowrap max-md:hidden"
          :title="restInfo"
          :data-test="`metrics-explorer-card-rest-info-${card.name}`"
          >{{ restInfo }}</span
        >

        <!-- Help — the SAME element the dashboard panel bar uses for its panel
             description: an info-outline icon with a width-capped, pre-wrapped
             OTooltip, since a full help sentence never fits on the card. -->
        <OButton
          v-if="card.help"
          variant="ghost"
          size="icon"
          icon-left="info-outline"
          class="ms-1 shrink-0"
          :aria-label="
            t('metrics.explorer.card.helpAria', {
              name: card.name,
              help: card.help,
            })
          "
          :data-test="`metrics-explorer-card-help-${card.name}`"
          @click.stop
        >
          <OTooltip side="bottom" align="end" max-width="13.75rem">
            <template #content
              ><div class="whitespace-pre-wrap">{{ card.help }}</div></template
            >
          </OTooltip>
        </OButton>

        <span
          class="inline-grid shrink-0 items-center justify-items-start"
          :data-test="`metrics-explorer-card-age-slot-${card.name}`"
        >
          <ODataAgeFailedReserve class="ms-1.5 [grid-area:1/1] @max-3xl/panelbar:hidden" />
          <ODataAge
            class="ms-1.5 shrink-0 [grid-area:1/1] @max-3xl/panelbar:hidden"
            :class="!ageShown && !failedMarker && 'invisible'"
            :at="preview?.lastTriggeredAt ?? null"
            :failed-at="failedMarker ? (preview?.failedAt ?? null) : null"
            :detail="failedMarker ? staleDetail : undefined"
            short
            :data-test="
              failedMarker
                ? `metrics-explorer-card-refresh-failed-${card.name}`
                : `metrics-explorer-card-data-age-${card.name}`
            "
            @activate="copyErrorReport"
          />
        </span>
        <ODataAge
          class="ms-1.5 shrink-0 @3xl/panelbar:hidden"
          :class="!ageShown && !failedMarker && 'invisible'"
          :at="preview?.lastTriggeredAt ?? null"
          :failed-at="failedMarker ? (preview?.failedAt ?? null) : null"
          :detail="failedMarker ? staleDetail : undefined"
          short
          icon-only
          :data-test="
            failedMarker
              ? `metrics-explorer-card-refresh-failed-icon-${card.name}`
              : `metrics-explorer-card-data-age-icon-${card.name}`
          "
          @activate="copyErrorReport"
        />

        <!-- One labelled entry, always visible, instead of a hover row of
             unlabelled icons: ⚙, exemplars, Open in Visualize and the star all
             live in the detail view this opens. -->
        <OButton
          variant="ghost"
          size="xs"
          icon-left="open-in-full"
          class="ms-1 shrink-0"
          :aria-label="t('metrics.explorer.card.detailsAria', { name: card.name })"
          :data-test="`metrics-explorer-card-details-${card.name}`"
          @click="$emit('open-detail', card)"
        >
          <span class="@max-md/panelbar:hidden">{{ t("metrics.explorer.card.drillDown") }}</span>
          <OTooltip :content="t('metrics.explorer.card.drillDown')" />
        </OButton>

        <!-- An on toggle stays visible at rest so the viewer can see why markers are drawn. -->
        <div v-if="exemplarsEligible && exemplarsOn" class="flex shrink-0 items-center">
          <OTag
            v-if="exemplars?.status === 'empty'"
            variant="default-soft"
            size="sm"
            :aria-label="t('dashboard.exemplars.empty')"
            :data-test="`metrics-explorer-card-exemplars-empty-${card.name}`"
          >
            <span class="hidden @min-[32rem]/panelbar:inline">{{
              t("dashboard.exemplars.empty")
            }}</span>
            <span class="@min-[32rem]/panelbar:hidden">{{
              t("dashboard.exemplars.emptyShort")
            }}</span>
            <OTooltip :content="t('dashboard.exemplars.empty')" side="bottom" />
          </OTag>
          <OButton
            v-if="exemplars?.status === 'error'"
            variant="ghost-warning"
            size="icon"
            icon-left="warning"
            :aria-label="t('dashboard.exemplars.loadFailed')"
            :data-test="`metrics-explorer-card-exemplars-error-${card.name}`"
          >
            <OTooltip side="bottom" align="end" max-width="22.5rem" hoverable>
              <template #content>
                <div class="flex flex-col gap-1.5">
                  <div class="font-medium">{{ t("dashboard.exemplars.loadFailed") }}</div>
                  <div
                    class="whitespace-pre-wrap"
                    data-test="dashboard-panel-exemplars-error-message"
                  >
                    {{ exemplars?.errorMessage }}
                  </div>
                  <div>
                    <OButton
                      variant="outline"
                      size="xs"
                      icon-left="replay"
                      data-test="dashboard-panel-exemplars-retry"
                      @click="$emit('retry-exemplars', card)"
                    >
                      {{ t("dashboard.exemplars.retry") }}
                    </OButton>
                  </div>
                </div>
              </template>
            </OTooltip>
          </OButton>
          <ExemplarToggle
            :on="true"
            :loading="exemplars?.status === 'loading'"
            :count="exemplars?.markers?.length ?? 0"
            :swaps-variant="exemplarsSwapsVariant ? 'percentiles' : undefined"
            :data-test="`metrics-explorer-card-exemplars-${card.name}`"
            :loading-data-test="`metrics-explorer-card-exemplars-loading-${card.name}`"
            @toggle="$emit('toggle-exemplars', card)"
          />
        </div>

        <!-- Shown only when the data was fetched for a different window than
             the one selected (a card painted from the persisted cache): the
             same warning the dashboard refresh button gives unapplied variable
             changes. Otherwise the toolbar Refresh covers a card. -->
        <OButton
          v-if="preview?.cachedDataDiffersFromTimeRange && !card.unsupported"
          variant="warning"
          size="icon"
          icon-left="refresh"
          :disabled="preview?.status === 'loading'"
          :aria-label="t('metrics.explorer.card.refreshAria', { name: card.name })"
          :data-test="`metrics-explorer-card-refresh-${card.name}`"
          @click="$emit('refresh', card)"
        >
          <OTooltip :content="t('metrics.explorer.card.refreshToApplyTimeRange')" />
        </OButton>
      </div>
    </PanelBar>

    <!-- Flush to the frame, like a panel body — the chart's own converter
         margins are the only inset, same as dashboards. -->
    <div class="relative min-h-0 flex-1">
      <!-- The SAME loader a dashboard panel shows (PanelSchemaRenderer): a thin
           progress bar over the body, with whatever chart is already there kept
           visible beneath it. The card has no chunk-level progress to report,
           so the bar runs at its indeterminate floor with the shimmer. -->
      <LoadingProgress :loading="preview?.status === 'loading'" :loading-progress-percentage="0" />

      <!-- Unsupported: a placeholder rather than a wrong chart. Drill down
           still works, so the metric stays explorable. -->
      <div
        v-if="card.unsupported"
        class="text-2xs text-text-secondary flex h-full flex-col items-center justify-center gap-1.5 opacity-65"
        :data-test="`metrics-explorer-card-unsupported-${card.name}`"
      >
        <OIcon name="help-outline" size="sm" />
        <span>{{ t("metrics.explorer.card.unsupported") }}</span>
      </div>

      <!-- Understood, but the chosen variant is not something a card can draw —
           an info metric's label table renders through a component the card does
           not use. Drill down, then Open in Visualize, renders the table properly. -->
      <div
        v-else-if="preview?.status === 'unavailable'"
        class="text-2xs text-text-secondary flex h-full flex-col items-center justify-center gap-1.5 opacity-65"
        :data-test="`metrics-explorer-card-nopreview-${card.name}`"
      >
        <OIcon name="table-chart" size="sm" />
        <span>{{ t("metrics.explorer.card.noPreview") }}</span>
      </div>

      <div
        v-else-if="preview?.status === 'error'"
        class="text-2xs text-text-secondary flex h-full flex-col items-center justify-center gap-1.5 opacity-65"
        :data-test="`metrics-explorer-card-error-${card.name}`"
      >
        <!-- The backend's message is the only thing that distinguishes a
             timeout from a bad query from a permissions failure, so it has to
             be reachable. It is often a paragraph, though — far more than a
             card this size can hold — so it lives on hover.

             OTooltip is nested as the FIRST child, which (having no preceding
             sibling) binds its hover listeners to this whole parent — the icon
             AND the label — so the hover target is a readable block rather than
             a 16px dot. -->
        <span
          class="inline-flex cursor-help flex-col items-center gap-1.5"
          :aria-label="
            t('metrics.explorer.card.queryFailedAria', {
              name: card.name,
              error: preview.error,
            })
          "
          :data-test="`metrics-explorer-card-error-tip-${card.name}`"
        >
          <OTooltip
            :content="raw(errorTooltip)"
            content-class="whitespace-pre-line"
            max-width="22.5rem"
            :delay="200"
          />
          <OIcon name="error-outline" size="sm" class="text-error-600" />
          <span>{{ t("metrics.explorer.queryFailed") }}</span>
        </span>

        <div class="flex items-center gap-1">
          <OButton
            variant="ghost-primary"
            size="xs"
            :data-test="`metrics-explorer-card-retry-${card.name}`"
            @click.stop="$emit('refresh', card)"
          >
            {{ t("metrics.explorer.retry") }}
          </OButton>

          <!-- A tooltip cannot be selected, so the trace id in it can only be
               retyped by hand. This is how it leaves the page. -->
          <OButton
            variant="ghost"
            size="xs"
            :aria-label="t('metrics.explorer.card.copyErrorAria', { name: card.name })"
            :data-test="`metrics-explorer-card-copy-error-${card.name}`"
            @click.stop="copyErrorReport"
          >
            {{ t("metrics.explorer.card.copyDetails") }}
            <OTooltip
              :content="raw(errorReport)"
              content-class="whitespace-pre-line"
              max-width="22.5rem"
              :delay="400"
            />
          </OButton>
        </div>
      </div>

      <!-- First load: blank body under the progress bar, exactly like a
           dashboard panel's first load. (The trailing skeleton below stays for
           IDLE cards — the below-the-fold not-yet-queried state a dashboard
           panel does not have.) -->
      <PanelChartPlaceholder
        v-else-if="preview?.status === 'loading' && !preview.results.length"
        :data-test="`metrics-explorer-card-skeleton-${card.name}`"
      />

      <!-- Has data, but `rate()` could not make a point out of it — fewer than two
           samples in its window. Deliberately NOT the "No data" tile: the metric
           is populated. The hint carries the actual remedy, which is the user's to
           choose (a wider range, or a shorter scrape interval). -->
      <!-- The same inline OEmptyState a dashboard panel shows for no data
           (PanelSchemaRenderer) — same component, same icon, same i18n key. -->
      <OEmptyState
        v-else-if="isSparse"
        size="inline"
        icon="show-chart"
        :backdrop="false"
        class="h-full"
        :data-test="`metrics-explorer-card-sparse-${card.name}`"
      >
        <template #title>
          <span class="inline-flex cursor-help items-center gap-1">
            <OTooltip
              :content="t('metrics.explorer.card.sparseHint')"
              content-class="whitespace-pre-line"
              max-width="20rem"
              :delay="200"
            />
            {{ t("metrics.explorer.card.sparse") }}
          </span>
        </template>
      </OEmptyState>

      <OEmptyState
        v-else-if="isEmpty"
        size="inline"
        icon="bar-chart"
        :title="t('panel.noData')"
        :backdrop="false"
        class="h-full"
        :data-test="`metrics-explorer-card-nodata-${card.name}`"
      />

      <!-- The CONVERSION failed — the query succeeded, so the preview is
           status "done" and none of the error branches above catch it. -->
      <div
        v-else-if="renderError"
        class="text-2xs text-text-secondary flex h-full flex-col items-center justify-center gap-1.5"
        :data-test="`metrics-explorer-card-render-error-${card.name}`"
      >
        <span class="inline-flex cursor-help items-center gap-1">
          <OTooltip
            :content="raw(renderError)"
            content-class="whitespace-pre-line"
            max-width="22.5rem"
            :delay="200"
          />
          <OIcon name="error-outline" size="sm" class="text-error-600" />
          <span>{{ t("metrics.explorer.queryFailed") }}</span>
        </span>
        <OButton
          variant="ghost-primary"
          size="xs"
          :data-test="`metrics-explorer-card-render-retry-${card.name}`"
          @click.stop="onRetryRender"
        >
          {{ t("metrics.explorer.retry") }}
        </OButton>
      </div>

      <MetricCardChart
        v-else-if="showsChart && preview"
        :class="{ [STALE_DIM]: windowDimmed }"
        :aria-busy="windowStale ? 'true' : undefined"
        :data-state="windowDimmed ? 'stale' : undefined"
        :results="preview.results"
        :queries="chartQueries"
        :chart-type="preview.chartType"
        :unit="o2Unit.unit"
        :unit-custom="o2Unit.unitCustom ?? undefined"
        :bucket-unit="bucketO2Unit.unit ?? undefined"
        :bucket-unit-custom="bucketO2Unit.unitCustom ?? undefined"
        :color="color"
        :time-range="dataTimeRange"
        :allow-alert-creation="true"
        :injected-exemplars="exemplarsOn ? exemplars : undefined"
        @error="renderError = String($event ?? '')"
        @zoom="$emit('zoom', $event)"
        @painted="chartPainted = true"
      />

      <PanelChartPlaceholder v-else :data-test="`metrics-explorer-card-skeleton-${card.name}`" />

      <!-- The chart is real, but it came from a re-query. Say so rather than
           silently showing data the plain query did not produce. -->
      <div
        v-if="preview?.nanGuardApplied"
        class="absolute top-0.5 left-0.5 opacity-60"
        :data-test="`metrics-explorer-card-nan-guard-${card.name}`"
      >
        <span class="inline-flex cursor-help">
          <OTooltip
            :content="t('metrics.explorer.card.nanGuard')"
            max-width="22.5rem"
            :delay="200"
          />
          <OIcon name="info-outline" size="xs" />
        </span>
      </div>

      <!-- A refresh that fails on top of a good result keeps the old chart up,
           so this badge is the ONLY place its error can be read. -->
      <div
        v-if="preview?.stale && !failedMarker"
        class="absolute top-0.5 right-0.5 opacity-60"
        :data-test="`metrics-explorer-card-stale-${card.name}`"
      >
        <!-- No room for a Copy button beside a live chart, so the badge itself
             is the button: hover to read the failure, click to take it. -->
        <button
          type="button"
          class="inline-flex cursor-pointer"
          :aria-label="t('metrics.explorer.card.staleCopyAria', { name: card.name })"
          :data-test="`metrics-explorer-card-stale-copy-${card.name}`"
          @click.stop="copyErrorReport"
        >
          <OTooltip
            :content="raw(staleTooltip)"
            content-class="whitespace-pre-line"
            max-width="22.5rem"
            :delay="200"
          />
          <OIcon name="sync-problem" size="xs" />
        </button>
      </div>
    </div>
  </div>
</template>

<script lang="ts">
import {
  computed,
  defineComponent,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
  type PropType,
} from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import useTheme from "@/composables/useTheme";
import MetricCardChart from "./MetricCardChart.vue";
import ODataAge from "@/lib/core/RefreshButton/ODataAge.vue";
import ODataAgeFailedReserve from "@/lib/core/RefreshButton/ODataAgeFailedReserve.vue";
import PanelChartPlaceholder from "@/components/dashboards/PanelChartPlaceholder.vue";
import { useDelayedFlag } from "@/composables/shared/useDelayedFlag";
import { STALE_DIM, STALE_DIM_DELAY_MS } from "@/lib/styles/motion";
import OButton from "@/lib/core/Button/OButton.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import LoadingProgress from "@/components/common/LoadingProgress.vue";
import PanelBar from "@/components/common/PanelBar.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { copyToClipboard } from "@/utils/clipboard";
import OTag from "@/lib/core/Badge/OTag.vue";
import { BADGE_LABEL_KEYS, UNIT_LABELS, cardColorForIndex } from "@/utils/metrics/metricPalette";
import { toO2Unit } from "@/utils/metrics/metricDefaults";
import type { MetricCard as MetricCardModel } from "@/utils/metrics/metricFamily";
import { withSourceStreams } from "@/utils/metrics/metricsHandoff";
import { hasSamples, type CardPreview } from "@/composables/metrics/useMetricsExplorerGrid";
import { useMiddleCut } from "@/composables/metrics/useMiddleCut";
import ExemplarToggle from "@/components/dashboards/exemplars/ExemplarToggle.vue";
import type { InjectedExemplars } from "@/ts/interfaces/exemplars";

// Long enough for a metric's distinguishing end, e.g. "seconds_count"; a shorter name is never split.
const TITLE_TAIL_CHARS = 14;

export default defineComponent({
  name: "MetricCard",
  components: {
    MetricCardChart,
    ODataAge,
    ODataAgeFailedReserve,
    PanelChartPlaceholder,
    OButton,
    OIcon,
    OEmptyState,
    LoadingProgress,
    PanelBar,
    OTag,
    OTooltip,
    OTruncatedText,
    ExemplarToggle,
  },
  props: {
    card: { type: Object as PropType<MetricCardModel>, required: true },
    preview: {
      type: Object as PropType<CardPreview | undefined>,
      default: undefined,
    },
    queries: { type: Array as PropType<any[]>, default: () => [] },
    /** Position in the FULL filtered+sorted set, so colours are scroll-stable. */
    index: { type: Number, required: true },
    /** The queried window (µs). Handed to the chart so its axis says the truth. */
    timeRange: {
      type: Object as PropType<{ start_time: number; end_time: number }>,
      default: null,
    },
    exemplarsEligible: { type: Boolean, default: false },
    exemplarsOn: { type: Boolean, default: false },
    /** A heatmap card that draws its percentiles variant while exemplars are on. */
    exemplarsSwapsVariant: { type: Boolean, default: false },
    exemplars: {
      type: Object as PropType<InjectedExemplars | undefined>,
      default: undefined,
    },
  },
  emits: [
    "toggle-exemplars",
    "retry-exemplars",
    "open-detail",
    "visible",
    "hidden",
    // `refresh`, not `retry`: both the header button and the no-data card's
    // retry button emit `refresh` (the parent listens for `@refresh` and calls
    // `grid.refreshCard`). Declare it here — an undeclared emit falls through to
    // $attrs and binds to the root ELEMENT as a DOM listener, so a handler can
    // silently never fire when the event name matches a DOM event.
    "refresh",
    // A drag-select on the card's chart, as `{start, end}` epoch ms. Forwarded
    // straight from MetricCardChart — the card takes no action of its own,
    // because a zoom re-ranges the WHOLE grid (every card shares one window),
    // which only the explorer can do.
    "zoom",
  ],
  setup(props, { emit }) {
    const { t } = useI18nTyped();
    const root = ref<HTMLElement | null>(null);
    const { isDark } = useTheme();

    const color = computed(() => cardColorForIndex(props.index, isDark.value));
    const chartQueries = computed(() => withSourceStreams(props.queries, props.card.name));
    // Kept for the card's aria label; the VISIBLE badge renders through the
    // registry's metricType group, which owns the label and colour.
    const badgeLabel = computed(() =>
      t(BADGE_LABEL_KEYS[props.card.typeFilterBucket] ?? "metrics.badge.other"),
    );

    const o2Unit = computed(() => toO2Unit(props.preview?.unit ?? props.card.unit));
    const bucketO2Unit = computed(() =>
      props.preview?.bucketUnit
        ? toO2Unit(props.preview.bucketUnit)
        : { unit: null, unitCustom: null },
    );
    const unitLabel = computed(() => UNIT_LABELS[props.preview?.unit ?? props.card.unit] ?? "");

    /**
     * The header's at-rest info: "sum(rate) · c/s" — the function actually in
     * effect (so a ⚙ override is visible on the card rather than silently
     * identical to the default), then the unit.
     */
    const titleParts = computed(() => {
      const name = props.card.name;
      if (name.length <= TITLE_TAIL_CHARS * 2) return { head: name, tail: "" };
      // The tail starts at its word's underscore, so every cut reads "…_seconds_bucket".
      const at =
        name[name.length - TITLE_TAIL_CHARS - 1] === "_"
          ? -TITLE_TAIL_CHARS - 1
          : -TITLE_TAIL_CHARS;
      return { head: name.slice(0, at), tail: name.slice(at) };
    });

    const titleHead = ref<HTMLElement | null>(null);
    const headerCluster = ref<HTMLElement | null>(null);
    // The title's room changes with the card's width and with what the right-hand cluster shows.
    const { shown: titleHeadShown, cut: titleCut } = useMiddleCut(
      () => titleParts.value.head,
      titleHead,
      () => [root.value, headerCluster.value],
    );

    const restInfo = computed(() => {
      const fn = props.preview?.footerLabel || props.card.footerLabel;
      return [fn, unitLabel.value].filter(Boolean).join(" · ");
    });

    /**
     * The failure, in full: the message, then the backend's internal cause and
     * the trace id.
     *
     * The last two are noise to someone reading a chart and the first two things
     * asked for when they report the failure, so they go below the message
     * rather than into it. One preformatted string rather than a rich slot —
     * OTooltip renders its content in a portal that only mounts while open, so a
     * slot's contents cannot be asserted in a test.
     */
    const errorTooltip = computed(() => {
      const preview = props.preview;
      if (!preview?.error) return "";
      return [
        preview.error,
        preview.errorDetail,
        preview.errorTraceId ? t("metrics.metricCard.traceId", { id: preview.errorTraceId }) : "",
      ]
        .filter(Boolean)
        .join("\n");
    });

    /** As above, but a stale card still shows its old chart, so it says so. */
    const staleTooltip = computed(() => {
      const failure = errorTooltip.value;
      const preamble = t("metrics.explorer.card.stalePreamble");
      const body = failure ? `${preamble}\n\n${failure}` : preamble;
      return `${body}\n\n${t("metrics.explorer.card.staleClickToCopy")}`;
    });
    /** The header marker already says the refresh failed, so its tooltip adds only the error and how to copy it. */
    const staleDetail = computed(() =>
      [errorTooltip.value, t("metrics.explorer.card.staleClickToCopy")]
        .filter(Boolean)
        .join("\n\n"),
    );

    /**
     * The failure as something you can paste into a bug report.
     *
     * A tooltip cannot be selected — it closes the moment the pointer leaves the
     * icon — so reading the trace id off one and retyping it is the worst part
     * of reporting a broken panel. The query goes in too: the user never typed
     * it, so the card is the only thing that knows what actually ran.
     */
    const errorReport = computed(() => {
      const preview = props.preview;
      if (!preview?.error) return "";
      return [
        t("metrics.metricCard.metricLabel", { name: props.card.name }),
        ...(preview.errorQueries?.length
          ? [
              t("metrics.metricCard.queryLabel", {
                query: preview.errorQueries.join("\n       "),
              }),
            ]
          : []),
        t("metrics.metricCard.errorLabel", { error: preview.error }),
        preview.errorDetail
          ? t("metrics.metricCard.causeLabel", { cause: preview.errorDetail })
          : "",
        preview.errorTraceId ? t("metrics.metricCard.traceId", { id: preview.errorTraceId }) : "",
      ]
        .filter(Boolean)
        .join("\n");
    });

    const copyErrorReport = () =>
      copyToClipboard(errorReport.value, t, {
        successMessage: t("metrics.explorer.card.errorCopied"),
      });

    /**
     * A CONVERSION failure from the chart child. The preview itself is "done"
     * (the query succeeded), so none of the preview error branches show it —
     * this is its only surface. Cleared whenever new results arrive, and by
     * the tile's own Retry.
     */
    const renderError = ref("");
    const failedMarker = computed(() => !!props.preview?.stale && !!props.preview.failedAt);
    watch(
      () => props.preview?.results,
      () => {
        renderError.value = "";
      },
    );
    const onRetryRender = () => {
      renderError.value = "";
      emit("refresh", props.card);
    };

    /**
     * The card stays visible in the grid even with no data, so users still learn
     * the metric exists.
     */
    const isEmpty = computed(() => {
      const preview = props.preview;
      if (!preview) return false;
      // A reload keeps the answer on screen, so a kept answer with no samples is never drawn as a chart with no line.
      const kept = preview.status === "loading" && preview.results.length > 0;
      if (preview.status !== "done" && !kept) return false;
      return !preview.results.some(hasSamples);
    });

    /**
     * Empty, but only because `rate()` had too few samples to work with — the
     * metric itself carries data in this window (the grid probed for it). A
     * strictly narrower case than `isEmpty`, and the template tests it first.
     */
    const isSparse = computed(() => !!props.preview?.sparse && isEmpty.value);

    const showsChart = computed(() => {
      const preview = props.preview;
      if (props.card.unsupported || !preview?.results?.length) return false;
      if (preview.status === "unavailable" || preview.status === "error") return false;
      return !isEmpty.value && !renderError.value;
    });
    // "Updated" stays invisible, not absent, until the first frame: no claim over a blank body (M-4), and its width is held.
    const chartPainted = ref(false);
    watch(showsChart, (shown) => {
      if (!shown) chartPainted.value = false;
    });
    const ageShown = computed(() => !showsChart.value || chartPainted.value);

    /**
     * The window the chart's x-axis is drawn against: the one this data was
     * FETCHED for, falling back to the selected one.
     *
     * They are the same thing on the live path. They diverge only for a card
     * painted from the persisted cache, and there the selected window is a lie:
     * a relative range ("Past 15 Minutes") re-resolves against `now` on every
     * mount, so `timeRange` marches forward with the wall clock while the cached
     * points stay where they were. Pinning to it drew an axis of 10:15-10:30 over
     * data from 09:40 — the chart appeared to drift on its own.
     *
     * Dashboards never hit this because their pin is streaming-only (it is gated
     * on `loading`, which a cache paint leaves false), so a cached panel just
     * auto-ranges onto its own data. A card pins deliberately — it has to, since
     * one sparse series would otherwise invent a two-day axis — so it must pin to
     * the window that is actually true of the data.
     */
    const dataTimeRange = computed(() => props.preview?.cachedTimeRange ?? props.timeRange);

    // Only a different window dims; a same-window refresh swaps in place (ruling 10).
    const windowStale = computed(
      () => props.preview?.status === "loading" && !!props.preview.windowStale,
    );
    const windowDimmed = useDelayedFlag(() => windowStale.value, STALE_DIM_DELAY_MS);

    // Lazy queries: only cards in (or within one viewport of) the scroll window
    // fetch anything.
    let observer: IntersectionObserver | null = null;
    onMounted(() => {
      if (!root.value || typeof IntersectionObserver === "undefined") {
        emit("visible", props.card);
        return;
      }
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            emit(entry.isIntersecting ? "visible" : "hidden", props.card);
          }
        },
        // eslint-disable-next-line local/no-hardcoded-px -- IntersectionObserver rootMargin parses px/% only — a rem value throws SyntaxError
        { rootMargin: "100% 0px" },
      );
      observer.observe(root.value);
    });

    onBeforeUnmount(() => {
      observer?.disconnect();
      observer = null;
      // The virtualizer unmounts rows as they scroll out, and an IntersectionObserver
      // fires no final event on disconnect. Without this the parent would keep the
      // card in its on-screen set forever and re-query it on every refresh.
      emit("hidden", props.card);
    });

    return {
      raw,
      t,
      root,
      color,
      chartQueries,
      badgeLabel,
      o2Unit,
      bucketO2Unit,
      restInfo,
      titleParts,
      titleHead,
      headerCluster,
      titleHeadShown,
      titleCut,
      errorTooltip,
      staleTooltip,
      staleDetail,
      errorReport,
      copyErrorReport,
      isEmpty,
      showsChart,
      chartPainted,
      ageShown,
      failedMarker,
      isSparse,
      dataTimeRange,
      windowStale,
      windowDimmed,
      STALE_DIM,
      renderError,
      onRetryRender,
    };
  },
});
</script>
