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
  <ol
    class="grid shrink-0 grid-cols-3 gap-3 max-md:grid-cols-1"
    :aria-label="t('terraformExport.steps.label')"
    data-test="terraform-export-steps"
  >
    <li
      v-for="(step, index) in steps"
      :key="step.key"
      class="bg-surface-base rounded-surface flex min-w-0 items-center gap-3 border px-4 py-3"
      :class="step.state === 'current' ? 'border-accent' : 'border-border-default'"
      :aria-current="step.state === 'current' ? 'step' : undefined"
      :data-test="`terraform-export-step-${step.key}`"
    >
      <span
        class="flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold"
        :class="
          step.state === 'done'
            ? 'bg-accent text-text-inverse'
            : step.state === 'current'
              ? 'border-accent text-accent border-2'
              : 'border-border-default text-text-secondary border'
        "
      >
        <OIcon v-if="step.state === 'done'" name="check" size="xs" />
        <template v-else>{{ index + 1 }}</template>
      </span>
      <span class="flex min-w-0 flex-col">
        <span class="text-sm font-medium">{{ step.title }}</span>
        <OTruncatedText class="text-text-secondary text-xs">{{ step.hint }}</OTruncatedText>
      </span>
    </li>
  </ol>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { useI18nTyped } from "@/types/i18n";

export type ExportStep = "select" | "review" | "run";

const props = defineProps<{
  types: number;
  files: number;
  ready: boolean;
  current: ExportStep;
}>();

const { t } = useI18nTyped();

const steps = computed(() => {
  const stateOf = (key: ExportStep, done: boolean) =>
    props.current === key ? "current" : done ? "done" : "todo";
  return [
    {
      key: "select" as const,
      title: t("terraformExport.steps.select"),
      hint: t("terraformExport.steps.selectHint", { count: props.types }, props.types),
      state: stateOf("select", props.types > 0),
    },
    {
      key: "review" as const,
      title: t("terraformExport.steps.review"),
      hint: t("terraformExport.steps.reviewHint", { count: props.files }, props.files),
      state: stateOf("review", props.ready && props.current === "run"),
    },
    {
      key: "run" as const,
      title: t("terraformExport.steps.run"),
      hint: t("terraformExport.steps.runHint"),
      state: stateOf("run", false),
    },
  ];
});
</script>
