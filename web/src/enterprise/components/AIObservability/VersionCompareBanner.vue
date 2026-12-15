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
<!--
  VersionCompareBanner — the "honesty" guardrail banner for version compare.
  Renders one of two mutually-exclusive warnings (or nothing when the compare
  is clean):
    1. small-sample — !enoughSample. Takes precedence over the overlap warning
       when both trip, since a too-small sample makes any read unreliable
       regardless of timing overlap.
    2. overlap — disjoint ("ran at different times") or partial ("partially
       concurrent"). Concurrent overlap renders nothing (the comparison is
       trustworthy on timing).
  Renders empty when enoughSample is true AND overlap is "concurrent".
-->
<template>
  <OTooltip v-if="warning" :content="warning.full">
    <span
      class="text-status-warning-text inline-flex cursor-help items-center gap-1 text-sm"
      :data-test="warning.test"
    >
      <OIcon name="warning" size="sm" />
      {{ warning.short }}
    </span>
  </OTooltip>
</template>

<script setup lang="ts">
import { useI18nTyped } from "@/types/i18n";
import { computed } from "vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { OverlapState } from "@/plugins/traces/versionCompare/windows";

const props = defineProps<{
  overlap: OverlapState;
  enoughSample: boolean;
  nA: number;
  nB: number;
}>();

const { t } = useI18nTyped();

const warning = computed(() => {
  if (!props.enoughSample) {
    return {
      test: "version-compare-banner-small-sample",
      short: t("aiObservability.versionCompare.banner.smallSampleShort"),
      full: t("aiObservability.versionCompare.banner.smallSample", { nA: props.nA, nB: props.nB }),
    };
  }
  if (props.overlap === "disjoint") {
    return {
      test: "version-compare-banner-overlap-disjoint",
      short: t("aiObservability.versionCompare.banner.disjointShort"),
      full: t("aiObservability.versionCompare.banner.disjoint"),
    };
  }
  if (props.overlap === "partial") {
    return {
      test: "version-compare-banner-overlap-partial",
      short: t("aiObservability.versionCompare.banner.partialShort"),
      full: t("aiObservability.versionCompare.banner.partial"),
    };
  }
  return null;
});
</script>
