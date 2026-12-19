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
  <div class="flex min-h-0 flex-1 flex-col" data-test="telemetry-advisor-stream-detail">
    <div class="flex shrink-0 flex-wrap items-center gap-2 px-4 pt-3">
      <OButton
        variant="ghost"
        size="icon-sm"
        icon-left="arrow-back"
        :aria-label="t('common.back')"
        data-test="telemetry-advisor-stream-back"
        @click="back"
      >
        <OTooltip side="bottom" :content="t('common.back')" />
      </OButton>
      <OText
        variant="mono"
        class="min-w-0 flex-1 font-medium"
        truncate
        data-test="telemetry-advisor-stream-name"
      >
        {{ stream }}
      </OText>
      <OButton
        variant="outline"
        size="sm"
        icon-left="tune"
        data-test="telemetry-advisor-stream-settings"
        @click="router.push(streamSettingsLocation(orgId, streamType, stream))"
      >
        {{ t("telemetryAdvisor.actions.streamSettings") }}
      </OButton>
      <OButton
        v-if="streamType === 'logs'"
        variant="outline"
        size="sm"
        icon-left="search"
        data-test="telemetry-advisor-stream-logs"
        @click="router.push(logsLocation(orgId, stream))"
      >
        {{ t("telemetryAdvisor.actions.openLogs") }}
      </OButton>
    </div>

    <div v-if="banners.length || gateNotice" class="flex shrink-0 flex-col gap-2 px-4 pt-3">
      <OBanner v-if="gateNotice" variant="info" dense data-test="telemetry-advisor-unused-gate">
        {{ gateNotice }}
      </OBanner>
      <OBanner
        v-for="banner in banners"
        :key="banner.finding.finding_key"
        :variant="banner.ignored ? 'default' : 'warning'"
        dense
        inline-actions
        :data-test="`telemetry-advisor-banner-${banner.finding.kind}`"
      >
        <span class="font-medium">{{ banner.title }}</span>
        {{ banner.evidence }}
        <span v-if="banner.ignored" class="block">{{ banner.ignoredLine }}</span>
        <template #actions>
          <OButton
            v-if="banner.finding.kind === 'mixed_signals' && !banner.ignored"
            variant="outline"
            size="sm"
            icon-left="alt-route"
            data-test="telemetry-advisor-banner-split"
            @click="openSplit(banner.finding)"
          >
            {{ t("telemetryAdvisor.actions.splitStream") }}
          </OButton>
          <OButton
            v-if="dropTargetOf(banner.finding)"
            variant="outline"
            size="sm"
            data-test="telemetry-advisor-banner-drop"
            @click="openDrop(dropTargetOf(banner.finding)!)"
          >
            {{ t("telemetryAdvisor.actions.drop") }}
          </OButton>
          <OButton
            v-if="banner.finding.kind === 'unused_stream' && !banner.ignored"
            variant="outline"
            size="sm"
            icon-left="history-toggle-off"
            data-test="telemetry-advisor-banner-retention"
            @click="router.push(streamSettingsLocation(orgId, streamType, stream, 'configuration'))"
          >
            {{ t("telemetryAdvisor.actions.shortenRetention") }}
          </OButton>
          <OButton
            v-if="banner.ignored"
            variant="outline"
            size="sm"
            :loading="restore.isPending.value"
            data-test="telemetry-advisor-banner-restore"
            @click="restoreFinding(banner.finding)"
          >
            {{ t("telemetryAdvisor.actions.restore") }}
          </OButton>
          <OButton
            v-else
            variant="outline"
            size="sm"
            :disabled="!canPost"
            :title="canPost ? undefined : t('telemetryAdvisor.noPostRight')"
            data-test="telemetry-advisor-banner-ignore"
            @click="openIgnore(banner.finding)"
          >
            {{ t("telemetryAdvisor.actions.ignore") }}
          </OButton>
        </template>
      </OBanner>
    </div>

    <OTabs
      :model-value="sub"
      align="left"
      class="border-border-default mt-2 shrink-0 border-b"
      @change="onSub($event as StreamSubTab)"
    >
      <OTab
        v-for="tab in subTabs"
        :key="tab"
        :name="tab"
        :data-test="`telemetry-advisor-sub-${tab}`"
      >
        {{ t(`telemetryAdvisor.sub.${tab}`) }}
      </OTab>
    </OTabs>

    <div class="flex min-h-0 flex-1 flex-col">
      <AdvisorUsageTab v-if="sub === 'usage'" :stream-type="streamType" :stream="stream" />
      <AdvisorFieldsTab
        v-else-if="sub === 'fields' || sub === 'labels'"
        :stream-type="streamType"
        :stream="stream"
      />
      <AdvisorValuesTab v-else-if="sub === 'values'" :stream-type="streamType" :stream="stream" />
      <AdvisorPatternsTab v-else-if="sub === 'patterns'" :stream="stream" />
      <AdvisorIndexTab
        v-else-if="sub === 'index'"
        :stream-type="streamType"
        :stream="stream"
        :window-days="windowDays"
        :pattern-days="summaryQuery.data.value?.last_run?.pattern_days"
      />
      <AdvisorStreamSensitive v-else-if="sub === 'sensitive'" :stream="stream" />
      <AdvisorServicesTab
        v-else-if="sub === 'services'"
        :stream="stream"
        :bytes-per-day="volume?.bytes_per_day ?? null"
      />
    </div>
    <AdvisorIgnoreDialog v-if="ignoring" v-model:open="ignoreOpen" :finding="ignoring" />
    <SplitMixedStreamDialog v-if="splitting" v-model:open="splitOpen" :finding="splitting" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useMutation, useQuery } from "@tanstack/vue-query";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OTabs from "@/lib/navigation/Tabs/OTabs.vue";
import OTab from "@/lib/navigation/Tabs/OTab.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatOrgTime } from "@/utils/formatters";
import {
  serverMessage,
  type AdvisorStreamType,
  type FindingView,
} from "@/services/telemetry_advisor";
import {
  advisorFindingsQuery,
  advisorStreamsQuery,
  advisorSummaryQuery,
  restoreFindingMutation,
} from "@/services/telemetry_advisor.queries";
import { useAdvisorRights } from "@/composables/telemetryAdvisor/useAdvisorRights";
import AdvisorIgnoreDialog from "./AdvisorIgnoreDialog.vue";
import SplitMixedStreamDialog from "./SplitMixedStreamDialog.vue";
import { dropTargetOf, openDrop } from "./advisorRule";
import { formatMixedSignalsEvidence } from "./advisorSplitPipeline";
import AdvisorUsageTab from "./AdvisorUsageTab.vue";
import AdvisorFieldsTab from "./AdvisorFieldsTab.vue";
import AdvisorValuesTab from "./AdvisorValuesTab.vue";
import AdvisorPatternsTab from "./AdvisorPatternsTab.vue";
import AdvisorIndexTab from "./AdvisorIndexTab.vue";
import AdvisorServicesTab from "./AdvisorServicesTab.vue";
import AdvisorStreamSensitive from "./AdvisorStreamSensitive.vue";
import {
  advisorLocation,
  logsLocation,
  streamLocation,
  streamSettingsLocation,
  subTabsOf,
  type StreamSubTab,
} from "./advisorRoute";

const props = defineProps<{ streamType: AdvisorStreamType; stream: string }>();

const { t } = useI18nTyped();
const route = useRoute();
const router = useRouter();
const orgId = useOrgId();
const { canPost } = useAdvisorRights();
const restore = useMutation(() => restoreFindingMutation(orgId.value));

const summaryQuery = useQuery(() =>
  Object.assign(advisorSummaryQuery(orgId.value), { enabled: !!orgId.value }),
);
const findingsQuery = useQuery(() =>
  Object.assign(
    advisorFindingsQuery(orgId.value, {
      group: "stream_summary",
      stream_type: props.streamType,
      stream_name: props.stream,
      state: "all",
      page_size: 3,
    }),
    { enabled: !!orgId.value },
  ),
);
const volumeQuery = useQuery(() =>
  Object.assign(
    advisorStreamsQuery(orgId.value, {
      stream_type: props.streamType,
      q: props.stream,
      page_size: 500,
    }),
    { enabled: !!orgId.value },
  ),
);
const findings = computed(() => findingsQuery.data.value?.items ?? []);
const volume = computed(
  () => volumeQuery.data.value?.items.find((s) => s.stream_name === props.stream) ?? null,
);
const windowDays = computed(() => summaryQuery.data.value?.window_days ?? 30);
const gateNotice = computed(() =>
  volume.value?.unused_gate === "age"
    ? t("telemetryAdvisor.detail.gateAge", { window: windowDays.value })
    : null,
);

const unusedFinding = computed(
  () => findings.value.find((f) => f.kind === "unused_stream") ?? null,
);
const subTabs = computed(() =>
  subTabsOf(props.streamType, !!unusedFinding.value && !unusedFinding.value.ignore),
);
const sub = computed<StreamSubTab>(() => {
  const asked = route.query.sub as StreamSubTab;
  return subTabs.value.includes(asked) ? asked : subTabs.value[0];
});

const banners = computed(() =>
  findings.value
    .filter(
      (f) => f.kind === "unused_stream" || f.kind === "field_count" || f.kind === "mixed_signals",
    )
    .map((finding) => ({
      finding,
      ignored: !!finding.ignore,
      title: t(`telemetryAdvisor.kind.${finding.kind}`),
      evidence: formatMixedSignalsEvidence(finding, t),
      ignoredLine: finding.ignore
        ? t("telemetryAdvisor.detail.ignoredLine", {
            by: raw(finding.ignore.created_by),
            time: raw(formatOrgTime(finding.ignore.created_at / 1000)),
            reason: raw(finding.ignore.reason ?? ""),
          })
        : "",
    })),
);

const ignoring = ref<FindingView | null>(null);
const ignoreOpen = ref(false);
const openIgnore = (finding: FindingView) => {
  ignoring.value = finding;
  ignoreOpen.value = true;
};

const splitting = ref<FindingView | null>(null);
const splitOpen = ref(false);
const openSplit = (finding: FindingView) => {
  splitting.value = finding;
  splitOpen.value = true;
};

async function restoreFinding(finding: FindingView) {
  if (!finding.ignore) return;
  try {
    await restore.mutateAsync(finding.ignore.id);
    toast({ message: t("telemetryAdvisor.ignored.restored"), variant: "success" });
  } catch (error) {
    toast({
      message: t("telemetryAdvisor.ignored.restoreFailed", {
        message: raw(serverMessage(error) ?? ""),
      }),
      variant: "error",
    });
  }
}

const onSub = (next: StreamSubTab) =>
  router.replace(streamLocation(orgId.value, props.streamType, props.stream, next));
const back = () => router.push(advisorLocation(orgId.value, { tab: props.streamType }));
</script>
