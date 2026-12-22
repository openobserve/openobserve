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
  <section class="flex flex-col gap-2" data-test="telemetry-advisor-merge-drops">
    <AdvisorSectionTitle>{{ t("telemetryAdvisor.effect.drops.title") }}</AdvisorSectionTitle>
    <OSkeleton v-if="drops.state === 'loading'" class="rounded-default h-16 w-full" />
    <OBanner
      v-else-if="drops.state === 'failed'"
      variant="error"
      dense
      data-test="telemetry-advisor-merge-drops-failed"
    >
      {{ t("telemetryAdvisor.effect.drops.failed", { error: raw(drops.error) }) }}
    </OBanner>
    <OBanner
      v-else-if="drops.state === 'cut_short'"
      variant="info"
      dense
      data-test="telemetry-advisor-merge-drops-cut-short"
    >
      {{ t("telemetryAdvisor.effect.drops.cutShort") }}
    </OBanner>
    <OBanner
      v-else-if="drops.state === 'no_points'"
      variant="info"
      dense
      data-test="telemetry-advisor-merge-drops-no-points"
    >
      {{ t("telemetryAdvisor.effect.drops.noPoints") }}
    </OBanner>
    <OBanner
      v-else-if="drops.state === 'not_readable'"
      variant="info"
      dense
      data-test="telemetry-advisor-merge-drops-not-readable"
    >
      {{
        t("telemetryAdvisor.effect.drops.notReadable", { streams: raw(drops.streams.join(", ")) })
      }}
    </OBanner>
    <template v-else-if="drops.state === 'not_sent'">
      <OBanner variant="info" dense data-test="telemetry-advisor-merge-drops-not-sent">
        {{ t(`telemetryAdvisor.effect.drops.notSent.${byFleet ? "fleet" : "collector_manual"}`) }}
      </OBanner>
      <OCodeBlock
        v-if="!byFleet"
        :code="telemetryYaml(org)"
        lang="yaml"
        padded
        class="my-0!"
        copyable
        data-test="telemetry-advisor-merge-drops-yaml"
      />
    </template>
    <template v-else>
      <OBanner
        :variant="drops.count.dropped ? 'warning' : 'success'"
        dense
        data-test="telemetry-advisor-merge-drops-result"
      >
        {{
          drops.count.dropped
            ? t("telemetryAdvisor.effect.drops.lost")
            : t("telemetryAdvisor.effect.drops.none")
        }}
      </OBanner>
      <ul
        v-if="drops.count.reasons.length"
        class="flex list-disc flex-col gap-1 ps-5 text-sm"
        data-test="telemetry-advisor-merge-drops-reasons"
      >
        <li v-for="reason in drops.count.reasons" :key="reason.error">{{ reasonLine(reason) }}</li>
      </ul>
      <OBanner
        v-if="drops.count.collectors > 1"
        variant="warning"
        dense
        data-test="telemetry-advisor-merge-drops-collectors"
      >
        {{
          t("telemetryAdvisor.effect.drops.collectors", {
            count: raw(formatCount(drops.count.collectors)),
          })
        }}
      </OBanner>
      <OText
        v-if="drops.count.restarts"
        variant="body"
        as="p"
        data-test="telemetry-advisor-merge-drops-restarts"
        >{{
          t(
            "telemetryAdvisor.effect.drops.restarts",
            { count: raw(formatCount(drops.count.restarts)), time: time(drops.count.lastStart) },
            drops.count.restarts,
          )
        }}</OText
      >
      <OText variant="meta" as="p" data-test="telemetry-advisor-merge-drops-scope">{{
        t(
          "telemetryAdvisor.effect.drops.scope",
          { count: raw(formatCount(drops.count.merges)) },
          drops.count.merges,
        )
      }}</OText>
      <OText variant="meta" as="p" data-test="telemetry-advisor-merge-drops-seen">{{
        t("telemetryAdvisor.effect.drops.seen", { time: time(drops.count.seen) })
      }}</OText>
    </template>
  </section>
</template>

<script setup lang="ts">
import OText from "@/lib/core/Typography/OText.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatCount, formatOrgTime } from "@/utils/formatters";
import AdvisorSectionTitle from "./AdvisorSectionTitle.vue";
import { telemetryYaml, type DropReason, type MergeDrops } from "./mergeDrops";

defineProps<{ drops: MergeDrops; byFleet: boolean; org: string }>();

const { t } = useI18nTyped();
const time = (micros: number) => raw(formatOrgTime(micros / 1000));

const reasonLine = ({ error, points }: DropReason) => {
  const count = raw(formatCount(points));
  switch (error) {
    case "delta.ErrOutOfOrder":
      return t("telemetryAdvisor.effect.drops.reason.late", { count }, points);
    case "delta.ErrOlderStart":
      return t("telemetryAdvisor.effect.drops.reason.olderStart", { count }, points);
    default:
      return t("telemetryAdvisor.effect.drops.reason.other", { count, error: raw(error) });
  }
};
</script>
