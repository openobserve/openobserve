<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- Why entity risk raised this case: each notable's rules and the firings that added the points. -->
<script setup lang="ts">
import { computed } from "vue";
import { raw, useI18nTyped } from "@/types/i18n";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import type { TimelineEntry } from "@/utils/security/cases";
import {
  formatRiskScore,
  reasonLabel,
  riskVariant,
  ruleText,
  tacticLabel,
} from "@/utils/security/risk";

const props = defineProps<{
  /** The case timeline, newest first; only its risk notables are read. */
  entries: TimelineEntry[];
}>();

const { t } = useI18nTyped();

const notables = computed(() =>
  props.entries.flatMap((e) =>
    e.risk
      ? [
          {
            at: e.timestamp,
            notable: e.risk,
            contributions: [...e.risk.contributions].sort((a, b) => b.at - a.at),
          },
        ]
      : [],
  ),
);
</script>

<template>
  <section
    v-if="notables.length"
    class="flex flex-col gap-2"
    data-test="security-case-risk-reasons"
  >
    <h3 class="text-text-secondary text-xs font-semibold">
      {{ t("siem.risk.reasons.title") }}
    </h3>
    <div
      v-for="(n, i) in notables"
      :key="`${n.at}-${i}`"
      class="border-border-default rounded-surface overflow-hidden border"
      :data-test="`security-case-risk-notable-${i}`"
    >
      <div class="flex flex-col gap-1 px-3 py-2">
        <div class="flex items-center gap-2">
          <OIcon name="trending-up" size="sm" class="text-text-secondary shrink-0" />
          <OTruncatedText class="text-text-heading min-w-0 flex-1 text-sm font-medium">{{
            t("siem.risk.reasons.entity", { entity: n.notable.entity })
          }}</OTruncatedText>
          <OTag :variant="riskVariant(n.notable.score)" size="xs">{{
            t("siem.risk.reasons.score", { score: formatRiskScore(n.notable.score) })
          }}</OTag>
          <OTimeCell :value="n.at" unit="us" />
        </div>
        <ul class="text-text-secondary flex flex-col gap-0.5 text-xs">
          <li
            v-for="hit in n.notable.rules"
            :key="hit.rule"
            :data-test="`security-case-risk-rule-${hit.rule}`"
          >
            {{ ruleText(t, hit) }}
          </li>
        </ul>
      </div>
      <div
        v-for="c in n.contributions"
        :key="`${c.alert_id}-${c.at}`"
        class="border-border-subtle flex items-center gap-2 border-t px-3 py-2"
        data-test="security-case-risk-contribution"
      >
        <OTag variant="default-soft" size="xs" class="shrink-0 tabular-nums">{{
          t("siem.risk.points", { n: c.points })
        }}</OTag>
        <div class="flex min-w-0 flex-1 flex-col">
          <OTruncatedText class="text-text-heading text-sm">{{
            c.rule || c.alert_name
          }}</OTruncatedText>
          <OTruncatedText class="text-text-secondary text-xs">
            {{
              [
                c.source ? raw(c.source) : "",
                ...(c.tactics ?? []).map((x) => tacticLabel(t, x)),
                ...(c.reasons ?? []).map((x) => reasonLabel(t, x)),
              ]
                .filter(Boolean)
                .join(" · ")
            }}
          </OTruncatedText>
        </div>
        <OTimeCell :value="c.at" unit="us" class="shrink-0" />
      </div>
    </div>
  </section>
</template>
