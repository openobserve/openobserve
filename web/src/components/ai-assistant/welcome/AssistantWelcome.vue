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
    data-test="assistant-welcome"
    :data-variant="variant"
    :data-fresh="fresh ? '' : undefined"
    :data-opening="opening ? '' : undefined"
    :aria-labelledby="headingId"
    :class="[
      'flex min-h-full flex-col justify-end gap-4 px-3 pb-2',
      variant === 'roomy' ? 'mx-auto w-full max-w-180' : '',
    ]"
  >
    <div
      :class="[
        'flex min-w-0 items-center',
        variant === 'roomy' ? 'justify-center gap-3 pb-2' : 'gap-2',
        opening ? fadeUpClasses(0) : '',
      ]"
      data-test="assistant-welcome-greeting"
    >
      <AssistantSpark
        :size="variant === 'roomy' ? 32 : 20"
        :class="variant === 'roomy' && 'max-md:size-6'"
      />
      <h2
        :id="headingId"
        :class="[
          'text-text-heading min-w-0 font-semibold',
          variant === 'roomy' ? 'text-3xl leading-tight max-md:text-2xl' : 'text-lg',
        ]"
        data-test="assistant-welcome-heading"
      >
        {{ greeting }}
      </h2>
    </div>
    <div
      v-if="$slots['before-starters']"
      :class="['flex min-w-0 flex-col empty:hidden', opening ? fadeUpClasses(1) : '']"
      data-test="assistant-welcome-before-starters"
    >
      <slot name="before-starters" />
    </div>
    <!-- The full page lists recent chats under its composer instead, so only a panel offers starters -->
    <template v-if="variant === 'compact'">
      <div v-if="loading" class="flex flex-col gap-2" data-test="assistant-welcome-loading">
        <span role="status" class="sr-only">{{ t("components.skeleton.loading") }}</span>
        <OSkeleton v-for="row in 3" :key="row" type="rect" class="h-9 w-full" aria-hidden="true" />
      </div>
      <ul v-else class="-mx-2.5 flex flex-col">
        <li
          v-for="(starter, index) in shownStarters"
          :key="starter.id"
          :class="['flex min-w-0', opening ? fadeUpClasses(index + startersFrom) : '']"
        >
          <AssistantStarterRow
            :label="starter.label"
            :icon="starterIcon(starter.kind)"
            :data-test="starter.dataTest"
            @click="select(starter, index)"
          />
        </li>
      </ul>
    </template>
    <slot />
  </section>
</template>

<script lang="ts">
import { assistantGlyph } from "@/components/ai-assistant/common/glyphs";
import type { AssistantScope, Container, Sid, Starter } from "@/composables/assistant";
import type { IconName } from "@/lib/core/Icon/OIcon.types";
import { trackAssistant, type StarterKind } from "@/services/assistantAnalytics";

export interface AssistantWelcomeProps {
  variant: "compact" | "roomy";
  scope: AssistantScope;
  starters: Starter[];
  loading: boolean;
  /** Plays the opening sequence: mark sparkle, then greeting and cards rise in turn. */
  opening?: boolean;
  /** The telemetry container this welcome renders in. */
  container?: Container;
  sid?: Sid | null;
}

export interface AssistantWelcomeEmits {
  (e: "select-starter", starter: Starter): void;
  (e: "open-chat", target: { sid: Sid } | { chatId: number }): void;
}

/** The empty chat never offers more than this. */
export const WELCOME_STARTERS = 3;

// Once per page session per container, however often the welcome re-renders.
const shown = new Set<string>();

/** Lets a spec start from a fresh session; never called by app code. */
export function resetWelcomeTelemetryForTests(): void {
  shown.clear();
}

// One icon per kind of suggestion, so the cards read at a glance.
const STARTER_ICONS: Record<StarterKind, IconName> = {
  page: assistantGlyph.troubleshoot,
  object: assistantGlyph.explain,
  recent: assistantGlyph.history,
  ingest: assistantGlyph.download,
  learn: assistantGlyph.assistant,
  pack: "package-2",
};

/** The icon a starter card shows for its kind. */
function starterIcon(kind: StarterKind): IconName {
  return STARTER_ICONS[kind];
}
</script>

<script setup lang="ts">
import { computed, useId, watch } from "vue";
import { useStore } from "vuex";

import AssistantSpark from "@/components/ai-assistant/common/AssistantSpark.vue";
import { fadeUpClasses } from "@/components/ai-assistant/common/assistantMotion";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { useI18nTyped } from "@/types/i18n";

import AssistantStarterRow from "./AssistantStarterRow.vue";
import { useGreeting } from "./useGreeting";

const props = withDefaults(defineProps<AssistantWelcomeProps>(), {
  opening: false,
  container: "sidebar",
  sid: null,
});

const emit = defineEmits<AssistantWelcomeEmits>();
const { t } = useI18nTyped();

const slots = defineSlots<{ default?: () => unknown; "before-starters"?: () => unknown }>();

const vuex = useStore();
const { greeting } = useGreeting(
  () => vuex?.state.userInfo?.email,
  () => vuex?.state.userInfo?.given_name,
);
const headingId = `assistant-welcome-${useId()}`;

const fresh = computed(() => props.scope.streamCount === 0);
const shownStarters = computed(() => props.starters.slice(0, WELCOME_STARTERS));
// The offer rises right after the greeting, so the starters follow it.
const startersFrom = computed(() => (slots["before-starters"] ? 2 : 1));

function select(starter: Starter, index: number): void {
  trackAssistant("ai_welcome_starter", { starter_kind: starter.kind, index, via: "click" });
  if (starter.kind === "recent" && starter.sid) return emit("open-chat", { sid: starter.sid });
  if (starter.kind === "recent" && starter.chatId !== undefined)
    return emit("open-chat", { chatId: starter.chatId });
  emit("select-starter", starter);
}

watch(
  () => props.loading,
  (loading) => {
    if (loading || shown.has(props.container)) return;
    shown.add(props.container);
    trackAssistant("ai_welcome_shown", {
      fresh_org: fresh.value,
      starter_kinds:
        props.variant === "compact" ? shownStarters.value.map((starter) => starter.kind) : [],
    });
  },
  { immediate: true },
);
</script>
