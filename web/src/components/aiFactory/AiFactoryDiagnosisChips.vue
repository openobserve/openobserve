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
  The Job Efficiency diagnoses of a workload as chips. The evidence, which the
  server writes with its numbers, shows on hover.
-->
<template>
  <div class="flex flex-wrap items-center gap-1" data-test="ai-factory-diagnoses">
    <OTag
      v-for="diagnosis in diagnoses"
      :key="diagnosis.code"
      :variant="diagnosis.severity === 'critical' ? 'error-soft' : 'warning-soft'"
      size="sm"
      :data-test="`ai-factory-diagnosis-${diagnosis.code}`"
    >
      {{ label(diagnosis.code) }}
      <OTooltip side="bottom" :content="raw(diagnosis.evidence)" />
    </OTag>
    <span v-if="!diagnoses.length" class="text-text-secondary text-xs">{{
      t("aiFactory.workloads.none")
    }}</span>
  </div>
</template>

<script setup lang="ts">
import OTag from "@/lib/core/Badge/OTag.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import type { Diagnosis } from "@/services/ai_factory";
import { raw, useI18nTyped } from "@/types/i18n";

defineProps<{ diagnoses: Diagnosis[] }>();

const { t } = useI18nTyped();

const label = (code: string) => t(`aiFactory.workloads.diagnosis.${code}`);
</script>
