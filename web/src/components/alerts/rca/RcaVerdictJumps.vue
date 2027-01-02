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

<!-- What the analysis holds, as counts that scroll to each part. -->
<template>
  <nav
    v-if="jumps.length > 0"
    data-test="rca-verdict-jumps"
    :aria-label="t('alerts.incidents.v8.analysis.jumpLabel')"
    class="flex flex-wrap gap-2"
  >
    <OButton
      v-for="jump in jumps"
      :key="jump.target"
      variant="outline"
      size="sm"
      :icon-left="jump.icon"
      :data-test="`rca-jump-${jump.target}`"
      @click="$emit('jump', jump.target)"
    >
      <span :data-test="jump.target === 'firings' ? 'rca-fact-incident' : undefined">
        <span data-test="rca-fact-value">{{ jump.label }}</span>
      </span>
      <OTruncatedText
        v-if="jump.note"
        class="text-text-secondary ms-1.5 max-w-60 text-xs font-normal"
        :focusable="false"
        >{{ jump.note }}</OTruncatedText
      >
    </OButton>
  </nav>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import type { IconName } from "@/lib/core/Icon/OIcon.icons";
import { getIntlLocale } from "@/locales";
import type { RcaRunSummary } from "@/services/incidents";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import type { RcaJumpTarget } from "./rcaLight";

const props = withDefaults(
  defineProps<{
    summary: RcaRunSummary;
    /** "11 firings · 2 alerts"; null when the firings are not known. */
    firings?: I18nText | null;
    /** How many earlier incidents had the same alert; null when that is not known. */
    seenBefore?: number | null;
  }>(),
  { firings: null, seenBefore: null },
);

defineEmits<{ jump: [target: RcaJumpTarget] }>();

const { t } = useI18nTyped();

const jumps = computed(() => {
  const { evidence, hypotheses, blind_spots: spots, timeline } = props.summary;
  const counted = (value: number) => ({ count: value.toLocaleString(getIntlLocale()) });
  const decisive = evidence.filter((entry) => entry.decisive).length;
  const confirmed = hypotheses.filter((hypothesis) => hypothesis.status === "root_cause").length;
  const seen = props.seenBefore ?? 0;
  const all: {
    target: RcaJumpTarget;
    icon: IconName;
    shown: boolean;
    label: I18nText;
    note?: I18nText;
  }[] = [
    {
      target: "evidence",
      icon: "search",
      shown: evidence.length > 0,
      label: t(
        "alerts.incidents.rcaLight.evidenceCount",
        counted(evidence.length),
        evidence.length,
      ),
      note: t("alerts.incidents.v8.analysis.decisive", counted(decisive)),
    },
    {
      target: "hypotheses",
      icon: "track-changes",
      shown: hypotheses.length > 0,
      label: t(
        "alerts.incidents.v8.analysis.hypotheses",
        counted(hypotheses.length),
        hypotheses.length,
      ),
      note:
        confirmed > 0
          ? t("alerts.incidents.v8.analysis.rootCauses", counted(confirmed), confirmed)
          : undefined,
    },
    {
      target: "blind-spots",
      icon: "visibility-off",
      shown: spots.length > 0,
      label: t("alerts.incidents.v8.analysis.blindSpots", counted(spots.length), spots.length),
      note: raw(spots[0]?.title),
    },
    {
      target: "events",
      icon: "history",
      shown: timeline.length > 0,
      label: t("alerts.incidents.rcaSummary.eventCount", counted(timeline.length), timeline.length),
      note: t("alerts.incidents.rcaSummary.whatHappened"),
    },
    {
      target: "firings",
      icon: "notifications",
      shown: !!props.firings,
      label: props.firings ?? raw(""),
      note:
        seen > 0 ? t("alerts.incidents.v8.analysis.seenBefore", counted(seen), seen) : undefined,
    },
  ];
  return all.filter((jump) => jump.shown);
});
</script>
