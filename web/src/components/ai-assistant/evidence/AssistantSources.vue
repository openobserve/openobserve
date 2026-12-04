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
  <section
    :aria-labelledby="headingId"
    class="border-border-subtle flex min-w-0 flex-col gap-1.5 border-t pt-3"
    data-test="assistant-sources"
  >
    <OText :id="headingId" variant="meta" as="h3" class="font-medium">
      {{ t("assistant.claim.sources") }}
    </OText>
    <ol class="marker:text-assistant-link min-w-0 list-decimal space-y-1.5 ps-5 text-xs">
      <li
        v-for="source in sources"
        :id="source.id"
        :key="source.id"
        :value="source.n"
        tabindex="-1"
        class="rounded-default focus-visible:ring-border-strong min-w-0 ps-1 outline-none focus-visible:ring-2"
        :data-test="`assistant-source-${source.n}`"
        :data-call-id="source.step.callId"
      >
        <div class="flex min-w-0 items-start gap-2">
          <div class="flex min-w-0 flex-1 flex-col">
            <OTruncatedText class="text-text-body leading-5" data-test="assistant-source-title">
              {{ source.title }}
            </OTruncatedText>
            <OTruncatedText
              v-if="source.step.query"
              class="text-text-secondary font-mono leading-5"
              data-test="assistant-source-query"
            >
              {{ oneLine(source.step.query.text) }}
            </OTruncatedText>
          </div>
          <OButton
            v-if="opener.canOpen(source.step)"
            variant="ghost-primary"
            size="chip"
            as="a"
            :href="opener.hrefOf(source.step)"
            :target="opener.opensInNewTab.value ? '_blank' : undefined"
            :rel="opener.opensInNewTab.value ? 'noopener noreferrer' : undefined"
            :icon-left="assistantGlyph.newTab"
            :aria-label="
              opener.opensInNewTab.value
                ? t('assistant.evidence.opensNewTab', { label: opener.openLabel(source.step) })
                : undefined
            "
            :class="['shrink-0', TOUCH_TARGET_CLASS]"
            :data-test="`assistant-source-open-${source.n}`"
            @click="opener.onOpen($event, source.step)"
          >
            {{ opener.openLabel(source.step) }}
          </OButton>
        </div>
      </li>
    </ol>
  </section>
</template>

<script setup lang="ts">
import { useId } from "vue";

import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import { TOUCH_TARGET_CLASS } from "@/components/ai-assistant/common/assistantUi";
import type { AssistantTurnView } from "@/composables/assistant/pure";
import OButton from "@/lib/core/Button/OButton.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { raw, useI18nTyped, type I18nText } from "@/types/i18n";

import type { ClaimSource } from "./evidenceText";
import { useStepOpen } from "./useStepOpen";

const props = withDefaults(
  defineProps<{
    /** The answer's cited steps, numbered as their superscripts are. */
    sources: ClaimSource[];
    readonly?: boolean;
    turn?: AssistantTurnView | null;
  }>(),
  { readonly: false, turn: null },
);

const { t } = useI18nTyped();
const headingId = useId();
const opener = useStepOpen(() => props.turn, props.readonly);

function oneLine(text: string): I18nText {
  return raw(text.replace(/\s+/g, " ").trim());
}
</script>
