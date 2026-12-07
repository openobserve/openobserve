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

import { useQuery } from "@tanstack/vue-query";
import { computed } from "vue";
import { useStore } from "vuex";

import { useAssistantHistory, useAssistantStore, type HistoryRow } from "@/composables/assistant";
import { queryClient } from "@/composables/query/queryClient";
import { assistantActiveChatsQuery } from "@/services/assistant.queries";

import { liveChatStatus, type ChatStatus } from "./chatStatus";

/** A row's status with a stale "answering" summary settled by the live active-chats read. */
export function useLiveChatStatus(): (row: HistoryRow) => ChatStatus | null {
  const store = useAssistantStore();
  const history = useAssistantHistory();
  const vuex = useStore();
  const org = computed<string>(() => vuex?.state.selectedOrganization?.identifier ?? "");
  // The runtime keeps this read fresh on its own observer; this one only shares its cache.
  const active = useQuery(
    computed(() => ({
      ...assistantActiveChatsQuery(org.value, false),
      enabled: history.mode.value === "server" && !!org.value,
    })),
    queryClient,
  );
  const activeSids = computed(() => {
    const chats = active.data.value?.chats;
    if (!chats) return null;
    return new Set(
      chats.filter((chat) => chat.active_turn === true).map((chat) => chat.session_id),
    );
  });
  return (row) => liveChatStatus(row, store.state.sessions[row.sid]?.turn, activeSids.value);
}
