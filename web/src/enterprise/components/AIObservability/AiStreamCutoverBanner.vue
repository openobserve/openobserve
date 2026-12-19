<!-- Copyright 2026 OpenObserve Inc.

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program.  If not, see <http://www.gnu.org/licenses/>.
-->

<template>
  <div v-if="visible && sourceStream" class="px-page-edge pt-2">
    <OBanner
      variant="info"
      icon="info"
      dense
      inline-actions
      :data-test="`${dataTest}-cutover-banner`"
    >
      {{
        t("aiObservability.cutover.banner", {
          date: raw(formattedDate),
          stream: raw(sourceStream),
        })
      }}
      <template #actions>
        <OButton
          variant="outline"
          size="sm"
          :data-test="`${dataTest}-cutover-switch`"
          @click="emit('switch-stream', sourceStream)"
        >
          {{ t("aiObservability.cutover.switchStream", { stream: raw(sourceStream) }) }}
        </OButton>
      </template>
    </OBanner>
  </div>
</template>

<script lang="ts">
import { ref } from "vue";
import { onQueryPurge } from "@/composables/query/queryClient";

// Remember orgs where /pipelines returned 403 so subsequent stream/window changes stay silent.
const forbiddenPipelineOrgs = ref<Set<string>>(new Set());

onQueryPurge(() => {
  if (forbiddenPipelineOrgs.value.size > 0) {
    forbiddenPipelineOrgs.value = new Set();
  }
});
</script>

<script setup lang="ts">
import { computed, watch } from "vue";
import { useQuery } from "@tanstack/vue-query";
import OBanner from "@/lib/feedback/Banner/OBanner.vue";
import OButton from "@/lib/core/Button/OButton.vue";
import { useOrgId } from "@/composables/query";
import { raw, useI18nTyped } from "@/types/i18n";
import { formatOrgTime } from "@/utils/formatters";
import { pipelinesQuery } from "@/services/pipelines.queries";
import { streamNameListQuery } from "@/services/stream.queries";
import { findSplitSourceStream } from "@/components/telemetry_advisor/advisorSplitPipeline";

const props = defineProps<{
  stream: string;
  startTime: number;
  dataTest: string;
}>();

const emit = defineEmits<{
  "switch-stream": [sourceStream: string];
}>();

const { t } = useI18nTyped();
const orgId = useOrgId();

const hasStream = computed(() => !!orgId.value && !!props.stream);

const tracesStreamsQuery = useQuery(() =>
  Object.assign(streamNameListQuery(orgId.value, "traces"), {
    enabled: hasStream.value,
  }),
);

const cutoverMicros = computed(() => {
  const streams = tracesStreamsQuery.data.value ?? [];
  const entry = streams.find((s: any) => s?.name === props.stream);
  const min = Number(entry?.stats?.doc_time_min ?? 0);
  return Number.isFinite(min) && min > 0 ? min : 0;
});

const needsCutoverCheck = computed(
  () =>
    hasStream.value &&
    cutoverMicros.value > 0 &&
    props.startTime > 0 &&
    props.startTime < cutoverMicros.value &&
    !forbiddenPipelineOrgs.value.has(orgId.value),
);

const pipelinesListQuery = useQuery(() =>
  Object.assign(pipelinesQuery(orgId.value, { silentForbidden: true }), {
    enabled: needsCutoverCheck.value,
  }),
);

watch(
  () => pipelinesListQuery.error.value,
  (err: any) => {
    if (err?.response?.status === 403 && orgId.value) {
      const next = new Set(forbiddenPipelineOrgs.value);
      next.add(orgId.value);
      forbiddenPipelineOrgs.value = next;
    }
  },
);

const sourceStream = computed(() =>
  findSplitSourceStream(pipelinesListQuery.data.value, props.stream),
);

const visible = computed(() => needsCutoverCheck.value && !!sourceStream.value);

const formattedDate = computed(() =>
  cutoverMicros.value > 0 ? formatOrgTime(cutoverMicros.value / 1000, { absolute: true }) : "",
);
</script>
