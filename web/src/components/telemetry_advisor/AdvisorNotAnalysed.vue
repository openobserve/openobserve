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
  <OBanner
    :variant="running ? 'info' : 'default'"
    class="mx-page-edge mt-3 shrink-0"
    data-test="telemetry-advisor-not-analysed"
  >
    <div class="flex flex-col gap-1">
      <OText variant="body-strong" as="p">
        {{
          running
            ? t("telemetryAdvisor.analyse.running")
            : t("telemetryAdvisor.analyse.notAnalysed")
        }}
      </OText>
      <OText variant="body" as="p">{{
        running ? t("telemetryAdvisor.analyse.runningHelp") : reason
      }}</OText>
      <OText v-if="noSample" variant="body" as="p" data-test="telemetry-advisor-analyse-no-sample">
        {{ t("telemetryAdvisor.analyse.noSample") }}
      </OText>
      <OText v-if="!running && streamType !== 'traces'" variant="meta" as="p">
        {{ t("telemetryAdvisor.analyse.wait", { days: waitDays }, waitDays) }}
      </OText>
    </div>
    <template #actions>
      <OButton
        v-if="streamType !== 'traces'"
        variant="outline"
        size="sm"
        icon-left="play-arrow"
        :loading="running"
        :disabled="!canPost"
        :title="canPost ? undefined : t('telemetryAdvisor.noPostRight')"
        data-test="telemetry-advisor-analyse"
        @click="start"
      >
        {{ t("telemetryAdvisor.analyse.button") }}
      </OButton>
    </template>
  </OBanner>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useMutation, useQuery } from "@tanstack/vue-query";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";
import { httpStatus, serverMessage, type AdvisorStreamType } from "@/services/telemetry_advisor";
import { analyseStreamMutation, advisorStreamsQuery } from "@/services/telemetry_advisor.queries";
import { useAdvisorRights } from "@/composables/telemetryAdvisor/useAdvisorRights";
import analytics from "@/services/product_analytics";
import { analyseKey, analyseNoSample, analysing, rotationDays } from "./advisorAnalyse";

const props = defineProps<{ streamType: AdvisorStreamType; stream: string; reason: I18nText }>();

const { t } = useI18nTyped();
const orgId = useOrgId();
const { canPost } = useAdvisorRights();
const analyse = useMutation(() => analyseStreamMutation(orgId.value));
const countQuery = useQuery(() =>
  Object.assign(advisorStreamsQuery(orgId.value, { stream_type: props.streamType, page_size: 1 }), {
    enabled: !!orgId.value,
  }),
);

const key = computed(() => analyseKey(orgId.value, props.streamType, props.stream));
const running = computed(() => analysing.has(key.value));
const noSample = computed(() => !running.value && analyseNoSample.has(key.value));
const waitDays = computed(() => rotationDays(countQuery.data.value?.total ?? 0));

async function start() {
  try {
    await analyse.mutateAsync({ type: props.streamType, stream: props.stream });
    analyseNoSample.delete(key.value);
    analysing.set(key.value, Date.now());
    analytics.track("telemetry_advisor_stream_analysed", { stream_type: props.streamType });
  } catch (error) {
    // 409 means a sample is running or was taken within the hour: a wait, not a failure.
    if (httpStatus(error) === 409) {
      analysing.set(key.value, Date.now());
      toast({ message: raw(serverMessage(error) ?? ""), variant: "info" });
      return;
    }
    toast({
      message: t("telemetryAdvisor.analyse.failed", { message: raw(serverMessage(error) ?? "") }),
      variant: "error",
    });
  }
}
</script>
