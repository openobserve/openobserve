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
  <!-- An older answer's hidden actions keep their width, so the credit hides with them -->
  <div
    v-if="credits"
    :class="[
      'flex items-stretch gap-1',
      separated && '-ms-1',
      !turn.isLast &&
        'opacity-0 group-focus-within/message:opacity-100 group-hover/message:opacity-100 has-data-[state=open]:opacity-100 max-md:opacity-100 pointer-coarse:opacity-100',
    ]"
    data-test="assistant-turn-credits"
  >
    <!-- Touch-size actions wrap the credit onto its own line on a phone, where a separator would dangle -->
    <OSeparator
      v-if="separated"
      vertical
      class="mx-0.5 my-1.5 max-md:hidden"
      data-test="assistant-turn-credits-separator"
    />
    <OPopover side="top" align="start" :aria-label="credits" content-class="p-2 text-xs">
      <template #trigger>
        <OButton
          variant="ghost"
          size="xs"
          :class="[
            TOUCH_TARGET_CLASS,
            'text-text-secondary! px-1.5! leading-5 font-normal! tabular-nums',
          ]"
          data-test="assistant-turn-footer-credits"
        >
          {{ credits }}
        </OButton>
      </template>
      <OText variant="meta" as="p" data-dd-privacy="mask" data-assistant-surface>{{
        t("assistant.footer.creditsCountedHint")
      }}</OText>
    </OPopover>
  </div>
</template>

<script setup lang="ts">
import { computed, inject } from "vue";

import { TOUCH_TARGET_CLASS } from "@/components/ai-assistant/common/assistantUi";
import {
  assistantEvidenceHostKey,
  footerOf,
  type AssistantTurnView,
} from "@/composables/assistant/pure";
import OButton from "@/lib/core/Button/OButton.vue";
import OSeparator from "@/lib/core/Separator/OSeparator.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import type { ChatMessage } from "@/ts/interfaces/chat";
import { useI18nTyped, type I18nText } from "@/types/i18n";
import { formatCount } from "@/utils/formatters";

const props = withDefaults(
  defineProps<{
    message: ChatMessage;
    turn: AssistantTurnView;
    readonly?: boolean;
    /** Actions precede the credit, so a separator parts them. */
    separated?: boolean;
  }>(),
  { readonly: false, separated: false },
);

const { t } = useI18nTyped();
const evidence = props.readonly ? null : inject(assistantEvidenceHostKey, null);

// Cloud only, never on a shared page; the flat 1 until the server counts credits.
const credits = computed<I18nText | null>(() => {
  const mode = evidence?.capability().creditMode;
  const outcome = props.turn.outcome;
  if (!mode || props.readonly || outcome === "live") return null;
  const count = footerOf(props.message)?.usage?.credits ?? 1;
  // Only a server count of 0 on a failed or stopped turn is a refund; the flat rule never claims one.
  if (count === 0 && (outcome === "stopped" || outcome === "failed"))
    return t("assistant.footer.refunded");
  return mode === "free"
    ? t("assistant.footer.includedCredits", { count: formatCount(count) }, count)
    : t("assistant.footer.credits", { count: formatCount(count) }, count);
});
</script>
