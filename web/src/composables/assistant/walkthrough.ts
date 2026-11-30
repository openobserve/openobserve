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

import { computed, ref, shallowRef } from "vue";

import type { AssistantWalkthroughHost, Sid } from "./pure";
import { readWalkthrough, writeWalkthrough } from "./prefs";

/** The full page's walkthrough pane: which answer it shows, kept per tab so a reload reopens it. */
export function createWalkthroughHost(options: {
  sid: () => Sid | null;
  userOrgKey: () => string | null;
}): AssistantWalkthroughHost {
  const key = options.userOrgKey();
  const open = ref<{ sid: Sid; turnId: string } | null>(key ? readWalkthrough(key) : null);
  // The pane names a turn of one chat; another chat on screen shows no pane.
  const turnId = computed(() =>
    open.value && open.value.sid === options.sid() ? open.value.turnId : null,
  );

  const revealed = shallowRef<{ callId: string } | null>(null);

  function set(next: string | null): void {
    revealed.value = null;
    const sid = options.sid();
    open.value = sid && next ? { sid, turnId: next } : null;
    const userOrg = options.userOrgKey();
    if (userOrg) writeWalkthrough(userOrg, open.value);
  }

  return {
    turnId,
    entry: shallowRef(null),
    toggle: (id) => set(turnId.value === id ? null : id),
    follow: (id) => {
      if (turnId.value && turnId.value !== id) set(id);
    },
    close: () => set(null),
    reveal: (id, callId) => {
      set(id);
      revealed.value = { callId };
    },
    revealed,
  };
}
