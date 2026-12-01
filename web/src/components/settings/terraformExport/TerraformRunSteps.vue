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
  <div class="flex min-h-0 flex-col gap-4 overflow-y-auto p-4" data-test="terraform-export-run">
    <p class="text-text-secondary text-sm">{{ t("terraformExport.run.intro") }}</p>
    <div class="flex flex-col gap-1" data-test="terraform-export-run-review">
      <OInlineNotice :text="t('terraformExport.run.review')" wrap />
      <OInlineNotice
        v-for="note in reviews"
        :key="note.address"
        :text="
          t('terraformExport.run.reviewFlagged', {
            address: raw(note.address),
            reason: raw(note.reason),
          })
        "
        wrap
        data-test="terraform-export-run-review-item"
      />
    </div>
    <ol class="flex flex-col gap-4">
      <li
        v-for="(step, index) in steps"
        :key="step.key"
        class="flex gap-3"
        :data-test="`terraform-export-run-${step.key}`"
      >
        <span
          class="border-border-default text-text-secondary flex size-7 shrink-0 items-center justify-center rounded-full border text-xs font-semibold"
          >{{ index + 1 }}</span
        >
        <div class="flex min-w-0 flex-1 flex-col gap-2">
          <div class="flex flex-col gap-0.5">
            <span class="text-sm font-medium">{{ step.title }}</span>
            <span class="text-text-secondary text-xs">{{ step.body }}</span>
          </div>
          <OCodeBlock
            :code="step.commands.join('\n')"
            lang="bash"
            chrome="terminal"
            padded
            class="my-0!"
            :data-test="`terraform-export-run-${step.key}-code`"
          />
        </div>
      </li>
    </ol>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import OInlineNotice from "@/lib/feedback/InlineNotice/OInlineNotice.vue";
import { raw, useI18nTyped } from "@/types/i18n";
import {
  PROVIDER_SOURCE,
  runSteps,
  type IacTool,
  type ReviewNote,
  type SecretVariable,
} from "@/utils/terraformExport/generateProject";

const props = defineProps<{
  tool: IacTool;
  resources: number;
  variables: readonly SecretVariable[];
  reviews: readonly ReviewNote[];
}>();

const { t } = useI18nTyped();

const steps = computed(() =>
  runSteps(props.tool, props.variables).map((step) => {
    const text = {
      credentials: [t("terraformExport.run.credentials"), t("terraformExport.run.credentialsBody")],
      init: [
        t("terraformExport.run.init"),
        t("terraformExport.run.initBody", { provider: raw(PROVIDER_SOURCE) }),
      ],
      plan: [
        t("terraformExport.run.plan"),
        t("terraformExport.run.planBody", { count: props.resources }),
      ],
      apply: [t("terraformExport.run.apply"), t("terraformExport.run.applyBody")],
    }[step.key];
    return { key: step.key, commands: step.commands, title: text[0], body: text[1] };
  }),
);
</script>
