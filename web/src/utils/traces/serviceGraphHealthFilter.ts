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

import {
  serviceHealthFromErrorRate,
  serviceNodeErrorRate,
  type ServiceHealthStatus,
} from "./serviceHealth";
import { hasNoTier, isSilent, type TopologyStateFields } from "./serviceGraphStates";

export const HEALTH_TIERS: readonly ServiceHealthStatus[] = [
  "healthy",
  "degraded",
  "warning",
  "critical",
];

/** The health chips: the four tiers, then Silent, which a node carries beside its tier. */
export type HealthFilterKey = ServiceHealthStatus | "silent";
export const HEALTH_FILTER_KEYS: readonly HealthFilterKey[] = [...HEALTH_TIERS, "silent"];

export const ENTITY_KINDS = [
  "service",
  "database",
  "queue",
  "external",
  "rpc",
  "agent",
  "tool",
  "model",
] as const;

export type EntityKind = (typeof ENTITY_KINDS)[number];

export interface ServiceGraphNode extends TopologyStateFields {
  id: string;
  label: string;
  service_type?: string | null;
  is_group?: boolean;
  error_rate?: number | null;
  errors?: number | null;
  requests?: number | null;
  value?: number | null;
}

export interface ServiceGraphEdge {
  from: string | null;
  to: string;
}

export interface ServiceGraphFilterInput<N extends ServiceGraphNode, E extends ServiceGraphEdge> {
  nodes: N[];
  edges: E[];
}

export interface ServiceGraphFilterOptions {
  search?: string;
  tiers?: readonly HealthFilterKey[];
}

export const nodeHealthTier = (node: ServiceGraphNode): ServiceHealthStatus =>
  serviceHealthFromErrorRate(serviceNodeErrorRate(node));

/** Real nodes per health chip; boundary group nodes stand for many and are skipped. */
export function countNodesByHealth(
  nodes: readonly ServiceGraphNode[],
): Record<HealthFilterKey, number> {
  const counts = { healthy: 0, degraded: 0, warning: 0, critical: 0, silent: 0 };
  for (const node of nodes) {
    if (node.is_group) continue;
    if (isSilent(node)) counts.silent++;
    if (!hasNoTier(node)) counts[nodeHealthTier(node)]++;
  }
  return counts;
}

/** Real nodes per kind; a node with no known `service_type` is an instrumented service. */
export function countNodesByKind(
  nodes: readonly ServiceGraphNode[],
): Record<EntityKind | "total", number> {
  const counts: Record<EntityKind | "total", number> = {
    service: 0,
    database: 0,
    queue: 0,
    external: 0,
    rpc: 0,
    agent: 0,
    tool: 0,
    model: 0,
    total: 0,
  };
  for (const node of nodes) {
    if (node.is_group) continue;
    const kind = ENTITY_KINDS.find((k) => k !== "service" && k === node.service_type) ?? "service";
    counts[kind]++;
    counts.total++;
  }
  return counts;
}

/**
 * Keeps edges whose endpoints pass every active rule (each rule needs one matching endpoint),
 * then nodes on kept edges; with a health filter, matching isolated nodes stay too.
 */
export function filterServiceGraph<N extends ServiceGraphNode, E extends ServiceGraphEdge>(
  graph: ServiceGraphFilterInput<N, E>,
  { search = "", tiers = [] }: ServiceGraphFilterOptions,
): ServiceGraphFilterInput<N, E> {
  const needle = search.trim().toLowerCase();
  const tierSet = new Set(tiers);
  if (!needle && tierSet.size === 0) return { nodes: [...graph.nodes], edges: [...graph.edges] };

  const bySearch = needle
    ? new Set(graph.nodes.filter((n) => n.label.toLowerCase().includes(needle)).map((n) => n.id))
    : null;
  const matchesChip = (n: N) =>
    (tierSet.has("silent") && isSilent(n)) || (!hasNoTier(n) && tierSet.has(nodeHealthTier(n)));
  const byHealth = tierSet.size
    ? new Set(graph.nodes.filter((n) => !n.is_group && matchesChip(n)).map((n) => n.id))
    : null;
  const passes = (ids: Set<string> | null, e: E) =>
    !ids || (e.from !== null && ids.has(e.from)) || ids.has(e.to);

  const edges = graph.edges.filter((e) => passes(bySearch, e) && passes(byHealth, e));
  const keep = new Set<string | null>(edges.flatMap((e) => [e.from, e.to]));
  if (byHealth) {
    for (const id of byHealth) if (!bySearch || bySearch.has(id)) keep.add(id);
  }
  return { nodes: graph.nodes.filter((n) => keep.has(n.id)), edges };
}
