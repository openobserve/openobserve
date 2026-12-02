// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { useQueries, useQuery } from "@tanstack/vue-query";
import { computed, type ComputedRef, type Ref } from "vue";
import { useStore } from "vuex";

import {
  isHelperChat,
  runAgentKey,
  useAssistantCapability,
  useAssistantHistory,
  useAssistantStore,
  type Sid,
} from "@/composables/assistant";
import { queryClient } from "@/composables/query/queryClient";
import { assistantChatQuery, assistantChatsQuery } from "@/services/assistant.queries";
import type { ChatMessage } from "@/ts/interfaces/chat";

import {
  highlightParts,
  messageSnippet,
  PEEK_LIMIT,
  snippetOf,
  titleWindow,
  turnTexts,
  type TextPart,
} from "./chatSearch";

export interface ChatSearchResult {
  sid: Sid;
  updatedAt: number;
  title: TextPart[];
  snippet: TextPart[] | null;
}

export interface ChatSearch {
  query: ComputedRef<string>;
  results: ComputedRef<ChatSearchResult[]>;
  loading: ComputedRef<boolean>;
  /** The server's own search answers; else titles and this browser's messages are matched. */
  onServer: ComputedRef<boolean>;
  /** Older pages are unread, so a miss may still be there. */
  titlesOnly: ComputedRef<boolean>;
  /** No read is in flight and no previous query's rows stand in. */
  settled: ComputedRef<boolean>;
}

export const SEARCH_DEBOUNCE_MS = 200;

/** Results drawn at once; Load older and a narrower query reach the rest. */
export const RESULT_CAP = 100;

type Match = Pick<ChatSearchResult, "sid" | "updatedAt"> & { title: string };

/** Matches chats against the typed text without touching the list's stored filter. */
export function useChatSearch(
  text: Ref<string>,
  active: Ref<boolean>,
  investigationsOnly: () => boolean,
): ChatSearch {
  const history = useAssistantHistory();
  const store = useAssistantStore();
  const capability = useAssistantCapability();
  const vuex = useStore();
  const org = () => vuex.state.selectedOrganization?.identifier ?? "";

  const query = computed(() => text.value.trim());
  const onServer = computed(
    () => !!query.value && serverSearch(capability.value, investigationsOnly()),
  );
  const served = useQuery(
    computed(() => ({
      ...assistantChatsQuery(org(), undefined, query.value || undefined),
      enabled: active.value && onServer.value,
    })),
    queryClient,
  );
  const titlesOnly = computed(() => !onServer.value && history.hasMore.value);
  const loading = computed(() => {
    if (onServer.value) return !served.data.value && !served.isError.value;
    const status = history.listState.value.status;
    return (status === "loading" || status === "idle") && !history.rows.value.length;
  });

  // A chat opened in this browser keeps its messages, so its snippet comes from them; others match by title.
  const messagesBySid = computed(() => {
    const map = new Map<Sid, readonly ChatMessage[]>();
    for (const record of history.localRecords())
      if (record.sessionId) map.set(record.sessionId as Sid, record.messages);
    for (const [sid, session] of Object.entries(store.state.sessions))
      if (session?.messages.length) map.set(sid as Sid, session.messages);
    return map;
  });

  const matched = computed<Match[]>(() => {
    const needle = query.value.toLowerCase();
    if (onServer.value)
      return (served.data.value?.chats ?? [])
        .filter((chat) => !isHelperChat({ title: chat.title, agentType: chat.agent_type }))
        .map((chat) => ({
          sid: chat.session_id as Sid,
          title: chat.title,
          updatedAt: Math.floor(chat.updated_at / 1_000),
        }));
    const only = investigationsOnly();
    return history.rows.value
      .filter((row) => !only || runAgentKey(row.agentType) === "investigator")
      .filter(
        (row) =>
          !needle ||
          String(row.title).toLowerCase().includes(needle) ||
          (!only &&
            !!messagesBySid.value
              .get(row.sid)
              ?.some((message) => String(message.content).toLowerCase().includes(needle))),
      )
      .map((row) => ({ sid: row.sid, title: String(row.title), updatedAt: row.updatedAt }));
  });

  const hasTitleHit = (title: string) => title.toLowerCase().includes(query.value.toLowerCase());
  // A server match whose title hides the hit reads its chat, so the row can show where it matched.
  const peekSids = computed(() =>
    onServer.value
      ? matched.value
          .filter((match) => !hasTitleHit(match.title) && !messagesBySid.value.has(match.sid))
          .slice(0, PEEK_LIMIT)
          .map((match) => match.sid)
      : [],
  );
  const peeks = useQueries(
    {
      queries: () =>
        peekSids.value.map((sid) => ({
          ...assistantChatQuery(org(), sid),
          enabled: active.value,
        })),
    },
    queryClient,
  );
  const peekedTexts = computed(() => {
    const map = new Map<Sid, string[]>();
    peekSids.value.forEach((sid, index) => {
      const turns = peeks.value[index]?.data?.turns;
      if (turns) map.set(sid, turnTexts(turns));
    });
    return map;
  });

  function snippetFor(sid: Sid): string | null {
    if (!query.value) return null;
    const messages = messagesBySid.value.get(sid);
    if (messages) return messageSnippet(messages, query.value);
    for (const found of peekedTexts.value.get(sid) ?? []) {
      const snippet = snippetOf(found, query.value);
      if (snippet) return snippet;
    }
    return null;
  }

  const results = computed<ChatSearchResult[]>(() =>
    matched.value.slice(0, RESULT_CAP).map((match) => {
      const snippet = snippetFor(match.sid);
      return {
        sid: match.sid,
        updatedAt: match.updatedAt,
        title: highlightParts(titleWindow(match.title, query.value), query.value),
        snippet: snippet ? highlightParts(snippet, query.value) : null,
      };
    }),
  );

  // keepPreviousData shows the last query's server rows while the new one loads.
  const settled = computed(
    () => !loading.value && !(onServer.value && served.isPlaceholderData.value),
  );

  return { query, results, loading, onServer, titlesOnly, settled };
}

/** Whether a non-empty query goes to the server's own search. */
export function serverSearch(
  capability: { persistence: boolean; historySearch?: boolean },
  investigationsOnly: boolean,
): boolean {
  return !investigationsOnly && capability.persistence && capability.historySearch === true;
}

/** The length bucket a search event reports instead of the query itself. */
export function searchLengthBucket(q: string): "1_20" | "21_100" | "101_500" | "500_plus" {
  if (q.length <= 20) return "1_20";
  if (q.length <= 100) return "21_100";
  return q.length <= 500 ? "101_500" : "500_plus";
}
