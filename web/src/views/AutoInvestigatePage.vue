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
  <AssistantHomeTab investigate @close-rail="threadShown && threadView?.focusEntry()">
    <template v-if="threadShown" #default>
      <AssistantView
        ref="threadView"
        :chat-id="threadId"
        bare
        class="h-full min-h-0 min-w-0 flex-1"
        data-test="auto-investigate-thread"
      />
    </template>
  </AssistantHomeTab>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, ref } from "vue";
import { useRoute } from "vue-router";

import { threadHost, threadParam } from "@/composables/assistant/pure";

import AssistantHomeTab from "./home/AssistantHomeTab.vue";
import { useAgentHomeState } from "./home/useAgentHomeState";
import { useThreadUrlSync } from "./home/useThreadUrl";

const ROUTE_NAME = "autoInvestigate";

const AssistantView = defineAsyncComponent(() => import("./AssistantView.vue"));

const { state } = useAgentHomeState();

// Past chats stay readable with the credits used up; a thread opens only for an agent or a budget state.
const chatsOn = computed(() => state.value === "ai" || state.value === "budget");

// A chat sent or picked here opens on this page, as `?thread=` does on Home, so the Investigations rail stays beside it.
const route = useRoute();
const threadId = computed(() => (route.name === ROUTE_NAME ? threadParam(route.query) : null));
const threadShown = computed(() => threadId.value !== null && chatsOn.value);
const threadView = ref<{ focusEntry(): void } | null>(null);
threadHost.value = ROUTE_NAME;
onBeforeUnmount(() => (threadHost.value = "home"));
useThreadUrlSync(import("@/composables/assistant"), ROUTE_NAME);
</script>
