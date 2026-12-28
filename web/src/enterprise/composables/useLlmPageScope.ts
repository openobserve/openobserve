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

import { computed, ref, watch } from "vue";
import { useStore } from "vuex";
import type { TranslateFn } from "@/types/i18n";
import genAiAgentMappingService, {
  type GenAiAgentListItem,
} from "@/services/gen-ai-agent-mapping.service";
import { agentsApiAvailable, isTraceAgent, useLlmTraceStreams } from "./useLlmTraceStreams";
import {
  ALL_AGENTS_VALUE,
  buildAgentIdentityFilter,
  buildEnvTraceFilter,
} from "@/plugins/traces/llmAgentFilter";
import { envOf, UNSET } from "./aiScopeOptions";

export function useLlmPageScope(t: TranslateFn) {
  const store = useStore();
  const stream = ref("");
  const agentName = ref<string | null>(null);
  /** ALL_AGENTS_VALUE for every env. */
  const env = ref<string>(ALL_AGENTS_VALUE);
  const agents = ref<GenAiAgentListItem[]>([]);
  let agentsLoaded = false;
  const { availableStreams, ensureStreamsLoaded } = useLlmTraceStreams(stream, t);

  // An env the stream's agents never report would filter the page with no env picker to clear it.
  function dropUnreportedEnv() {
    if (env.value === ALL_AGENTS_VALUE) return;
    const reported = agents.value.some(
      (a) => a.source_stream === stream.value && envOf(a) === env.value,
    );
    if (!reported) env.value = ALL_AGENTS_VALUE;
  }

  async function load(start: number, end: number) {
    await ensureStreamsLoaded();
    await loadAgents(start, end);
    agentsLoaded = true;
    dropUnreportedEnv();
  }

  async function loadAgents(start: number, end: number) {
    if (!agentsApiAvailable()) {
      agents.value = [];
      return;
    }
    try {
      agents.value = (
        await genAiAgentMappingService.listAgents(
          store.state.selectedOrganization?.identifier ?? "",
          start,
          end,
        )
      ).agents.filter(isTraceAgent);
    } catch {
      // No agent mapping on this edition: the stream alone scopes the page.
      agents.value = [];
    }
  }

  const agentNames = computed(() => [
    ...new Set(agents.value.filter((a) => a.source_stream === stream.value).map((a) => a.name)),
  ]);
  // An agent picked on another stream does not scope this one: drop it.
  watch(stream, () => {
    if (agentName.value && !agentNames.value.includes(agentName.value)) agentName.value = null;
    if (agentsLoaded) dropUnreportedEnv();
  });
  const scope = computed(() =>
    [
      // The picked agent's subagents count toward it, as on the Insights dashboard.
      agentName.value
        ? buildAgentIdentityFilter(
            agentName.value,
            agents.value.find(
              (a) => a.source_stream === stream.value && a.name === agentName.value,
            ),
          )
        : "",
      env.value !== ALL_AGENTS_VALUE ? buildEnvTraceFilter(env.value, UNSET) : "",
    ]
      .filter(Boolean)
      .join(" AND "),
  );

  return { stream, agentName, env, agents, availableStreams, agentNames, scope, load };
}
