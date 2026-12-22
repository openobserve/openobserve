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
  <section class="flex flex-col gap-3" data-test="telemetry-advisor-merge-config">
    <div class="flex items-center justify-between gap-2">
      <AdvisorSectionTitle>{{ t("telemetryAdvisor.merge.config") }}</AdvisorSectionTitle>
      <OButton
        v-if="preview && !previewQuery.isError.value"
        variant="outline"
        size="sm"
        :loading="previewQuery.isFetching.value"
        data-test="telemetry-advisor-merge-config-rerun"
        @click="rerun"
      >
        {{ t("telemetryAdvisor.rule.runAgain") }}
      </OButton>
    </div>
    <OSkeleton v-if="previewQuery.isPending.value" class="rounded-default h-32 w-full" />
    <OBanner
      v-else-if="previewQuery.isError.value"
      variant="error"
      dense
      data-test="telemetry-advisor-merge-config-error"
    >
      {{ raw(serverMessage(previewQuery.error.value) ?? "") }}
      <template #actions>
        <OButton
          variant="ghost"
          size="sm"
          :loading="previewQuery.isFetching.value"
          data-test="telemetry-advisor-merge-config-retry"
          @click="rerun"
        >
          {{ t("common.retry") }}
        </OButton>
      </template>
    </OBanner>
    <template v-else-if="preview">
      <OBanner
        v-if="preview.existing"
        variant="warning"
        dense
        data-test="telemetry-advisor-merge-config-existing"
      >
        {{
          t("telemetryAdvisor.merge.configExisting", {
            labels: raw(preview.existing.labels.join(", ")),
          })
        }}
      </OBanner>
      <OBanner
        v-else-if="preview.collector.not_translatable"
        variant="info"
        dense
        data-test="telemetry-advisor-merge-config-refused"
      >
        {{ raw(preview.collector.not_translatable) }}
      </OBanner>
      <template v-else>
        <OText variant="body" as="p">{{
          t("telemetryAdvisor.merge.configIntro", { labels: raw(labels.join(", ")) })
        }}</OText>
        <ul class="text-text-secondary flex list-disc flex-col gap-1 ps-5 text-sm">
          <li v-for="note in preview.collector.notes" :key="note">{{ raw(note) }}</li>
        </ul>
        <AdvisorFleetPicker
          :key="previewQuery.dataUpdatedAt.value"
          v-model:ready="fleet"
          v-model:pending="fleetPending"
          :rule-id="preview.rule_id"
          :target="preview.target"
          :keys="{}"
        />
        <OText variant="body" as="p">{{
          fleet ? t("telemetryAdvisor.rule.otherSenders") : t("telemetryAdvisor.merge.configByHand")
        }}</OText>
        <OCodeBlock
          v-for="snippet in preview.collector.snippets"
          :key="snippet.sender"
          :code="snippet.yaml"
          lang="yaml"
          padded
          class="my-0!"
          copyable
          data-test="telemetry-advisor-merge-config-snippet"
        />
      </template>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { useQuery } from "@tanstack/vue-query";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { serverMessage } from "@/services/telemetry_advisor";
import { advisorRulePreviewQuery } from "@/services/telemetry_advisor.queries";
import AdvisorFleetPicker from "./AdvisorFleetPicker.vue";
import AdvisorSectionTitle from "./AdvisorSectionTitle.vue";
import type { FleetReady, MergeStep } from "./useRuleSave";

const props = defineProps<{ stream: string; labels: string[] }>();
/** What the drawer's footer offers. */
const step = defineModel<MergeStep>("step", { required: true });

const { t } = useI18nTyped();
const orgId = useOrgId();
const fleet = ref<FleetReady | null>(null);
const fleetPending = ref(false);

const previewQuery = useQuery(() =>
  Object.assign(
    advisorRulePreviewQuery(orgId.value, {
      target: {
        kind: "aggregation",
        stream_type: "metrics",
        stream_name: props.stream,
        labels: props.labels,
      },
    }),
    { enabled: !!orgId.value && props.labels.length > 0, retry: false },
  ),
);
const preview = computed(() => previewQuery.data.value ?? null);
// A failed refetch keeps the old answer, so its data alone does not say the preview is current.
const settled = computed(
  () => previewQuery.isSuccess.value && !previewQuery.isFetching.value && !fleetPending.value,
);
const rerun = () => {
  fleet.value = null;
  fleetPending.value = false;
  void previewQuery.refetch();
};

const next = computed<MergeStep>(() => {
  if (previewQuery.isError.value && !previewQuery.isFetching.value) return { state: "failed" };
  const value = preview.value;
  if (!value || !settled.value) return { state: "checking" };
  if (value.existing) return { state: "existing" };
  if (value.collector.not_translatable) return { state: "refused" };
  return {
    state: "ready",
    write: {
      id: value.rule_id,
      target: value.target,
      path: fleet.value ? "fleet" : "collector_manual",
      fleet: fleet.value,
    },
  };
});
watch(next, (value) => (step.value = value), { immediate: true });
// The drawer outlives this section, so its button must not keep the rule of another label choice.
onBeforeUnmount(() => (step.value = { state: "checking" }));
</script>
