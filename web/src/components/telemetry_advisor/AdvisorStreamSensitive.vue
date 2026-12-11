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
  <div class="flex min-h-0 flex-1 flex-col">
    <AdvisorNotAnalysed
      v-if="!loading && !sampled"
      stream-type="logs"
      :stream="stream"
      :reason="t('telemetryAdvisor.analyse.sensitiveReason')"
    />
    <AdvisorSensitiveTable v-else :stream="stream" />
  </div>
</template>

<script setup lang="ts">
import { useI18nTyped } from "@/types/i18n";
import { useStreamSample } from "@/composables/telemetryAdvisor/useStreamSample";
import AdvisorNotAnalysed from "./AdvisorNotAnalysed.vue";
import AdvisorSensitiveTable from "./AdvisorSensitiveTable.vue";

const props = defineProps<{ stream: string }>();
const { t } = useI18nTyped();
const { sampled, loading } = useStreamSample(
  () => "logs",
  () => props.stream,
);
</script>
