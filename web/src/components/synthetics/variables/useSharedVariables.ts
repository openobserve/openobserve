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

import { ref } from "vue";
import { useStore } from "vuex";
import syntheticsService from "@/services/synthetics";
import type { BrowserCheck, SyntheticsEnvironment, SyntheticsVariable } from "@/types/synthetics";
import { buildResolvedGrouped, knownVariableNames } from "./resolved";

/** The org's environments and global variables, as the editor merges them locally. */
export function useSharedVariables() {
  const store = useStore();
  const environments = ref<SyntheticsEnvironment[]>([]);
  const globals = ref<SyntheticsVariable[]>([]);
  const loaded = ref(false);
  const environmentsLoaded = ref(false);
  const globalsLoaded = ref(false);
  const refreshing = ref(false);
  let inFlight = 0;

  async function refresh() {
    const org = store.state.selectedOrganization.identifier;
    inFlight += 1;
    refreshing.value = true;
    // Settled apart: a role that cannot list environments still reads the open global list.
    const [envs, vars] = await Promise.allSettled([
      syntheticsService.listEnvironments(org),
      syntheticsService.listGlobalVariables(org),
    ]);
    environments.value = envs.status === "fulfilled" ? (envs.value.data ?? []) : [];
    globals.value = vars.status === "fulfilled" ? (vars.value.data ?? []) : [];
    // Costs the editor a hint, never the author's work.
    loaded.value = envs.status === "fulfilled" || vars.status === "fulfilled";
    environmentsLoaded.value = envs.status === "fulfilled";
    globalsLoaded.value = vars.status === "fulfilled";
    inFlight -= 1;
    refreshing.value = inFlight > 0;
  }

  /** Every name the check resolves; undefined while a tier it uses cannot be read, as a name may be there. */
  function knownNamesFor(
    check: Pick<BrowserCheck, "environments" | "variables" | "secrets">,
  ): Set<string> | undefined {
    const selected = check.environments ?? [];
    const listed = new Set(environments.value.map((env) => env.id));
    if (!environmentsLoaded.value || !globalsLoaded.value) return undefined;
    if (!selected.every((id) => listed.has(id))) return undefined;
    return knownVariableNames(
      buildResolvedGrouped(environments.value, globals.value, selected, [
        ...(check.variables ?? []),
        ...(check.secrets ?? []),
      ]),
    );
  }

  return {
    environments,
    globals,
    loaded,
    environmentsLoaded,
    refreshing,
    refresh,
    knownNamesFor,
  };
}
