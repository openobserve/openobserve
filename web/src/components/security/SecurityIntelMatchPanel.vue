<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- Which threat-intel lists and feeds hold a case's, alert's or event's values right now. -->
<script setup lang="ts">
import { computed } from "vue";
import { useQuery } from "@tanstack/vue-query";
import { raw, useI18nTyped } from "@/types/i18n";
import OTag from "@/lib/core/Badge/OTag.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTimeCell from "@/lib/core/Table/cells/OTimeCell.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { intelMatchQuery } from "@/services/securityIntelMatch.queries";
import type { IntelTlp } from "@/services/securityIntelMatch";
import { intelObservables, intelObservablesLeftOut } from "@/utils/security/intelMatch";

const props = defineProps<{
  org: string;
  /** An event or firing row; its indicator-bearing columns are looked up. */
  row?: object | null;
  /** Values to look up besides the row's, such as a case's entities. */
  values?: string[];
}>();

const { t } = useI18nTyped();

const observables = computed(() => intelObservables(props.row, props.values ?? []));
const leftOut = computed(() => intelObservablesLeftOut(props.row, props.values ?? []));
const query = useQuery(() => ({
  ...intelMatchQuery(props.org, observables.value),
  enabled: !!props.org && observables.value.length > 0,
}));
const answer = computed(() => query.data.value ?? null);
const failure = computed(() => {
  const e = query.error.value as any;
  return e ? raw(e?.response?.data?.message) || t("siem.intel.match.error") : "";
});
/** A lookup that skipped values or indicators can only say nothing matched what it checked. */
const incomplete = computed(() => leftOut.value > 0 || !!answer.value?.snapshot.truncated);
const hits = computed(() =>
  [...(answer.value?.matches ?? [])].sort(
    (a, b) => b.confidence - a.confidence || a.indicator.localeCompare(b.indicator),
  ),
);

const TLP_VARIANT: Record<IntelTlp, "default-soft" | "success-soft" | "amber-soft" | "error-soft"> =
  {
    clear: "default-soft",
    green: "success-soft",
    amber: "amber-soft",
    "amber+strict": "amber-soft",
    red: "error-soft",
  };
const confidenceVariant = (n: number) =>
  n >= 75 ? "error-soft" : n >= 50 ? "amber-soft" : "default-soft";
</script>

<template>
  <section
    v-if="observables.length"
    class="flex flex-col gap-2"
    data-test="security-intel-match-panel"
  >
    <h3 class="text-text-secondary text-xs font-semibold">
      {{ t("siem.intel.match.title") }}
    </h3>
    <div v-if="query.isPending.value" class="flex justify-center py-4"><OSpinner size="sm" /></div>
    <OBanner
      v-else-if="failure"
      variant="error-soft"
      icon="error-outline"
      dense
      data-test="security-intel-match-error"
      >{{ failure }}</OBanner
    >
    <template v-else>
      <OBanner
        v-if="answer?.snapshot.truncated"
        variant="warning"
        icon="warning-amber"
        dense
        data-test="security-intel-match-truncated"
        >{{ t("siem.intel.match.truncated", { n: answer.snapshot.truncated }) }}</OBanner
      >
      <OBanner
        v-if="leftOut"
        variant="warning"
        icon="warning-amber"
        dense
        data-test="security-intel-match-left-out"
        >{{ t("siem.intel.match.leftOut", { n: leftOut }, leftOut) }}</OBanner
      >
      <p
        v-if="!hits.length"
        class="text-text-secondary text-sm"
        data-test="security-intel-match-none"
      >
        {{ incomplete ? t("siem.intel.match.noneChecked") : t("siem.intel.match.none") }}
      </p>
      <div
        v-else
        class="border-border-default rounded-surface overflow-hidden border"
        data-test="security-intel-match-hits"
      >
        <div
          v-for="(hit, i) in hits"
          :key="`${hit.source_kind}-${hit.source_id}-${hit.indicator}-${hit.value}`"
          class="flex flex-col gap-1 px-3 py-2"
          :class="i ? 'border-border-subtle border-t' : ''"
          :data-test="`security-intel-match-hit-${i}`"
        >
          <div class="flex items-center gap-2">
            <OIcon
              :name="hit.source_kind === 'feed' ? 'cloud-download' : 'list'"
              size="sm"
              class="text-text-secondary shrink-0"
            />
            <OTruncatedText class="text-text-heading min-w-0 flex-1 font-mono text-sm">{{
              raw(hit.indicator)
            }}</OTruncatedText>
            <OTag :variant="confidenceVariant(hit.confidence)" size="xs">{{
              t("siem.intel.match.confidence", { n: hit.confidence })
            }}</OTag>
            <OTag
              :variant="TLP_VARIANT[hit.tlp] ?? 'default-soft'"
              size="xs"
              :data-test="`security-intel-match-tlp-${i}`"
              >{{ t("siem.intel.match.tlp", { level: raw(hit.tlp) }) }}</OTag
            >
          </div>
          <div class="text-text-secondary flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
            <span :data-test="`security-intel-match-source-${i}`">
              {{
                hit.source_kind === "feed" ? t("siem.intel.match.feed") : t("siem.intel.match.list")
              }}
              · {{ raw(hit.source) }}
            </span>
            <span v-if="hit.value !== hit.indicator">{{
              t("siem.intel.match.seenAs", { value: raw(hit.value) })
            }}</span>
            <span v-if="hit.first_seen" class="flex items-center gap-1">
              {{ t("siem.intel.match.firstSeen") }}
              <OTimeCell :value="hit.first_seen" unit="us" />
            </span>
            <span v-if="hit.last_seen" class="flex items-center gap-1">
              {{ t("siem.intel.match.lastSeen") }}
              <OTimeCell :value="hit.last_seen" unit="us" />
            </span>
          </div>
        </div>
      </div>
    </template>
  </section>
</template>
