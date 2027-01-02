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

<!-- The incident page's verdict of a graded run: the answer, four facts, then where to look further. -->
<template>
  <div class="flex flex-col gap-3">
    <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
      <RcaPill data-test="rca-verdict-state" :tone="outcomePill.tone" :icon="outcomePill.icon">
        {{ t(outcomePill.key) }}
      </RcaPill>
      <RcaConfidenceBand :band="card.band" :breakdown="card.confidence ?? null" />
      <OButton
        v-if="openFindings.length > 0"
        data-test="rca-verdict-open-finding"
        variant="ghost-warning"
        size="xs"
        icon-left="warning-amber"
        @click="$emit('open-hypothesis', openFindings[0].id)"
        >{{ openFindingsLabel
        }}<OTooltip :content="t('alerts.incidents.rcaLight.openFindingsHint')"
      /></OButton>
      <OButton
        v-if="unverifiedLabel"
        data-test="rca-verdict-unverified-count"
        variant="ghost-warning"
        size="xs"
        @click="$emit('show-unverified')"
      >
        {{ unverifiedLabel }}
      </OButton>
      <span
        v-if="runSpan"
        data-test="rca-verdict-run-span"
        class="text-text-secondary ms-auto text-xs tabular-nums"
        >{{ runSpan }}</span
      >
    </div>

    <RcaVerdictHeadline :text="headline" large />
    <p
      v-if="card.impact?.summary"
      data-test="rca-verdict-impact"
      class="text-text-body m-0 max-w-225 text-sm [text-wrap:pretty]"
    >
      <RcaInlineText :text="card.impact.summary" />
    </p>

    <div
      data-test="rca-verdict-facts"
      class="rounded-default border-border-default bg-border-default flex flex-wrap gap-px overflow-hidden border"
    >
      <RcaFactTile
        data-test="rca-fact-impact"
        class="basis-72"
        icon="deployed-code"
        tone="success"
        :label="t('alerts.incidents.v8.overview.facts.affected')"
      >
        <template v-if="impactDetails.length > 0" #info>
          <RcaImpactInfo :details="impactDetails" />
        </template>
        <OButton
          v-if="serviceMap && impact.kind === 'services'"
          data-test="rca-fact-open-service-map"
          variant="link"
          class="h-auto justify-start p-0 text-start text-sm font-semibold wrap-anywhere whitespace-normal!"
          @click="$emit('jump', 'service-map')"
        >
          {{ impactText }}
        </OButton>
        <RcaInlineText v-else :text="impactText" />
        <template #detail>
          <span v-if="dimensions.length > 0" class="flex flex-wrap gap-1 py-1">
            <ODimensionChip
              v-for="dim in dimensions"
              :key="dim.key"
              :dim-key="dim.key"
              :key-label="dim.label"
              :value="dim.value"
            />
          </span>
          {{ peakText }}
        </template>
      </RcaFactTile>

      <RcaFactTile
        data-test="rca-fact-suspect"
        icon="rocket-launch"
        :tone="suspectChange ? 'orange' : 'neutral'"
        :label="t('alerts.incidents.rcaSummary.suspectChange')"
      >
        <span data-test="rca-verdict-suspect">{{
          suspectChange?.title ?? t("alerts.incidents.v8.analysis.noneNamed")
        }}</span>
        <template v-if="suspectChange" #detail>{{ suspectChange.detail }}</template>
      </RcaFactTile>

      <RcaFactTile
        v-if="alertsNow"
        data-test="rca-fact-now"
        :icon="firingNow ? 'notifications-active' : 'notifications'"
        :tone="firingNow ? 'error' : 'neutral'"
        :label="t('alerts.incidents.rcaLight.alertsNow')"
      >
        {{ nowText }}
        <template v-if="nowDetail" #detail>{{ nowDetail }}</template>
      </RcaFactTile>

      <RcaFactTile
        v-if="pageAdvice"
        data-test="rca-verdict-page"
        icon="smart-toy"
        tone="purple"
        :label="t('alerts.incidents.rcaLight.agentSuggests')"
      >
        <template v-if="pageAdvice.reason" #info>
          <RcaPageAdviceInfo :action="pageWord" :reason="pageAdvice.reason" />
        </template>
        <span data-test="rca-verdict-page-action">{{ pageWord }}</span>
        <template #detail>{{ pageHint }}</template>
      </RcaFactTile>
    </div>

    <RcaVerdictJumps
      :summary="summary"
      :firings="firingScope ? scopeText : null"
      :seen-before="seenBefore"
      @jump="$emit('jump', $event)"
    />
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { RcaRunSummary } from "@/services/incidents";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import type { RcaVerdictView } from "@/utils/incidents/rcaSummary";
import RcaConfidenceBand from "./RcaConfidenceBand.vue";
import RcaFactTile from "./RcaFactTile.vue";
import RcaImpactInfo from "./RcaImpactInfo.vue";
import RcaInlineText from "./RcaInlineText.vue";
import RcaPageAdviceInfo from "./RcaPageAdviceInfo.vue";
import RcaPill from "./RcaPill.vue";
import RcaVerdictHeadline from "./RcaVerdictHeadline.vue";
import RcaVerdictJumps from "./RcaVerdictJumps.vue";
import type { RcaAlertsNow, RcaFiringScope, RcaIncidentDimension, RcaJumpTarget } from "./rcaLight";
import { useRcaVerdictFacts } from "./useRcaVerdictFacts";

const props = withDefaults(
  defineProps<{
    /** A graded run's summary. */
    summary: RcaRunSummary;
    headline?: I18nText;
    verdictDetails?: RcaVerdictView | null;
    /** The run's report, for its Customer Impact row. */
    reportText?: string;
    firingScope?: RcaFiringScope | null;
    alertsNow?: RcaAlertsNow | null;
    /** The app's time zone. */
    timezone?: string;
    /** When the run ran and for how long. */
    runSpan?: I18nText | null;
    /** The incident's labels, beside the affected services. */
    dimensions?: RcaIncidentDimension[];
    /** The page has a Service map tab to open. */
    serviceMap?: boolean;
    seenBefore?: number | null;
  }>(),
  {
    headline: undefined,
    verdictDetails: null,
    reportText: "",
    firingScope: null,
    alertsNow: null,
    timezone: "UTC",
    runSpan: null,
    dimensions: () => [],
    serviceMap: false,
    seenBefore: null,
  },
);

defineEmits<{
  "open-hypothesis": [hypothesisId: string];
  "show-unverified": [];
  jump: [target: RcaJumpTarget];
}>();

const { t } = useI18nTyped();

const {
  card,
  outcomePill,
  openFindings,
  openFindingsLabel,
  unverifiedLabel,
  pageAdvice,
  pageWord,
  headline,
  impact,
  impactText,
  impactDetails,
  peakText,
  scopeText,
  firingNow,
  nowText,
  nowDetail,
  suspectChange,
} = useRcaVerdictFacts(props);

const pageHint = computed<I18nText>(() => {
  switch (pageAdvice.value?.action) {
    case "page":
      return t("alerts.incidents.v8.analysis.pageHint");
    case "suppress":
      return t("alerts.incidents.v8.analysis.suppressHint");
    default:
      return t("alerts.incidents.v8.analysis.downgradeHint");
  }
});
</script>
