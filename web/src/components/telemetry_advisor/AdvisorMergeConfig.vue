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
      <AdvisorSectionTitle>
        {{ t("telemetryAdvisor.merge.config") }}
        <template v-if="offered" #info>
          <AdvisorAboutButton
            inline
            :label="t('telemetryAdvisor.merge.about')"
            data-test="telemetry-advisor-merge-config-about"
          >
            <ul class="text-text-secondary flex list-disc flex-col gap-1 ps-4 text-sm">
              <li>{{ t("telemetryAdvisor.merge.aboutSpelling", { example: spelled }) }}</li>
              <li v-if="windowSecs">
                {{ t("telemetryAdvisor.merge.aboutRange", { seconds: windowSecs * 2 }) }}
              </li>
              <li>{{ t("telemetryAdvisor.merge.aboutReset") }}</li>
              <li>{{ t("telemetryAdvisor.merge.aboutBaseline") }}</li>
              <li>{{ t("telemetryAdvisor.merge.aboutLaterLabels") }}</li>
            </ul>
          </AdvisorAboutButton>
        </template>
      </AdvisorSectionTitle>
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
          t("telemetryAdvisor.merge.configDoes", {
            labels: raw(labels.join(", ")),
            seconds: windowSecs,
          })
        }}</OText>
        <AdvisorFleetPicker
          :key="previewQuery.dataUpdatedAt.value"
          v-model:ready="fleet"
          v-model:pending="fleetPending"
          :rule-id="preview.rule_id"
          :target="preview.target"
          :keys="{}"
        />
        <OBanner
          v-if="fleet"
          variant="warning"
          dense
          data-test="telemetry-advisor-merge-config-gateway"
        >
          {{ t("telemetryAdvisor.merge.gateway") }}
          <a
            :href="FLEET_GATEWAY_DOC_URL"
            target="_blank"
            rel="noopener noreferrer"
            class="text-text-link hover:text-text-link-hover underline"
            >{{ t("telemetryAdvisor.merge.example") }}</a
          >
        </OBanner>
        <template v-else>
          <OBanner
            v-for="note in preview.collector.notes"
            :key="note"
            variant="warning"
            dense
            data-test="telemetry-advisor-merge-config-note"
          >
            {{ raw(note) }}
          </OBanner>
          <ol
            class="text-text-body flex list-decimal flex-col gap-1 ps-5 text-sm"
            data-test="telemetry-advisor-merge-config-steps"
          >
            <li>{{ t("telemetryAdvisor.merge.stepCopy", { placeholder: PLACEHOLDER }) }}</li>
            <li>{{ t("telemetryAdvisor.merge.stepRestart") }}</li>
            <li>
              {{ t("telemetryAdvisor.merge.stepAgents") }}
              <a
                :href="GATEWAY_DOC_URL"
                target="_blank"
                rel="noopener noreferrer"
                class="text-text-link hover:text-text-link-hover underline"
                >{{ t("telemetryAdvisor.merge.example") }}</a
              >
            </li>
            <li>
              {{
                t("telemetryAdvisor.merge.stepConfirm", {
                  button: t("telemetryAdvisor.rule.applied"),
                })
              }}
            </li>
          </ol>
          <div class="flex items-center justify-between gap-2">
            <OButton
              variant="ghost"
              size="sm"
              :icon-left="yamlOpen ? 'expand-more' : 'chevron-right'"
              :aria-expanded="yamlOpen"
              data-test="telemetry-advisor-merge-config-yaml-toggle"
              @click="yamlOpen = !yamlOpen"
            >
              {{ t("telemetryAdvisor.merge.yaml") }}
            </OButton>
            <OButton
              variant="outline"
              size="sm"
              icon-left="content-copy"
              data-test="telemetry-advisor-merge-config-yaml-copy"
              @click="copyToClipboard(yaml, t)"
            >
              {{ t("common.copy") }}
            </OButton>
          </div>
          <OCodeBlock
            v-if="yamlOpen"
            :code="yaml"
            lang="yaml"
            padded
            class="my-0!"
            :toolbar="false"
            data-test="telemetry-advisor-merge-config-snippet"
          />
        </template>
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
import { copyToClipboard } from "@/utils/clipboard";
import { serverMessage } from "@/services/telemetry_advisor";
import { advisorRulePreviewQuery } from "@/services/telemetry_advisor.queries";
import AdvisorAboutButton from "./AdvisorAboutButton.vue";
import AdvisorFleetPicker from "./AdvisorFleetPicker.vue";
import AdvisorSectionTitle from "./AdvisorSectionTitle.vue";
import type { FleetReady, MergeStep } from "./useRuleSave";

/** How the generated YAML marks what the user has to fill in. */
const PLACEHOLDER = raw("<your …>");
const CHARTS_URL = "https://github.com/openobserve/openobserve-helm-chart/blob/main/charts";
const GATEWAY_DOC_URL = `${CHARTS_URL}/openobserve-collector/README.md#agent-metrics-through-the-gateway`;
const FLEET_GATEWAY_DOC_URL = `${CHARTS_URL}/otel-fleet-collector/README.md#sending-agent-metrics-through-one-gateway`;

const props = defineProps<{ stream: string; labels: string[] }>();
/** What the drawer's footer offers. */
const step = defineModel<MergeStep>("step", { required: true });

const { t } = useI18nTyped();
const orgId = useOrgId();
const fleet = ref<FleetReady | null>(null);
const fleetPending = ref(false);
const yamlOpen = ref(false);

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
const windowSecs = computed(() => preview.value?.target.window_secs ?? 0);
const yaml = computed(() => preview.value?.collector.snippets[0]?.yaml ?? "");
/** The metric as OpenTelemetry would name it. */
const spelled = computed(() => raw(props.stream.replaceAll("_", ".")));
/** Whether there is a configuration to explain and copy. */
const offered = computed(
  () => !previewQuery.isError.value && !preview.value?.existing && yaml.value !== "",
);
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
