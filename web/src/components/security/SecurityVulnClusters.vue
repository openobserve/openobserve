<!-- Copyright 2026 OpenObserve Inc.
SPDX-License-Identifier: AGPL-3.0-or-later -->

<!-- Every cluster as a chip, with its affected images where they were counted. -->
<script setup lang="ts">
import { computed, ref } from "vue";
import { useElementSize } from "@vueuse/core";
import { raw, useI18nTyped } from "@/types/i18n";
import ODimensionChip from "@/lib/core/Badge/ODimensionChip.vue";
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import { calculateWidthText } from "@/utils/dashboard/chartDimensionUtils";
import { formatEventCount } from "@/utils/formatters";
import { securityDay } from "@/utils/security/time";
import type { ClusterSeen } from "@/utils/security/vulnerabilities";

const props = defineProps<{
  clusters: ClusterSeen[];
  /** Only the chips that fit the line uncut, the rest behind "+N more". */
  oneLine?: boolean;
}>();
const { t } = useI18nTyped();
const notSeen = (since: number) =>
  t("siem.vulnerabilities.notSeenSince", { day: securityDay(since / 1000) });
const times = (images: number) => raw(`×${formatEventCount(images)}`);
const more = (n: number) => t("siem.vulnerabilities.more", { n });
const line = ref<HTMLElement | null>(null);
const { width } = useElementSize(line);
// eslint-disable-next-line local/no-hardcoded-px -- a canvas measures in px; this is the chips' text-2xs
const textWidth = (text: string) => calculateWidthText(text, "11px", "600");
/** Padding and border around a chip's text and its count, and the gap after a chip. */
const FRAME = { name: 22, count: 9, gap: 4 };
const chipWidth = (c: ClusterSeen) =>
  textWidth(c.name) + FRAME.name + (c.images ? textWidth(times(c.images)) + FRAME.count : 0);
/** Two names cut to the same start read as one cluster, so only a chip that stands alone is ever cut. */
const shown = computed(() => {
  const all = props.clusters;
  if (!props.oneLine) return all;
  let fits = 1;
  let used = 0;
  for (const [i, c] of all.entries()) {
    used += chipWidth(c);
    const left = all.length - i - 1;
    const moreWidth = left ? FRAME.gap + textWidth(more(left)) + FRAME.name : 0;
    if (used + moreWidth <= width.value) fits = i + 1;
    used += FRAME.gap;
  }
  return all.slice(0, fits);
});
const rest = computed(() => props.clusters.slice(shown.value.length));
</script>

<template>
  <span
    v-if="clusters.length"
    ref="line"
    class="flex w-full min-w-0 items-center gap-1"
    :class="oneLine ? 'flex-nowrap overflow-hidden' : 'flex-wrap'"
    data-test="security-vulnerability-clusters"
  >
    <span v-for="c in shown" :key="c.name" class="inline-flex max-w-full min-w-0">
      <ODimensionChip
        dim-key="cluster"
        hide-key
        :value="c.name"
        :qualifier="c.images ? times(c.images) : undefined"
        :variant="c.goneSince ? 'default-soft' : undefined"
        :muted="!!c.goneSince"
        :value-tooltip="!c.goneSince"
        data-test="security-vulnerability-cluster"
      />
      <OTooltip v-if="c.goneSince">
        <template #content>
          <div class="wrap-anywhere">{{ c.name }}</div>
          <div>{{ notSeen(c.goneSince) }}</div>
        </template>
      </OTooltip>
    </span>
    <OTag
      v-if="rest.length"
      type="countChip"
      value="neutral"
      class="shrink-0"
      data-test="security-vulnerability-clusters-more"
    >
      {{ more(rest.length) }}
      <OTooltip max-width="28rem">
        <template #content>
          <div class="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1">
            <template v-for="c in rest" :key="c.name">
              <span class="wrap-anywhere"
                >{{ c.name
                }}<template v-if="c.goneSince"> · {{ notSeen(c.goneSince) }}</template></span
              >
              <span class="text-right tabular-nums">{{ c.images ? times(c.images) : "" }}</span>
            </template>
          </div>
        </template>
      </OTooltip>
    </OTag>
  </span>
  <span v-else class="text-text-secondary">—</span>
</template>
