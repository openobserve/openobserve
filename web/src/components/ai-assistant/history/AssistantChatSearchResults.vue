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
  <div class="flex min-w-0 flex-col" data-test="assistant-chat-search-body">
    <p class="sr-only" aria-live="polite" data-test="assistant-chat-search-line">
      {{ countLine }}
    </p>
    <div
      v-if="search.loading.value"
      :class="['flex flex-col', dense ? '' : 'gap-2']"
      data-test="assistant-chat-search-skeleton"
    >
      <template v-if="dense">
        <div v-for="n in 4" :key="n" class="flex h-8 items-center ps-3 pe-2">
          <OSkeleton type="text" :class="SKELETON_WIDTHS[n % SKELETON_WIDTHS.length]" />
        </div>
      </template>
      <template v-else>
        <OSkeleton v-for="n in 4" :key="n" type="rect" class="h-10 w-full" />
      </template>
    </div>
    <OEmptyState
      v-else-if="!search.results.value.length"
      size="inline"
      :backdrop="false"
      :icon="search.query.value ? undefined : 'chat'"
      :title="
        search.query.value
          ? t('assistant.history.noMatch', { q: raw(search.query.value) })
          : t('assistant.history.empty.title')
      "
      :description="
        search.query.value && search.titlesOnly.value
          ? t('assistant.history.titlesOnly')
          : undefined
      "
      data-test="assistant-chat-search-empty"
    />
    <ul
      v-else
      :id="listId"
      role="listbox"
      :aria-label="t('assistant.history.title')"
      :class="['flex flex-col', !dense && '-mx-2']"
      data-test="assistant-chat-search-results"
    >
      <AssistantChatSearchResult
        v-for="(result, index) in search.results.value"
        :id="`${listId}-${index}`"
        :key="result.sid"
        :result="result"
        :active="index === active"
        :now="now"
        :dense="dense"
        @point="active = index"
        @choose="choose(index)"
      />
    </ul>
    <div
      v-if="history.hasMore.value && !search.loading.value && !search.onServer.value"
      class="flex items-center gap-1 pt-2"
    >
      <OText v-if="search.query.value && search.titlesOnly.value" variant="meta" as="span">
        {{ t("assistant.history.titlesOnly") }} ·
      </OText>
      <OButton
        variant="ghost-primary"
        size="xs"
        data-test="assistant-chat-search-load-older"
        @click="history.loadOlder()"
      >
        {{ t("assistant.history.loadOlder") }}
      </OButton>
    </div>
  </div>
</template>

<script lang="ts">
import type { Sid } from "@/composables/assistant";

export interface AssistantChatSearchResultsProps {
  text: string;
  /** Reads run only while the search is shown. */
  open: boolean;
  /** `rail` routes a chosen chat to the full view; `panel` opens it in the list's container. */
  mode?: "panel" | "rail";
  windowSid?: Sid | null;
  /** Only investigations, matched by title in this browser. */
  investigationsOnly?: boolean;
  /** In the chat list, where the matches replace the rows. */
  dense?: boolean;
}

const SKELETON_WIDTHS = ["w-3/4", "w-1/2", "w-2/3", "w-3/5"];
</script>

<script setup lang="ts">
import { computed, nextTick, ref, toRef, useId, watch } from "vue";

import { useAssistantHistory } from "@/composables/assistant";
import OButton from "@/lib/core/Button/OButton.vue";
import OEmptyState from "@/lib/core/EmptyState/OEmptyState.vue";
import OText from "@/lib/core/Typography/OText.vue";
import OSkeleton from "@/lib/feedback/Skeleton/OSkeleton.vue";
import { raw, useI18nTyped } from "@/types/i18n";

import AssistantChatSearchResult from "./AssistantChatSearchResult.vue";
import { useChatSearch } from "./useChatSearch";
import { useOpenChat } from "./useOpenChat";

const props = withDefaults(defineProps<AssistantChatSearchResultsProps>(), {
  mode: "rail",
  windowSid: null,
  investigationsOnly: false,
  dense: false,
});

const emit = defineEmits<{
  "update:text": [text: string];
  /** A chat was picked, before it opens; a dialog closes here. */
  chose: [];
  opened: [sid: Sid];
}>();

const { t } = useI18nTyped();
const history = useAssistantHistory();
const openChat = useOpenChat();
const listId = `assistant-chat-search-${useId()}`;
const active = ref(0);
const enterPending = ref(false);
const now = ref(Date.now());

const search = useChatSearch(
  toRef(props, "text"),
  toRef(props, "open"),
  () => props.investigationsOnly,
);

const activeId = computed(() =>
  search.results.value.length
    ? `${listId}-${Math.min(active.value, search.results.value.length - 1)}`
    : undefined,
);
const expanded = computed(() => search.results.value.length > 0);
const countLine = computed(() => {
  if (!search.query.value || search.loading.value) return "";
  const count = search.results.value.length;
  return count
    ? t("assistant.history.matchCount", { count }, count)
    : t("assistant.history.noMatch", { q: raw(search.query.value) });
});

const resultSids = computed(() => search.results.value.map((result) => result.sid));
// Snippets and streamed messages recompute the rows; only a new query or row set moves the highlight.
watch([search.query, () => resultSids.value.join("\n")], ([q], [prevQ, prevSids]) => {
  const keep =
    q === prevQ ? resultSids.value.indexOf(prevSids.split("\n")[active.value] as Sid) : -1;
  active.value = Math.max(keep, 0);
});
watch(
  () => props.text,
  () => (enterPending.value = false),
);
watch(search.settled, (ready) => ready && enterPending.value && chooseActive());
watch(
  () => props.open,
  (open) => {
    if (!open) return;
    now.value = Date.now();
    active.value = 0;
    enterPending.value = false;
    history.ensureLoaded();
  },
  { immediate: true },
);

function onKey(event: KeyboardEvent): void {
  if (event.isComposing) return;
  const count = search.results.value.length;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    if (!count) return;
    const step = event.key === "ArrowDown" ? 1 : -1;
    active.value = (active.value + step + count) % count;
    scrollActive();
  } else if (event.key === "Enter") {
    event.preventDefault();
    void enter((event.target as HTMLInputElement | null)?.value);
  }
}

// Enter can land inside the input debounce; the typed text, not the last emitted one, picks the chat.
async function enter(typed: string | undefined): Promise<void> {
  if (typed !== undefined && typed !== props.text) {
    emit("update:text", typed);
    await nextTick();
  }
  chooseActive();
}

function chooseActive(): void {
  enterPending.value = !search.settled.value;
  const count = search.results.value.length;
  if (!enterPending.value && count) void choose(Math.min(active.value, count - 1));
}

function scrollActive(): void {
  requestAnimationFrame(() =>
    document.getElementById(`${listId}-${active.value}`)?.scrollIntoView({ block: "nearest" }),
  );
}

async function choose(index: number): Promise<void> {
  const sid = search.results.value[index]?.sid;
  if (!sid) return;
  emit("chose");
  await openChat(sid, { mode: props.mode, windowSid: props.windowSid }, (opened) =>
    emit("opened", opened),
  );
}

defineExpose({ onKey, activeId, expanded, listId });
</script>
