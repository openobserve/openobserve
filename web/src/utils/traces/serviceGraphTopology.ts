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

import type { IncidentOverlay } from "@/utils/incidents/incidentMap";

export type NeighbourhoodStatus = "ok" | "skipped_large" | "truncated" | "failed";

export interface TopologyMeta {
  /** Set only on a view narrowed to incidents or services. */
  neighbourhood?: NeighbourhoodStatus;
}

/** `GET …/service_graph/topology/current`; the new fields are absent unless asked for. */
export interface TopologyResponse {
  nodes?: any[];
  edges?: any[];
  meta?: TopologyMeta;
  incidents?: IncidentOverlay;
}

export interface TopologyNode {
  id: string;
  label?: string;
  requests?: number;
  errors?: number;
  error_rate?: number;
  service_type?: string;
  /** A neighbour of an incident's service with no calls in the window; its numbers are zero. */
  no_traffic?: boolean;
}

export interface TopologyEdge {
  from: string | null;
  to: string;
  total_requests?: number;
  failed_requests?: number;
  error_rate?: number;
  p50_latency_ns?: number;
  p95_latency_ns?: number;
  p99_latency_ns?: number;
  connection_type?: string;
  no_traffic?: boolean;
}

const noTraffic = (item: any) => (item.no_traffic ? { no_traffic: true } : {});

/** Fills the fields the graph reads, keeps only edges between known nodes, and sorts for a stable layout. */
export function mapTopologyResponse(raw: Pick<TopologyResponse, "nodes" | "edges">): {
  nodes: TopologyNode[];
  edges: TopologyEdge[];
} {
  const nodeIds = new Set((raw.nodes ?? []).map((n: any) => n.id));
  const nodes: TopologyNode[] = (raw.nodes ?? []).map((n: any) => ({
    id: n.id,
    label: n.label ?? n.id,
    requests: n.requests ?? 0,
    errors: n.errors ?? 0,
    error_rate: n.error_rate ?? 0,
    service_type: n.service_type ?? undefined,
    ...noTraffic(n),
  }));
  const edges: TopologyEdge[] = (raw.edges ?? [])
    .filter((e: any) => e.to && nodeIds.has(e.to) && (e.from == null || nodeIds.has(e.from)))
    .map((e: any) => ({
      from: e.from ?? null,
      to: e.to,
      total_requests: e.total_requests ?? 0,
      failed_requests: e.failed_requests ?? 0,
      error_rate: e.error_rate ?? 0,
      p50_latency_ns: e.p50_latency_ns ?? 0,
      p95_latency_ns: e.p95_latency_ns ?? 0,
      p99_latency_ns: e.p99_latency_ns ?? 0,
      connection_type: e.connection_type ?? undefined,
      ...noTraffic(e),
    }));
  // The layouts are order-sensitive and the backend sends no order, so identical topologies must sort alike.
  nodes.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  edges.sort((a, b) => {
    const f = String(a.from ?? "").localeCompare(String(b.from ?? ""));
    return f !== 0 ? f : String(a.to).localeCompare(String(b.to));
  });
  return { nodes, edges };
}
