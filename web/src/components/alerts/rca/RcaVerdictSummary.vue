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

<!-- A graded run's answer first: verdict chips, the AI sentence, then five facts. -->
<template>
  <div class="flex flex-col gap-3">
    <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
      <RcaPill data-test="rca-verdict-state" :tone="outcomePill.tone" :icon="outcomePill.icon">
        {{ t(outcomePill.key) }}
      </RcaPill>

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

      <RcaConfidenceBand :band="card.band" :breakdown="card.confidence ?? null" />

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
        v-if="pageAdvice"
        data-test="rca-verdict-page"
        class="text-text-heading inline-flex items-center gap-1.5 text-sm font-semibold"
      >
        {{ t("alerts.incidents.rcaLight.agentSuggests") }}
        <RcaPill
          data-test="rca-verdict-page-action"
          :data-tone="pageAdvice.action === 'page' ? 'warn' : 'neutral'"
          :tone="pageAdvice.action === 'page' ? 'warn' : 'neutral'"
          :icon="pageAdvice.action === 'page' ? 'notifications' : 'check'"
        >
          {{ pageWord }}
        </RcaPill>
        <RcaPageAdviceInfo
          v-if="pageAdvice.reason"
          :action="pageWord"
          :reason="pageAdvice.reason"
        />
      </span>
      <slot name="aside" />
    </div>

    <RcaVerdictHeadline :text="headline" />

    <dl
      data-test="rca-verdict-facts"
      class="m-0 grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-x-6 gap-y-3"
    >
      <div data-test="rca-fact-impact" class="min-w-0">
        <dt class="text-text-secondary flex items-center gap-1 text-xs">
          {{ t("alerts.incidents.rcaSummary.impact") }}
          <RcaImpactInfo v-if="impactDetails.length > 0" :details="impactDetails" />
        </dt>
        <OTruncatedText
          as="dd"
          :lines="3"
          data-test="rca-fact-value"
          class="text-text-heading m-0 text-sm font-semibold"
          :tooltip="false"
        >
          <RcaInlineText :text="impactText" />
        </OTruncatedText>
        <OTruncatedText :lines="3" as="span" class="text-text-secondary text-xs">
          {{ peakText }}
        </OTruncatedText>
      </div>

      <div data-test="rca-fact-incident" class="min-w-0">
        <dt class="text-text-secondary text-xs">
          {{
            subject === "case"
              ? t("alerts.incidents.rcaLight.inThisCase")
              : t("alerts.incidents.rcaLight.inThisIncident")
          }}
        </dt>
        <dd
          data-test="rca-fact-value"
          class="text-text-heading m-0 text-sm font-semibold tabular-nums"
        >
          {{ scopeText }}
        </dd>
        <span v-if="scopeSpan" class="text-text-secondary block text-xs tabular-nums">
          {{ scopeSpan }}
        </span>
      </div>

      <div v-if="subject === 'incident'" data-test="rca-fact-now" class="min-w-0">
        <dt class="text-text-secondary text-xs">{{ t("alerts.incidents.rcaLight.alertsNow") }}</dt>
        <dd
          data-test="rca-fact-value"
          class="m-0 flex items-center gap-1.5 text-sm font-semibold"
          :class="firingNow ? 'text-status-warning-text' : 'text-text-heading'"
        >
          <span
            v-if="firingNow"
            class="bg-status-warning-text size-2 shrink-0 rounded-full"
            aria-hidden="true"
          />
          {{ nowText }}
        </dd>
        <span v-if="nowDetail" class="text-text-secondary block text-xs tabular-nums">
          {{ nowDetail }}
        </span>
      </div>

      <div v-if="actions.length > 0" data-test="rca-fact-action" class="min-w-0">
        <dt class="text-text-secondary text-xs">
          {{ t("alerts.incidents.rcaLight.firstAction") }}
        </dt>
        <OTruncatedText
          as="dd"
          :lines="3"
          data-test="rca-fact-value"
          class="text-text-heading m-0 text-sm font-semibold"
        >
          {{ actions[0].title }}
        </OTruncatedText>
        <span class="text-text-secondary block text-xs">
          {{
            actions.length > 1
              ? t("alerts.incidents.rcaLight.andMoreBelow", {
                  count: formatCount(actions.length - 1),
                })
              : t("alerts.incidents.rcaLight.suggestionOnly")
          }}
        </span>
      </div>

      <div v-if="blindSpots.length > 0" data-test="rca-fact-blind" class="min-w-0">
        <dt class="text-text-secondary text-xs">{{ t("alerts.incidents.rcaLight.blindSpots") }}</dt>
        <dd data-test="rca-fact-value" class="m-0">
          <OButton
            data-test="rca-fact-blind-spots"
            variant="ghost-warning"
            size="xs"
            icon-left="visibility-off"
            @click="$emit('show-blind-spots')"
          >
            {{ formatCount(blindSpots.length) }}
          </OButton>
        </dd>
        <OTruncatedText :lines="3" as="span" class="text-text-secondary text-xs">
          {{ blindSpots[0].title }}
        </OTruncatedText>
      </div>
    </dl>
  </div>
</template>

<script setup lang="ts">
import OButton from "@/lib/core/Button/OButton.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import type { RcaRunSummary } from "@/services/incidents";
import type { RcaVerdictView } from "@/utils/incidents/rcaSummary";
import type { RcaAlertsNow, RcaFiringScope } from "./rcaLight";
import RcaConfidenceBand from "./RcaConfidenceBand.vue";
import RcaImpactInfo from "./RcaImpactInfo.vue";
import RcaInlineText from "./RcaInlineText.vue";
import RcaPageAdviceInfo from "./RcaPageAdviceInfo.vue";
import RcaPill from "./RcaPill.vue";
import RcaVerdictHeadline from "./RcaVerdictHeadline.vue";
import { useRcaVerdictFacts } from "./useRcaVerdictFacts";

const props = withDefaults(
  defineProps<{
    /** A graded run's summary. */
    summary: RcaRunSummary;
    /** The AI sentence; the card words a missing one. */
    headline?: I18nText;
    verdictDetails?: RcaVerdictView | null;
    /** The run's report, for its Customer Impact row. */
    reportText?: string;
    firingScope?: RcaFiringScope | null;
    alertsNow?: RcaAlertsNow | null;
    /** The app's time zone. */
    timezone?: string;
    /** A case has no live firing state, so its card names the case and drops "Alerts now". */
    subject?: "incident" | "case";
  }>(),
  {
    headline: undefined,
    verdictDetails: null,
    reportText: "",
    firingScope: null,
    alertsNow: null,
    timezone: "UTC",
    subject: "incident",
  },
);

defineEmits<{
  /** The open-finding chip: open that hypothesis. */
  "open-hypothesis": [hypothesisId: string];
  "show-unverified": [];
  "show-blind-spots": [];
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
  formatCount,
  impactText,
  impactDetails,
  peakText,
  scopeText,
  scopeSpan,
  firingNow,
  nowText,
  nowDetail,
  actions,
  blindSpots,
} = useRcaVerdictFacts(props);
</script>
