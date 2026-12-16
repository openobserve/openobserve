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

import type { GenAiAgentListItem } from "@/services/gen-ai-agent-mapping.service";
import type { SelectOption } from "@/lib/forms/Select/OSelect.types";
import { raw, type I18nText } from "@/types/i18n";
import { ALL_AGENTS_VALUE } from "@/plugins/traces/llmAgentFilter";

/** Cascade sentinel for an agent row with no env or version. */
export const UNSET = "__unset__";

/** Agents a trace page can scope to: one seen on a logs or metrics stream has no traces to show. */
export function isTraceAgent(agent: Pick<GenAiAgentListItem, "source_stream_type">): boolean {
  return (agent.source_stream_type ?? "traces") === "traces";
}

/** OpenObserve writes its own LLM calls (e.g. the eval judge) to `_`-prefixed internal streams, so they never hold a customer's agents. */
export function isUserStream(stream: string): boolean {
  return !!stream && !stream.startsWith("_");
}

/** Agents the scope row can offer: picking one sets the page's stream, so it must be a customer trace stream. */
export function scopeAgents(agents: readonly GenAiAgentListItem[]): GenAiAgentListItem[] {
  return agents.filter((a) => isTraceAgent(a) && isUserStream(a.source_stream));
}

export const envOf = (a: GenAiAgentListItem): string => a.env ?? UNSET;
export const versionOf = (a: GenAiAgentListItem): string => a.version ?? UNSET;

export interface ScopeOptionLabels {
  allAgents: I18nText;
  allEnvs: I18nText;
  allVersions: I18nText;
  noEnv: I18nText;
  noVersion: I18nText;
}

export interface ScopeSelection {
  /** ALL_AGENTS_VALUE for every env. */
  env: string;
  /** "" or ALL_AGENTS_VALUE when no agent is picked. */
  agentName: string;
  /** The stream the row is on; "" when it has no stream select, so agents come from every stream. */
  agentStream: string;
  /** Each level filters on its own (Quality): versions offer "All" too, and the no-env / no-version bucket is left out, as exact-match APIs cannot filter on it. */
  independentLevels?: boolean;
}

export interface ScopeControls {
  envOptions: SelectOption[];
  showEnv: boolean;
  /** "All agents" first, then one option per agent name, newest first; registered ids ride along as `agentIds`. */
  agentOptions: SelectOption[];
  versionOptions: SelectOption[];
  showVersion: boolean;
}

function newestFirst(rows: GenAiAgentListItem[], key: (a: GenAiAgentListItem) => string): string[] {
  const latest = new Map<string, number>();
  for (const a of rows) latest.set(key(a), Math.max(latest.get(key(a)) ?? 0, a.last_seen ?? 0));
  return [...latest.keys()].sort((a, b) => (latest.get(b) ?? 0) - (latest.get(a) ?? 0));
}

/** What the scope row shows for this data, narrowing Stream → Agent → Env → Version: each control lists only what the ones before it allow. */
export function scopeControls(
  allAgents: readonly GenAiAgentListItem[],
  sel: ScopeSelection,
  labels: ScopeOptionLabels,
): ScopeControls {
  const all = scopeAgents(allAgents);
  const agents = sel.agentStream ? all.filter((a) => a.source_stream === sel.agentStream) : all;
  const picked = sel.agentName && sel.agentName !== ALL_AGENTS_VALUE ? sel.agentName : "";
  const pickedRows = picked ? agents.filter((a) => a.name === picked) : [];

  const idsByName = new Map<string, string[]>();
  for (const a of agents) {
    if (!a.id || a.id === a.name) continue;
    const ids = idsByName.get(a.name) ?? [];
    if (!ids.includes(a.id)) ids.push(a.id);
    idsByName.set(a.name, ids);
  }
  const agentOptions: SelectOption[] = [
    { label: labels.allAgents, value: ALL_AGENTS_VALUE },
    ...newestFirst(agents, (a) => a.name).map((name) => {
      const ids = idsByName.get(name);
      return ids
        ? {
            label: raw(name),
            value: name,
            agentIds: ids,
            subLabel: raw(ids.join(", ")),
            searchText: `${name} ${ids.join(" ")}`,
          }
        : { label: raw(name), value: name };
    }),
  ];

  const envs = [...new Set((picked ? pickedRows : agents).map(envOf))].sort((a, b) =>
    a === UNSET ? 1 : b === UNSET ? -1 : a.localeCompare(b),
  );
  // A picked agent's scope is one env's variant, so "All envs" only applies without one.
  const allEnvs = !picked || sel.independentLevels;
  const envOptions: SelectOption[] = [
    ...(allEnvs ? [{ label: labels.allEnvs, value: ALL_AGENTS_VALUE }] : []),
    ...envs
      .filter((e) => !sel.independentLevels || e !== UNSET)
      .map((e) => ({ label: e === UNSET ? labels.noEnv : raw(e), value: e })),
  ];

  const envFilter = sel.env && sel.env !== ALL_AGENTS_VALUE ? sel.env : null;
  const variants = envFilter ? pickedRows.filter((a) => envOf(a) === envFilter) : pickedRows;
  const versions = newestFirst(variants, versionOf);
  const versionOptions: SelectOption[] = [
    ...(sel.independentLevels || versions.length > 1
      ? [{ label: labels.allVersions, value: ALL_AGENTS_VALUE }]
      : []),
    ...versions
      .filter((v) => !sel.independentLevels || v !== UNSET)
      .map((v) => ({ label: v === UNSET ? labels.noVersion : raw(v), value: v })),
  ];

  return {
    envOptions,
    showEnv: envs.length > 1,
    agentOptions,
    versionOptions,
    showVersion: versions.length > 1,
  };
}

/** The stream a picked agent opens on: the current one when it reports there, else its newest. */
export function agentStreamFor(
  agents: readonly GenAiAgentListItem[],
  name: string,
  current: string,
): string {
  const rows = scopeAgents(agents).filter((a) => a.name === name);
  if (rows.some((a) => a.source_stream === current)) return current;
  return (
    [...rows].sort((a, b) => (b.last_seen ?? 0) - (a.last_seen ?? 0))[0]?.source_stream ?? current
  );
}

/** Newest agent activity per customer trace stream. */
function agentStreamTraffic(agents: readonly GenAiAgentListItem[]): Record<string, number> {
  const traffic: Record<string, number> = {};
  for (const a of scopeAgents(agents)) {
    traffic[a.source_stream] = Math.max(traffic[a.source_stream] ?? 0, a.last_seen ?? 0);
  }
  return traffic;
}

/** The stream with the newest traffic; never an internal stream unless it is the only one. */
export function defaultLlmStream(
  streams: readonly string[],
  lastTraffic: Record<string, number> = {},
): string {
  const user = streams.filter(isUserStream);
  const newest = [...user].sort((a, b) => (lastTraffic[b] ?? 0) - (lastTraffic[a] ?? 0))[0];
  return newest ?? streams[0] ?? "";
}

/** Agent activity decides when an agent reports on a listed stream, else the streams' own stats. */
export function defaultStreamFor(
  streams: readonly string[],
  agents: readonly GenAiAgentListItem[],
  fallbackTraffic: Record<string, number> = {},
): string {
  const traffic = agentStreamTraffic(agents);
  const listed = Object.keys(traffic).some((s) => streams.includes(s));
  return defaultLlmStream(streams, listed ? traffic : fallbackTraffic);
}
