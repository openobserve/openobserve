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
  <SchemaIndex
    v-if="open"
    v-model="schemaData"
    :open="open"
    :initial-tab="tab"
    @update:open="emit('update:open', $event)"
    @close="emit('update:open', false)"
  />
</template>

<script setup lang="ts">
import { ref, watch } from "vue";
import { useQueryClient } from "@tanstack/vue-query";
import SchemaIndex from "@/components/logstream/schema.vue";
import type { AdvisorStreamType } from "@/services/telemetry_advisor";
import { telemetryAdvisorKeys } from "@/services/telemetry_advisor.querykeys";

const props = defineProps<{
  stream: string;
  streamType: AdvisorStreamType;
  orgId: string;
  tab?: "schemaSettings" | "configuration" | "redButton";
  open: boolean;
}>();
const emit = defineEmits<{ "update:open": [value: boolean] }>();

const queryClient = useQueryClient();
const initialData = () => ({
  name: props.stream,
  schema: [] as unknown[],
  stream_type: props.streamType,
});
const schemaData = ref(initialData());

watch(
  () => props.open,
  (open) => {
    if (open) {
      schemaData.value = initialData();
      return;
    }
    void queryClient.invalidateQueries({ queryKey: telemetryAdvisorKeys.results(props.orgId) });
    void queryClient.invalidateQueries({
      queryKey: telemetryAdvisorKeys.stream(props.orgId, props.streamType, props.stream),
    });
  },
);
</script>
