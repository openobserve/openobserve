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
  <span hidden :data-step-header="row.step.callId" />
  <span v-for="id in row.folded" :key="id" hidden :data-step-header="id" />
  <span class="flex h-5 shrink-0 items-center self-start">
    <AssistantWalkthroughGlyph :state="row.step.state" />
  </span>
  <span class="flex min-w-0 flex-1 flex-col">
    <span class="flex min-w-0 items-center gap-1.5">
      <OTruncatedText class="text-text-heading min-w-0 text-sm leading-5">
        {{ row.title }}
      </OTruncatedText>
      <template v-if="row.last > row.n">
        <span
          class="text-text-secondary shrink-0 text-xs tabular-nums"
          aria-hidden="true"
          data-test="assistant-walkthrough-repeated"
        >
          {{ t("assistant.walkthrough.repeated", { count: row.last - row.n + 1 }) }}
        </span>
        <span class="sr-only">
          {{ t("assistant.walkthrough.repeatedName", { count: row.last - row.n + 1 }) }}
        </span>
      </template>
    </span>
    <OTruncatedText
      v-if="row.detail"
      class="text-text-secondary min-w-0 text-xs"
      data-test="assistant-walkthrough-detail"
    >
      {{ row.detail }}
    </OTruncatedText>
  </span>
</template>

<script lang="ts">
import type { StepFacts } from "@/composables/assistant/pure";
import type { I18nText } from "@/types/i18n";

/** One line of the pane: a trail row, or a run of identical ones folded into it. */
export interface WalkthroughRow {
  step: StepFacts;
  /** The trail's numbers of the first and last row it stands for; they differ for a run. */
  n: number;
  last: number;
  /** The other steps it stands for; each keeps a header so a citation of it still lands here. */
  folded: string[];
  title: I18nText;
  /** What sets this step apart from its neighbours; null when it found nothing to tell. */
  detail: I18nText | null;
}
</script>

<script setup lang="ts">
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { useI18nTyped } from "@/types/i18n";

import AssistantWalkthroughGlyph from "./AssistantWalkthroughGlyph.vue";

defineProps<{ row: WalkthroughRow }>();

const { t } = useI18nTyped();
</script>
