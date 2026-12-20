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
  <ul
    class="grid min-w-0 grid-cols-4 gap-2 max-lg:grid-cols-2"
    :aria-label="t('assistant.welcome.capabilities')"
    data-test="assistant-capability-cards"
  >
    <li v-for="card in cards" :key="card.id" class="flex min-w-0">
      <button
        type="button"
        :class="[CARD_CLASS, GLOW_CLASS[card.id as HomeCardId]]"
        :data-test="`assistant-capability-${card.id}`"
        @click="emit('select', t(card.prompt), card.agent, card.id)"
      >
        <span class="flex flex-wrap items-center gap-2">
          <span
            :class="[
              'rounded-default inline-flex size-8 shrink-0 items-center justify-center',
              card.iconBgClass,
            ]"
            aria-hidden="true"
          >
            <OIcon :name="card.icon" size="sm" :class="card.iconColorClass" />
          </span>
          <OBadge
            v-if="card.id === 'starter'"
            variant="primary-soft"
            size="sm"
            class="max-md:hidden"
            data-test="assistant-capability-badge"
            >{{ t("starterPacks.home.bestStart") }}</OBadge
          >
        </span>
        <span class="flex min-w-0 flex-col gap-0.5">
          <span class="text-text-heading text-sm leading-5 font-medium">{{ t(card.title) }}</span>
          <OTruncatedText
            :lines="3"
            class="text-text-secondary text-xs leading-4 max-md:hidden"
            data-test="assistant-capability-description"
            >{{ t(card.description) }}</OTruncatedText
          >
        </span>
      </button>
    </li>
  </ul>
</template>

<script lang="ts">
import type { HomeCardId } from "./welcomeContent";

const CARD_CLASS = [
  "rounded-surface border-border-default bg-surface-base flex w-full min-w-0 cursor-pointer flex-col items-start gap-2 border p-3 text-start",
  "transition-[border-color,box-shadow,translate] duration-200 hover:-translate-y-0.5 hover:shadow-md motion-reduce:transition-none motion-reduce:hover:translate-y-0",
  "focus-visible:ring-focus-ring-accent focus-visible:ring-2 focus-visible:outline-none",
  "max-md:flex-row max-md:items-center max-md:p-2.5",
].join(" ");

// Each card glows in its own icon's colour, so each reads as its own kind of help.
const GLOW_CLASS: Record<HomeCardId, string> = {
  starter: "hover:border-accent/50 hover:shadow-accent/20",
  query: "hover:border-ai-accent/50 hover:shadow-ai-accent/20",
  incident: "hover:border-status-warning-text/50 hover:shadow-status-warning-text/20",
  dashboard: "hover:border-status-success-text/50 hover:shadow-status-success-text/20",
  alert: "hover:border-status-error-text/50 hover:shadow-status-error-text/20",
};
</script>

<script setup lang="ts">
import type { AgentId } from "@/composables/assistant";
import OBadge from "@/lib/core/Badge/OBadge.vue";
import OIcon from "@/lib/core/Icon/OIcon.vue";
import OTruncatedText from "@/lib/core/Typography/OTruncatedText.vue";
import { useI18nTyped } from "@/types/i18n";

import { CAPABILITY_CARDS, type CapabilityCard } from "./welcomeContent";

withDefaults(defineProps<{ cards?: CapabilityCard[] }>(), { cards: () => CAPABILITY_CARDS });

const emit = defineEmits<{
  (e: "select", prompt: string, agent: AgentId | undefined, id: CapabilityCard["id"]): void;
}>();

const { t } = useI18nTyped();
</script>
