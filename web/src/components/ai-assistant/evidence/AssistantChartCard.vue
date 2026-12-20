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
    v-if="chart"
    role="group"
    :aria-label="groupName"
    class="rounded-surface border-border-default bg-surface-base flex min-w-0 flex-col overflow-hidden border"
    data-test="assistant-chart-card"
  >
    <PanelBar class="gap-2">
      <OIcon :name="assistantGlyph.chart" size="sm" class="text-text-secondary shrink-0" />
      <OTruncatedText v-if="title" class="min-w-0" data-test="assistant-chart-title">{{
        title
      }}</OTruncatedText>
      <OText variant="meta" nowrap class="font-normal" data-test="assistant-chart-meta">{{
        metaLine
      }}</OText>
    </PanelBar>
    <div class="h-52 min-w-0" data-test="assistant-chart-plot">
      <PanelSchemaRenderer
        v-if="panelSchema && injectedData"
        :panel-schema="panelSchema"
        :selected-time-obj="NO_TIME"
        :variables-data="NO_VARIABLES"
        :injected-promql-data="injectedData"
        :allow-drilldown="false"
        :allow-point-explore="false"
        :allow-annotations-add="false"
        :allow-annotations-a-p-i="false"
        :allow-alert-creation="false"
      />
    </div>
    <ul class="sr-only" data-test="assistant-chart-summary">
      <li v-for="entry in summary" :key="entry.label">
        {{ raw(`${entry.label}: ${entry.value}`) }}
      </li>
    </ul>
    <div
      v-if="query"
      class="border-border-subtle bg-surface-subtle flex min-w-0 items-center gap-2 border-t py-1.5 ps-3 pe-1.5"
      data-test="assistant-chart-foot"
    >
      <OText variant="meta" nowrap>{{ languageLabel(query.language) }}</OText>
      <OCode class="min-w-0 flex-1">
        <OTruncatedText class="min-w-0" :tooltip="false">{{ raw(query.text) }}</OTruncatedText>
      </OCode>
      <AssistantIconButton
        :label="t('assistant.chart.copyQuery')"
        :icon="assistantGlyph.copy"
        data-test="assistant-chart-copy"
        @click="copyQuery"
      />
      <ODropdown v-if="live" align="end" side="top" privacy="mask">
        <template #trigger>
          <AssistantIconButton
            :label="t('assistant.query.more')"
            :icon="assistantGlyph.more"
            data-test="assistant-chart-more"
          />
        </template>
        <ODropdownItem
          :icon-left="assistantGlyph.chipPanel"
          data-test="assistant-chart-add-dashboard"
          @select="draft('add_to_dashboard_draft')"
        >
          {{ t("assistant.chart.addToDashboard") }}
        </ODropdownItem>
        <ODropdownItem
          :icon-left="assistantGlyph.chipAlert"
          data-test="assistant-chart-create-alert"
          @select="draft('create_alert_draft')"
        >
          {{ t("assistant.chart.createAlert") }}
        </ODropdownItem>
        <ODropdownItem
          :icon-left="assistantGlyph.copy"
          data-test="assistant-chart-copy-query"
          @select="copyQuery"
        >
          {{ t("assistant.chart.copyQuery") }}
        </ODropdownItem>
      </ODropdown>
      <OButton
        v-if="live"
        variant="outline"
        size="sm"
        :icon-left="assistantGlyph.newTab"
        class="shrink-0 max-md:min-h-11"
        data-test="assistant-chart-open"
        @click="openInExplorer"
      >
        {{ openLabel }}
      </OButton>
    </div>
  </div>
  <OButton
    v-else-if="query && live"
    variant="outline"
    size="sm"
    class="self-start max-md:min-h-11"
    :icon-left="assistantGlyph.newTab"
    data-test="assistant-chart-show"
    @click="openInExplorer"
  >
    {{ openLabel }}
  </OButton>
</template>

<script lang="ts">
import type { QueryRef, Sid } from "@/composables/assistant/pure";

import type { ChartSeries } from "./chartSeries";

export interface AssistantChartCardProps {
  /** The turn's series; null on a reloaded turn, where the server kept none and the card offers only Open in. */
  chart: ChartSeries | null;
  /** The query that drew it, for the foot and its actions. */
  query: QueryRef | null;
  sid?: Sid | null;
  turnId?: string;
  readonly?: boolean;
}
</script>

<script setup lang="ts">
import { computed, defineAsyncComponent, inject } from "vue";
import { useStore } from "vuex";

import AssistantIconButton from "@/components/ai-assistant/common/AssistantIconButton.vue";
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import PanelBar from "@/components/common/PanelBar.vue";
import { assistantEvidenceHostKey, type AssistantAction } from "@/composables/assistant/pure";
import OButton from "@/lib/core/Button/OButton.vue";
import OCode from "@/lib/core/Code/OCode.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import ODropdown from "@/lib/overlay/Dropdown/ODropdown.vue";
import ODropdownItem from "@/lib/overlay/Dropdown/ODropdownItem.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { explorerOf } from "@/utils/assistant/explorerRoutes";
import { copyToClipboard } from "@/utils/clipboard";

import { chartInjectedData, chartPanelSchema, chartSummary } from "./chartPanelSchema";
import { metricOf, promqlMetric } from "./chartSeries";
import { explorerLabel, languageLabel, rangeText } from "./evidenceText";

// ECharts must stay out of the entry bundle, which reaches the assistant shell.
const PanelSchemaRenderer = defineAsyncComponent(
  () => import("@/components/dashboards/PanelSchemaRenderer.vue"),
);

const NO_TIME = { start_time: null, end_time: null };
const NO_VARIABLES = {};

const props = withDefaults(defineProps<AssistantChartCardProps>(), {
  sid: null,
  turnId: undefined,
  readonly: false,
});

const { t } = useI18nTyped();
const store = useStore();
const evidence = props.readonly ? null : inject(assistantEvidenceHostKey, null);

const live = computed(() => !!evidence && !!props.sid && !!props.query);
const explorer = computed(() => (props.query ? explorerOf(props.query) : "logs"));
const openLabel = computed(() =>
  t("assistant.query.open", { explorer: explorerLabel(explorer.value, t) }),
);
const title = computed<I18nText | null>(() => {
  const query = props.query;
  const name =
    query?.stream ??
    (props.chart ? metricOf(props.chart) : null) ??
    (query?.language === "promql" ? promqlMetric(query.text) : null);
  return name ? raw(name) : null;
});
const count = computed(() => props.chart?.series.length ?? 0);
const metaLine = computed<I18nText>(() => {
  const series = t("assistant.chart.seriesCount", { count: count.value }, count.value);
  const { from, to } = props.query ?? {};
  return from && to
    ? t("assistant.chart.meta", { range: rangeText({ from, to }), series })
    : series;
});
const groupName = computed<I18nText>(() =>
  title.value
    ? t("assistant.chart.name", { title: title.value, series: metaLine.value })
    : metaLine.value,
);

const panelSchema = computed(() => {
  // The series colours are resolved palette tokens, so a theme flip must rebuild them.
  void store?.state?.theme;
  return props.chart ? chartPanelSchema(props.chart, groupName.value) : null;
});
const summary = computed(() => (props.chart ? chartSummary(props.chart) : []));
const injectedData = computed(() =>
  props.chart ? chartInjectedData(props.chart, props.query) : null,
);

function dispatch(action: AssistantAction) {
  if (!props.sid || !evidence) return Promise.resolve({ ok: false as const });
  return evidence.dispatch(props.sid, action);
}

// Metrics runs a linked query on arrival; Logs and Traces load it and wait for the reader.
function openInExplorer(): void {
  if (!props.query) return;
  void dispatch({ kind: "open_in_explorer", query: props.query, explorer: explorer.value });
}

function draft(kind: "add_to_dashboard_draft" | "create_alert_draft"): void {
  if (!props.query) return;
  void dispatch({ kind, query: props.query, ...(props.turnId && { turnId: props.turnId }) });
}

async function copyQuery(): Promise<void> {
  if (!props.query) return;
  if (!props.sid || !evidence) {
    await copyToClipboard(props.query.text, t, { successMessage: t("assistant.evidence.copied") });
    return;
  }
  const result = await dispatch({ kind: "copy", text: props.query.text, what: "query" });
  evidence.announce(
    props.sid,
    result.ok ? t("assistant.evidence.copied") : t("assistant.client.copyManually"),
  );
}
</script>
