<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- One entity's stored risk and the detection firings that added it, newest first. -->
<script setup lang="ts">
import { computed } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped } from "@/types/i18n";
import OTag from "@/lib/core/Badge/OTag.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { entityRiskQuery } from "@/services/securityRisk.queries";
import type { EntityKind } from "@/utils/security/streamPlan";
import { formatRiskScore, reasonLabel, riskVariant, tacticLabel } from "@/utils/security/risk";

const props = defineProps<{
  org: string;
  kind: EntityKind;
  /** The entity as the table shows it; the server resolves its stored identity. */
  value: string;
}>();

const { t } = useI18nTyped();

/** Days of contributions the drawer reads; the tactic rule looks back as far. */
const DAYS = 7;

const query = useQuery(() => ({
  ...entityRiskQuery(props.org, props.kind, props.value, DAYS),
  enabled: !!props.org && !!props.value,
}));
const answer = computed(() => query.data.value ?? null);
const risk = computed(() => answer.value?.risk ?? null);
const failure = computed(() => {
  const e = query.error.value as any;
  return e ? raw(e?.response?.data?.message) || t("siem.risk.history.error") : "";
});
const list = (value: string | undefined) =>
  String(value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
const rows = computed(() =>
  (answer.value?.history ?? []).map((h, i) => ({
    key: `${h.alert_id ?? ""}-${h._timestamp}-${i}`,
    at: h._timestamp,
    points: Number(h.points) || 0,
    rule: h.rule || h.alert_name || "",
    notable: h.notable === true,
    meta: [
      h.source ? raw(h.source) : "",
      ...list(h.tactics).map((x) => tacticLabel(t, x)),
      ...list(h.reasons).map((x) => reasonLabel(t, x)),
    ]
      .filter(Boolean)
      .join(" · "),
  })),
);
</script>

<template>
  <div class="flex flex-col gap-3" data-test="security-entity-risk-history">
    <div v-if="query.isPending.value" class="flex justify-center py-8"><OSpinner size="sm" /></div>
    <OBanner
      v-else-if="failure"
      variant="error-soft"
      icon="error-outline"
      dense
      data-test="security-entity-risk-history-error"
      >{{ failure }}</OBanner
    >
    <template v-else>
      <div
        class="border-border-default rounded-surface flex flex-wrap items-center gap-2 border px-3 py-2"
        data-test="security-entity-risk-summary"
      >
        <OTag :variant="riskVariant(risk?.score ?? 0)" size="sm">{{
          t("siem.risk.reasons.score", { score: formatRiskScore(risk?.score ?? 0) })
        }}</OTag>
        <span class="text-text-secondary text-xs">{{
          t("siem.risk.history.window", {
            points: risk?.windowPoints ?? 0,
            tactics: risk?.tactics.length ?? 0,
            sources: risk?.sources.length ?? 0,
          })
        }}</span>
        <span v-if="risk?.lastNotableAt" class="text-text-secondary flex items-center gap-1 text-xs"
          >{{ t("siem.risk.history.lastNotable") }}
          <OTimeCell :value="risk.lastNotableAt" unit="us"
        /></span>
      </div>
      <OBanner
        v-if="answer?.partial"
        variant="warning"
        icon="warning-amber"
        dense
        data-test="security-entity-risk-history-partial"
        >{{ t("siem.risk.history.partial") }}</OBanner
      >
      <div
        v-if="rows.length"
        class="border-border-default rounded-surface overflow-hidden border"
        data-test="security-entity-risk-history-list"
      >
        <div
          v-for="r in rows"
          :key="r.key"
          class="border-border-subtle flex items-center gap-2 border-b px-3 py-2 last:border-b-0"
          data-test="security-entity-risk-contribution"
        >
          <OTag variant="default-soft" size="xs" class="shrink-0 tabular-nums">{{
            t("siem.risk.points", { n: r.points })
          }}</OTag>
          <div class="flex min-w-0 flex-1 flex-col">
            <OTruncatedText class="text-text-heading text-sm">{{ raw(r.rule) }}</OTruncatedText>
            <OTruncatedText v-if="r.meta" class="text-text-secondary text-xs">{{
              r.meta
            }}</OTruncatedText>
          </div>
          <OTag v-if="r.notable" variant="error-soft" size="xs" class="shrink-0">{{
            t("siem.risk.history.notable")
          }}</OTag>
          <OTimeCell :value="r.at" unit="us" class="shrink-0" />
        </div>
      </div>
      <span
        v-else
        class="text-text-secondary text-xs"
        data-test="security-entity-risk-history-empty"
        >{{ t("siem.risk.history.empty", { n: DAYS }) }}</span
      >
    </template>
  </div>
</template>
