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

import { computed, type ComputedRef } from "vue";
import { useStore } from "vuex";

import { runtimeHandle } from "@/composables/assistant/pure";
import { menuState } from "@/utils/featureGate";

/** Whether the user can start an assistant chat by the header button's rule: license and gate. */
export function useAutobotAvailable(): ComputedRef<boolean> {
  const store = useStore();
  const runtime = runtimeHandle();
  return computed(
    () =>
      menuState(
        store.state.zoConfig?.features,
        "ai_assistant",
        Boolean(store.state.zoConfig?.ai_enabled),
      ) === "enabled" &&
      (runtime.value?.capability.assistantCanChat.value ?? false),
  );
}
