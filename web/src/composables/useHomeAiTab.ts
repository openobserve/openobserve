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

import { computed, effectScope, onScopeDispose, shallowRef, watch, type ComputedRef } from "vue";
import { useStore } from "vuex";

import config from "@/aws-exports";
import type { GateCode } from "@/composables/assistant/pure";
import { isFullConfigLoaded } from "@/services/config.queries";
import { menuState } from "@/utils/featureGate";
import { aiTabMode } from "@/views/home/homeState";

/** Whether Home lists its AI tab, by the same rule as the page, and whether the license locks it. */
export function useHomeAiTab(): ComputedRef<{ visible: boolean; locked: boolean }> {
  const store = useStore();
  const gate = shallowRef<GateCode>("loading");
  const readsHistory = shallowRef(false);
  const scope = effectScope();
  onScopeDispose(() => scope.stop());
  // Loaded on demand, so a caller's chunk does not carry the assistant runtime.
  void import("@/composables/assistant").then(
    ({ useAssistantCapability }) => {
      if (!scope.active) return;
      scope.run(() => {
        const capability = useAssistantCapability();
        watch(capability.gate, (value) => (gate.value = value), { immediate: true });
        watch(
          () => capability.value.canReadHistory === true,
          (value) => (readsHistory.value = value),
          { immediate: true },
        );
      });
    },
    () => (gate.value = "unhealthy"),
  );
  return computed(() => {
    const menu = menuState(
      store.state.zoConfig?.features,
      "ai_assistant",
      Boolean(store.state.zoConfig?.ai_enabled),
    );
    const mode = aiTabMode({
      gate: gate.value,
      isEnterprise: config.isEnterprise === "true",
      isCloud: config.isCloud === "true",
      menu,
      configLoaded: isFullConfigLoaded(store.state.zoConfig),
      readsHistory: readsHistory.value,
    });
    return { visible: mode !== "hidden", locked: menu === "locked" };
  });
}
