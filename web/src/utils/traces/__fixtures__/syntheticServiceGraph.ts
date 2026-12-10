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

export interface SyntheticNode {
  id: string;
  label?: string;
  requests: number;
  errors: number;
  error_rate?: number;
  service_type: string | null;
  is_group?: boolean;
}

export interface SyntheticEdge {
  from: string | null;
  to: string;
  total_requests: number;
  failed_requests: number;
}

const NAME_STEMS = [
  "frontend",
  "checkout",
  "cart",
  "redis",
  "postgres",
  "kafka",
  "payment",
  "load-generator",
  "auth_service",
  "mysql",
  "rabbitmq",
  "grpc-gateway",
  "s3",
  "openai",
  "planner",
  "search",
];
const SERVICE_TYPES = [
  null,
  null,
  null,
  "service",
  "database",
  "queue",
  "external",
  "rpc",
  "agent",
  "model",
];
const MODEL_NAMES = ["gpt-4o", "claude-3-opus", "gemini-pro", "unknown-model"];

/** Deterministic PRNG so every run builds the same graph. */
export const mulberry32 = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/**
 * Seeded synthetic topology with ~2N edges: cycles, self edges, duplicate and
 * bidirectional edges, entry edges with no source, a dangling target and an
 * isolated component.
 */
export function buildSyntheticServiceGraph(
  n: number,
  seed = 42,
): { nodes: SyntheticNode[]; edges: SyntheticEdge[] } {
  const rand = mulberry32(seed + n);
  const pick = <T>(arr: T[]): T => arr[Math.floor(rand() * arr.length)];
  const nodes: SyntheticNode[] = [];
  for (let i = 0; i < n; i++) {
    const type = pick(SERVICE_TYPES);
    const stem = type === "model" ? pick(MODEL_NAMES) : pick(NAME_STEMS);
    const requests = rand() < 0.1 ? 0 : Math.floor(rand() * 2_000_000);
    const errors = Math.floor(requests * rand() * rand() * 0.2);
    const node: SyntheticNode = {
      id: `${stem}-${i}`,
      requests,
      errors,
      service_type: type,
    };
    if (rand() < 0.3) node.label = `${stem} ${i}`;
    if (rand() < 0.3) node.error_rate = rand() * 20;
    if (rand() < 0.05) node.is_group = true;
    nodes.push(node);
  }
  // The last ~5% stay isolated (a disconnected part).
  const connected = Math.max(2, Math.floor(n * 0.95));
  const edges: SyntheticEdge[] = [];
  const edge = (from: string | null, to: string): SyntheticEdge => {
    const total = Math.floor(rand() * 100_000);
    return { from, to, total_requests: total, failed_requests: Math.floor(total * rand() * 0.1) };
  };
  // A forward spine keeps most nodes reachable from a few roots.
  for (let i = 1; i < connected; i++) {
    const parent = Math.floor(rand() * i);
    edges.push(edge(nodes[parent].id, nodes[i].id));
  }
  const target = 2 * n;
  while (edges.length < target - 4) {
    const a = Math.floor(rand() * connected);
    const b = Math.floor(rand() * connected);
    const r = rand();
    if (r < 0.05) edges.push(edge(nodes[a].id, nodes[a].id));
    else if (r < 0.12) {
      edges.push(edge(nodes[a].id, nodes[b].id));
      edges.push(edge(nodes[b].id, nodes[a].id));
    } else if (r < 0.15 && edges.length > 0) edges.push({ ...pick(edges) });
    else edges.push(edge(nodes[a].id, nodes[b].id));
  }
  edges.push(edge(null, nodes[0].id));
  edges.push(edge(null, nodes[Math.floor(connected / 2)].id));
  edges.push(edge(nodes[1 % n].id, "ghost-node"));
  // A back edge closes a cycle through the root.
  edges.push(edge(nodes[connected - 1].id, nodes[0].id));
  return { nodes, edges };
}
