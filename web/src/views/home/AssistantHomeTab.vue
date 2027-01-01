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
  <div
    :class="['relative isolate flex h-full min-h-0 min-w-0', $slots.default && 'overflow-hidden']"
  >
    <aside
      v-if="railShown"
      :aria-label="
        investigate ? t('assistant.history.filter.investigations') : t('assistant.history.title')
      "
      :class="HOME_RAIL_CLASS"
      :data-test="investigate ? 'auto-investigate-chats' : 'assistant-home-chats'"
    >
      <HomeChatsRail
        :investigations="investigate"
        :thread="!!$slots.default"
        @close="emit('close-rail')"
      />
    </aside>
    <!-- overflow-hidden on the root clips a hosted thread's entrance slide, which would flash MainLayout's page scrollbar -->
    <slot v-if="$slots.default" />
    <div
      v-else
      class="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-4 py-4"
      :data-test="investigate ? 'auto-investigate' : 'assistant-home-tab'"
      :data-state="state"
    >
      <div
        class="relative isolate mx-auto flex min-h-0 w-full max-w-5xl min-w-0 flex-1 flex-col justify-center-safe gap-4 max-md:justify-start md:pb-[8vh]"
        :data-test="investigate ? 'auto-investigate-main' : 'assistant-home-main'"
      >
        <AssistantHomeHero
          :keypath="tagline"
          :product="investigating && !investigate ? t('brand.autoInvestigate') : undefined"
          :reserve="taglineReserve"
          :class="['mx-auto w-full', entering && RISE.greeting]"
        >
          <AgentHomeGreeting :investigate="investigate" />
        </AssistantHomeHero>
        <AgentHomeAskNote
          v-if="offReason"
          :reason="offReason"
          :org="org"
          :class="HOME_COLUMN_CLASS"
        />
        <AssistantLauncher
          v-else
          ref="launcher"
          :fixed-agent="investigate ? 'sre' : undefined"
          :ask-placeholder="investigating ? t('autoInvestigate.placeholder') : undefined"
          :class="HOME_COLUMN_CLASS"
        />
        <AgentHomeNoDataNote v-if="noData" :org="org" :class="HOME_COLUMN_CLASS" />
        <!-- Both card sets share one cell, so switching agents keeps the taller set's height and nothing moves -->
        <div v-if="state === 'ai' && !offReason" :class="[HOME_COLUMN_CLASS, 'grid']">
          <AssistantCapabilityCards
            :cards="investigating ? INVESTIGATE_CARDS : homeCards"
            class="col-start-1 row-start-1"
            @select="selectCard"
          />
          <AssistantCapabilityCards
            v-if="!investigate"
            :cards="investigating ? homeCards : INVESTIGATE_CARDS"
            class="invisible col-start-1 row-start-1"
            aria-hidden="true"
            inert
            data-test="assistant-capability-cards-reserve"
          />
        </div>
        <StarterPackCatalogGate v-if="packsShown && !investigate" :org="org">
          <StarterPackOffer
            :key="org"
            :org="org"
            variant="roomy"
            :class="HOME_COLUMN_CLASS"
            @ask="(prompt, chip) => launcher?.fill(prompt, undefined, [chip])"
            @digest="(text) => (packDigest = text)"
          />
        </StarterPackCatalogGate>
        <AssistantNewChatBelow
          v-if="state === 'ai' && !investigate"
          :class="[HOME_COLUMN_CLASS, 'pt-2']"
          @ask="(prompt) => launcher?.send(prompt)"
        />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import {
  computed,
  defineAsyncComponent,
  nextTick,
  onActivated,
  onDeactivated,
  onMounted,
  ref,
} from "vue";
import { useStore } from "vuex";

import AssistantCapabilityCards from "@/components/ai-assistant/welcome/AssistantCapabilityCards.vue";
import AssistantHomeHero from "@/components/ai-assistant/welcome/AssistantHomeHero.vue";
import AssistantLauncher from "@/components/ai-assistant/welcome/AssistantLauncher.vue";
import AssistantNewChatBelow from "@/components/ai-assistant/welcome/AssistantNewChatBelow.vue";
import { packDigestChip, packQuestion } from "@/components/ai-assistant/welcome/starterWelcome";
import {
  CAPABILITY_CARDS,
  INVESTIGATE_CARDS,
  STARTER_PACK_CARD,
  type CapabilityCard,
} from "@/components/ai-assistant/welcome/welcomeContent";
import { STARTER_PACKS_ENABLED } from "@/constants/starterPacks";
import type { AgentId } from "@/composables/assistant";
import useBreakpoint from "@/composables/useBreakpoint";
import { useI18nTyped } from "@/types/i18n";

import AgentHomeAskNote from "./AgentHomeAskNote.vue";
import AgentHomeGreeting from "./AgentHomeGreeting.vue";
import AgentHomeNoDataNote from "./AgentHomeNoDataNote.vue";
import { HOME_RAIL_CLASS } from "./homeState";
import { useAgentHomeState } from "./useAgentHomeState";

const props = defineProps<{
  /** The Investigate page: SRE-only Ask box, investigations rail, no packs or recent chats. */
  investigate?: boolean;
  /** The org holds none of the user's data yet, so a note under the Ask box offers to add some. */
  noData?: boolean;
}>();
// A default slot replaces the main column (a hosted thread); the rail's Close then goes to the host.
const emit = defineEmits<{ "close-rail": [] }>();

const HomeChatsRail = defineAsyncComponent(() => import("./HomeChatsRail.vue"));

// A 0.5s fade-up, none under reduced motion; a literal string so Tailwind emits it.
const RISE = {
  greeting: "motion-safe:animate-[assistant-fade-up_0.5s_ease-out_both]",
} as const;

// The full-page chat's 45 rem column less its composer's own gutter, so the box keeps its width when a chat opens.
const HOME_COLUMN_CLASS = "mx-auto w-full max-w-174";

const { t } = useI18nTyped();
const store = useStore();
const { lgUp } = useBreakpoint();
const { state, offReason, historyOnly } = useAgentHomeState();

const org = computed<string>(() => store.state.selectedOrganization?.identifier ?? "");

// Pack code loads only for an org that can be offered packs, next to a box that can take the question.
const StarterPackCatalogGate = defineAsyncComponent(
  () => import("@/components/starterPacks/StarterPackCatalogGate.vue"),
);
const StarterPackOffer = defineAsyncComponent(
  () => import("@/components/starterPacks/StarterPackOffer.vue"),
);
const packsShown = computed(
  () => STARTER_PACKS_ENABLED && !!org.value && !offReason.value && state.value !== "budget",
);
// An org new enough to be offered packs has no alerts or incidents yet, so the packs take that card's place.
const packDigest = ref<string | null>(null);
const homeCards = computed(() =>
  packDigest.value === null
    ? CAPABILITY_CARDS
    : [STARTER_PACK_CARD, ...CAPABILITY_CARDS.filter(({ id }) => id !== "incident")],
);

// Past chats stay readable without credits or chat access; no agent, Open Source or a loading gate draws no rail.
const railShown = computed(
  () =>
    lgUp.value &&
    (state.value === "ai" || state.value === "budget" || (!props.investigate && historyOnly.value)),
);
onMounted(() => focusAsk());
// A kept-alive return to Home is an arrival too; the first activation follows the mount, which already asked.
let activatedOnce = false;
onActivated(() => {
  if (activatedOnce) focusAsk();
  activatedOnce = true;
});

// The entrance plays once per mount; a kept-alive return re-inserts the nodes, which would replay it.
const entering = ref(true);
onDeactivated(() => (entering.value = false));

const launcher = ref<InstanceType<typeof AssistantLauncher> | null>(null);
// Picking the SRE agent in the pill switches Home's tagline, hint and cards; the greeting stays Home's.
const investigating = computed(() => props.investigate || launcher.value?.agent === "sre");
// Home keeps its tagline's shape with the agent's name and job swapped, so the hero does not reflow on a pick.
const tagline = computed(() => {
  if (props.investigate) return "autoInvestigate.tagline";
  return investigating.value ? "autoInvestigate.homeTagline" : undefined;
});
const taglineReserve = computed(() => {
  if (props.investigate) return undefined;
  return investigating.value
    ? { keypath: "assistant.welcome.tagline" }
    : { keypath: "autoInvestigate.homeTagline", product: t("brand.autoInvestigate") };
});

// The starter card asks what "Ask which fit best" asks, with the same digest chip.
function selectCard(prompt: string, agent: AgentId | undefined, id: CapabilityCard["id"]): void {
  if (id === STARTER_PACK_CARD.id && packDigest.value !== null) {
    launcher.value?.fill(packQuestion(), undefined, [packDigestChip(packDigest.value, t)]);
    return;
  }
  launcher.value?.fill(prompt, agent);
}

function focusAsk(): void {
  void nextTick(() => launcher.value?.focusAsk?.());
}
</script>
