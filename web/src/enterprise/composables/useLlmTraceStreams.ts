// Copyright 2026 OpenObserve Inc.

// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.

// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

// Shared LLM trace-stream loader, extracted verbatim from
// SessionsList.vue's loadTraceStreams/ensureStreamsLoaded so Behavior,
// Sessions, and LLM Insights pages share one implementation. The filter and
// error handling are the original's — do not "improve" them here.

import { getCurrentScope, onScopeDispose, ref, type Ref } from "vue";
import type { TranslateFn } from "@/types/i18n";
import useStreams from "@/composables/useStreams";
import { useStore } from "vuex";
import { queryClient } from "@/composables/query/queryClient";
import { genAiAgentsQuery } from "@/services/gen-ai-agent-mapping.queries";
import config from "@/aws-exports";
import { defaultLlmStream, defaultStreamFor } from "./aiScopeOptions";

export { defaultLlmStream, isTraceAgent } from "./aiScopeOptions";

/** The gen_ai agents API exists only in enterprise and cloud builds; OSS would 404 on every call. */
export function agentsApiAvailable(): boolean {
  return config.isEnterprise === "true" || config.isCloud === "true";
}

export function useLlmTraceStreams(activeStream: Ref<string>, t: TranslateFn) {
  const { getStreams } = useStreams(t);
  const store = useStore();

  const availableStreams = ref<string[]>([]);
  const streamsLoaded = ref(false);
  let disposed = false;
  if (getCurrentScope()) onScopeDispose(() => (disposed = true));

  // Load the trace-stream list at most once per mount. Both the initial
  // mount and the (parent-driven) session load await the SAME promise, so a
  // load can neither race ahead of the stream list nor trigger a second
  // stream fetch.
  let streamsPromise: Promise<void> | null = null;
  function ensureStreamsLoaded(): Promise<void> {
    if (!streamsPromise) streamsPromise = loadTraceStreams();
    return streamsPromise;
  }

  async function loadTraceStreams() {
    streamsLoaded.value = false;
    try {
      const res: any = await getStreams("traces", false, false);
      if (disposed) return;
      const list = res?.list || [];
      const llmStreams = list.filter((stream: any) => stream?.settings?.is_llm_stream !== false);
      availableStreams.value = llmStreams.map((stream: any) => stream.name);
      if (!availableStreams.value.includes(activeStream.value)) {
        const busiest = await busiestAgentStream(
          store.state.selectedOrganization?.identifier ?? "",
          availableStreams.value,
          lastTrafficByStream(llmStreams),
        );
        if (disposed) return;
        // A stream picked while the agents were read wins over the default.
        if (!availableStreams.value.includes(activeStream.value)) activeStream.value = busiest;
      }
    } catch (e) {
      console.error("Error loading trace streams:", e);
      availableStreams.value = [];
      activeStream.value = "";
    } finally {
      streamsLoaded.value = true;
    }
  }

  return { availableStreams, streamsLoaded, loadTraceStreams, ensureStreamsLoaded };
}

/** Newest event time per stream, from the stream list's stats. */
export function lastTrafficByStream(
  list: ReadonlyArray<{ name?: unknown; stats?: { doc_time_max?: unknown } }>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const stream of list) {
    if (typeof stream.name !== "string") continue;
    const max = Number(stream.stats?.doc_time_max ?? 0);
    out[stream.name] = Number.isFinite(max) ? max : 0;
  }
  return out;
}

/** Newest agent activity per stream: a broad trace stream with a few LLM spans loses to the agent's own stream. */
export async function busiestAgentStream(
  org: string,
  streams: string[],
  fallbackTraffic: Record<string, number> = {},
): Promise<string> {
  const end = Date.now() * 1000;
  const start = end - 24 * 3600 * 1_000_000;
  try {
    if (!org || !agentsApiAvailable()) throw new Error("no agents api");
    const { agents } = await queryClient.fetchQuery(genAiAgentsQuery(org, start, end));
    return defaultStreamFor(streams, agents ?? [], fallbackTraffic);
  } catch {
    // Without agent mapping, the stream list's own stats decide.
  }
  return defaultLlmStream(streams, fallbackTraffic);
}
