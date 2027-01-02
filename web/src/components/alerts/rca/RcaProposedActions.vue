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

<!-- Proposed actions: inert text; nothing runs from here (README non-goal). -->
<template>
  <RcaSection
    data-test="rca-proposed-actions"
    :title="t('alerts.incidents.rcaSummary.proposedActions')"
    :boxed="boxed"
    flat
  >
    <template #head>
      <span class="text-text-secondary text-xs">
        <template v-if="actions.length > 0">{{ actions.length }} · </template>
        {{ t("alerts.incidents.rcaSummary.proposedActionsNote") }}
      </span>
    </template>

    <slot name="before" />
    <p
      v-if="actions.length === 0"
      data-test="rca-proposed-actions-empty"
      class="text-text-secondary m-0 text-sm"
    >
      {{ t("alerts.incidents.v8.overview.nextSteps.none") }}
    </p>
    <ol
      v-else
      class="divide-border-default m-0 list-none divide-y p-0"
      :class="{ 'rounded-default border-border-default bg-surface-base border': !boxed }"
    >
      <RcaFoldRow
        v-for="(action, idx) in actions"
        :key="idx"
        data-test="rca-proposed-action"
        :open="opened.has(idx)"
        :flush="boxed"
        @update:open="toggle(idx)"
      >
        <template v-if="boxed" #lead>
          <span
            class="bg-surface-tint-accent text-accent grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold tabular-nums"
            aria-hidden="true"
            >{{ idx + 1 }}</span
          >
        </template>
        {{ action.title }}
        <template v-if="action.kind !== 'other'" #meta>
          <span data-test="rca-proposed-action-kind" class="text-text-secondary shrink-0 text-xs">
            {{ rcaActionKindLabel(action.kind) }}
          </span>
        </template>
        <template v-if="boxed" #actions>
          <OButton
            data-test="rca-proposed-action-copy"
            variant="ghost"
            size="icon-sm"
            icon-left="content-copy"
            :aria-label="t('alerts.incidents.v8.analysis.copyAction', { action: action.title })"
            @click="copyAction(action)"
          />
        </template>
        <template #body>
          <p
            data-test="rca-proposed-action-detail"
            class="text-text-secondary text-compact m-0 [text-wrap:pretty]"
            :class="{ 'ps-9': boxed }"
          >
            {{ action.detail || t("alerts.incidents.rcaSummary.noImpact") }}
          </p>
        </template>
      </RcaFoldRow>
    </ol>
  </RcaSection>
</template>

<script setup lang="ts">
import { ref } from "vue";
import OButton from "@/lib/core/Button/OButton.vue";
import { useI18nTyped } from "@/types/i18n";
import type { RcaProposedAction } from "@/services/incidents";
import { copyToClipboard } from "@/utils/clipboard";
import { rcaActionKindLabel } from "@/utils/incidents/rcaSummary";
import RcaFoldRow from "./RcaFoldRow.vue";
import RcaSection from "./RcaSection.vue";

withDefaults(
  defineProps<{
    actions: RcaProposedAction[];
    /** The incident page's card: numbered rows with a copy button, and the runbook above them. */
    boxed?: boolean;
  }>(),
  { boxed: false },
);

const { t } = useI18nTyped();

const opened = ref(new Set<number>());
const toggle = (idx: number) => {
  const next = new Set(opened.value);
  if (!next.delete(idx)) next.add(idx);
  opened.value = next;
};

const copyAction = ({ title, detail }: RcaProposedAction) =>
  copyToClipboard(detail ? `${title}\n${detail}` : title, t, {
    successMessage: t("alerts.incidents.v8.analysis.actionCopied"),
  });
</script>
