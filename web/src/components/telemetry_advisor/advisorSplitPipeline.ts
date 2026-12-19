// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { formatCount } from "@/utils/formatters";
import { serverMessage, type FindingView } from "@/services/telemetry_advisor";

export const GENAI_OPERATION_COLUMN = "gen_ai_operation_name";
export const DEFAULT_SPLIT_TARGET_STREAM = "ai_traces";
export const STREAM_NAME_PATTERN = /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,99}$/;
const STREAM_NAME_REPLACE_PATTERN = /[^a-zA-Z0-9_:]+/g;

/** Mirrors backend `format_stream_name`: non-[a-zA-Z0-9_:] runs become `_`, lowercased. */
export function normalizeStreamName(name: string): string {
  return name.trim().replace(STREAM_NAME_REPLACE_PATTERN, "_").toLowerCase();
}

export interface MixedSignalsMetrics {
  totalSpans: number;
  genaiSpans: number;
  nonGenaiSpans: number;
  genaiShare: number;
  nonGenaiShare: number;
  genaiPct: number;
  nonGenaiPct: number;
  scanMultiplier: number | null;
}

export interface PipelineLike {
  pipeline_id?: string;
  id?: string;
  name?: string;
  enabled?: boolean;
  source?: {
    source_type?: string;
    stream_type?: string;
    stream_name?: string;
  };
  nodes?: {
    id?: string;
    io_type?: string;
    data?: {
      node_type?: string;
      stream_type?: string;
      stream_name?: string;
      conditions?: unknown;
    };
  }[];
  edges?: {
    source?: string;
    target?: string;
  }[];
}

export function mixedSignalsMetrics(
  finding: Pick<FindingView, "total_spans" | "genai_spans">,
): MixedSignalsMetrics | null {
  const total = finding.total_spans;
  const genai = finding.genai_spans;
  if (typeof total !== "number" || typeof genai !== "number" || !Number.isFinite(total)) {
    return null;
  }
  if (!Number.isFinite(genai) || total <= 0 || genai < 0) return null;
  const clampedGenai = Math.min(genai, total);
  const nonGenai = Math.max(0, total - clampedGenai);
  const genaiShare = clampedGenai / total;
  const nonGenaiShare = nonGenai / total;
  const genaiPct = Math.round(genaiShare * 100);
  return {
    totalSpans: total,
    genaiSpans: clampedGenai,
    nonGenaiSpans: nonGenai,
    genaiShare,
    nonGenaiShare,
    genaiPct,
    nonGenaiPct: 100 - genaiPct,
    scanMultiplier: clampedGenai > 0 ? total / clampedGenai : null,
  };
}

export function formatMixedSignalsEvidence(
  finding: Pick<FindingView, "kind" | "evidence" | "total_spans" | "genai_spans">,
  t: TranslateFn,
): I18nText {
  if (finding.kind !== "mixed_signals") return raw(finding.evidence);
  const metrics = mixedSignalsMetrics(finding);
  if (!metrics) return raw(finding.evidence);
  const params = {
    nonGenaiPct: raw(String(metrics.nonGenaiPct)),
    total: raw(formatCount(metrics.totalSpans)),
    genai: raw(formatCount(metrics.genaiSpans)),
  };
  if (metrics.scanMultiplier == null) {
    return t("telemetryAdvisor.split.findingEvidence", params);
  }
  const multiplier =
    metrics.scanMultiplier >= 10
      ? metrics.scanMultiplier.toFixed(0)
      : metrics.scanMultiplier.toFixed(1);
  return t("telemetryAdvisor.split.findingEvidenceWithOverhead", {
    ...params,
    multiplier: raw(multiplier),
  });
}

export function defaultSplitTargetStream(
  sourceStream: string,
  existingStreams: ReadonlySet<string>,
): string {
  const normalizedSource = normalizeStreamName(sourceStream);
  if (
    !existingStreams.has(DEFAULT_SPLIT_TARGET_STREAM) &&
    normalizedSource !== DEFAULT_SPLIT_TARGET_STREAM
  ) {
    return DEFAULT_SPLIT_TARGET_STREAM;
  }
  const candidate = `${normalizedSource}_ai`;
  return candidate.length <= 100 ? candidate : candidate.slice(0, 100);
}

export function splitPipelineName(sourceStream: string, targetStream: string): string {
  return `split-genai-${sourceStream}-to-${targetStream}`;
}

export function buildSplitPipelinePayload(params: {
  orgId: string;
  sourceStream: string;
  targetStream: string;
}) {
  const { orgId, sourceStream, targetStream } = params;
  const name = splitPipelineName(sourceStream, targetStream);
  return {
    name,
    description: `Routes GenAI spans from ${sourceStream} to ${targetStream} and preserves other spans in ${sourceStream}`,
    enabled: true,
    org: orgId,
    source: {
      source_type: "realtime",
      org_id: orgId,
      stream_name: sourceStream,
      stream_type: "traces",
    },
    nodes: [
      {
        id: "split-source",
        io_type: "input",
        position: { x: 40, y: 120 },
        data: {
          node_type: "stream",
          org_id: orgId,
          stream_name: sourceStream,
          stream_type: "traces",
        },
      },
      {
        id: "split-cond-genai",
        io_type: "default",
        position: { x: 280, y: 40 },
        data: {
          node_type: "condition",
          version: 2,
          conditions: {
            filterType: "group",
            logicalOperator: "AND",
            conditions: [
              {
                filterType: "condition",
                column: GENAI_OPERATION_COLUMN,
                operator: "is_not_null",
                value: "",
                logicalOperator: "AND",
              },
            ],
          },
        },
      },
      {
        id: "split-cond-other",
        io_type: "default",
        position: { x: 280, y: 200 },
        data: {
          node_type: "condition",
          version: 2,
          conditions: {
            filterType: "group",
            logicalOperator: "AND",
            conditions: [
              {
                filterType: "condition",
                column: GENAI_OPERATION_COLUMN,
                operator: "is_null",
                value: "",
                logicalOperator: "AND",
              },
            ],
          },
        },
      },
      {
        id: "split-dest-genai",
        io_type: "output",
        position: { x: 540, y: 40 },
        data: {
          node_type: "stream",
          org_id: orgId,
          stream_name: targetStream,
          stream_type: "traces",
        },
      },
      {
        id: "split-dest-source",
        io_type: "output",
        position: { x: 540, y: 200 },
        data: {
          node_type: "stream",
          org_id: orgId,
          stream_name: sourceStream,
          stream_type: "traces",
        },
      },
    ],
    edges: [
      {
        id: "esplit-source-split-cond-genai",
        source: "split-source",
        target: "split-cond-genai",
      },
      {
        id: "esplit-source-split-cond-other",
        source: "split-source",
        target: "split-cond-other",
      },
      {
        id: "esplit-cond-genai-split-dest-genai",
        source: "split-cond-genai",
        target: "split-dest-genai",
      },
      {
        id: "esplit-cond-other-split-dest-source",
        source: "split-cond-other",
        target: "split-dest-source",
      },
    ],
  };
}

export function findExistingRealtimeTracePipeline(
  pipelines: readonly PipelineLike[] | undefined,
  sourceStream: string,
): PipelineLike | null {
  if (!pipelines || !sourceStream) return null;
  const normalizedSource = normalizeStreamName(sourceStream);
  return (
    pipelines.find(
      (p) =>
        p.source?.source_type === "realtime" &&
        p.source?.stream_type === "traces" &&
        normalizeStreamName(p.source?.stream_name ?? "") === normalizedSource,
    ) ?? null
  );
}

/** Resolves the unique source trace stream when only a dual-branch split writes to target. */
export function findSplitSourceStream(
  pipelines: readonly PipelineLike[] | undefined,
  targetStream: string,
): string | null {
  if (!pipelines || !targetStream) return null;
  const matchedSources = new Set<string>();
  for (const pipeline of pipelines) {
    if (pipeline.enabled === false) continue;
    const nodes = pipeline.nodes ?? [];
    if (!hasTraceOutputNode(nodes, targetStream)) continue;
    if (pipeline.source?.source_type !== "realtime" || pipeline.source?.stream_type !== "traces") {
      return null;
    }
    const sourceStream = pipeline.source.stream_name;
    if (!sourceStream || sourceStream === targetStream) return null;
    if (!isDualBranchGenAiSplit(nodes, pipeline.edges ?? [], sourceStream, targetStream)) {
      return null;
    }
    matchedSources.add(sourceStream);
    if (matchedSources.size > 1) return null;
  }
  return matchedSources.size === 1 ? [...matchedSources][0] : null;
}

export function isSourceConflictError(error: unknown): boolean {
  const msg = (serverMessage(error) ?? "").toLowerCase();
  return msg.includes("source stream") || msg.includes("already exists");
}

function hasTraceOutputNode(
  nodes: NonNullable<PipelineLike["nodes"]>,
  streamName: string,
): boolean {
  return nodes.some(
    (node) =>
      node.io_type === "output" &&
      node.data?.node_type === "stream" &&
      node.data.stream_type === "traces" &&
      node.data.stream_name === streamName,
  );
}

function isDualBranchGenAiSplit(
  nodes: NonNullable<PipelineLike["nodes"]>,
  edges: NonNullable<PipelineLike["edges"]>,
  sourceStream: string,
  targetStream: string,
): boolean {
  const byId = new Map(nodes.map((node) => [node.id ?? "", node]));
  const outgoing = new Map<string, string[]>();
  for (const edge of edges) {
    if (!edge.source || !edge.target) continue;
    const next = outgoing.get(edge.source) ?? [];
    next.push(edge.target);
    outgoing.set(edge.source, next);
  }

  let genaiNodeId: string | null = null;
  let otherNodeId: string | null = null;
  for (const node of nodes) {
    if (node.data?.node_type !== "condition" || !node.id) continue;
    const kind = classifyGenAiSplitCondition(node.data.conditions);
    if (
      kind === "is_not_null" &&
      !genaiNodeId &&
      reachesTraceOutput(node.id, targetStream, byId, outgoing)
    ) {
      genaiNodeId = node.id;
    } else if (
      kind === "is_null" &&
      !otherNodeId &&
      reachesTraceOutput(node.id, sourceStream, byId, outgoing)
    ) {
      otherNodeId = node.id;
    }
    if (genaiNodeId && otherNodeId && genaiNodeId !== otherNodeId) {
      break;
    }
  }
  if (!genaiNodeId || !otherNodeId || genaiNodeId === otherNodeId) {
    return false;
  }
  // Every path from input to targetStream must pass exclusively through the is_not_null condition.
  const inputNodes = nodes.filter((n) => n.io_type === "input" && n.id);
  if (inputNodes.length === 0) return false;
  if (reachesTraceOutput(otherNodeId, targetStream, byId, outgoing)) return false;
  return inputNodes.every(
    (input) => !reachesTraceOutput(input.id!, targetStream, byId, outgoing, genaiNodeId!),
  );
}

function reachesTraceOutput(
  startId: string,
  targetStream: string,
  byId: ReadonlyMap<string, NonNullable<PipelineLike["nodes"]>[number]>,
  outgoing: ReadonlyMap<string, string[]>,
  blockedId?: string,
): boolean {
  const visited = new Set<string>();
  const stack = [...(outgoing.get(startId) ?? [])];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (id === blockedId || visited.has(id)) continue;
    visited.add(id);
    const node = byId.get(id);
    if (
      node?.io_type === "output" &&
      node.data?.node_type === "stream" &&
      node.data.stream_type === "traces" &&
      node.data.stream_name === targetStream
    ) {
      return true;
    }
    for (const next of outgoing.get(id) ?? []) {
      stack.push(next);
    }
  }
  return false;
}

function classifyGenAiSplitCondition(node: unknown): "is_not_null" | "is_null" | null {
  const predicates: { column: string; operator: string }[] = [];
  collectConditionPredicates(node, predicates);
  if (predicates.length === 0) return null;
  let kind: "is_not_null" | "is_null" | null = null;
  for (const predicate of predicates) {
    if (predicate.column !== GENAI_OPERATION_COLUMN) return null;
    const op = predicate.operator.toLowerCase().replace(/\s+/g, "_");
    const nextKind =
      op === "is_not_null" || op === "isnotnull"
        ? "is_not_null"
        : op === "is_null" || op === "isnull"
          ? "is_null"
          : null;
    if (!nextKind || (kind && kind !== nextKind)) return null;
    kind = nextKind;
  }
  return kind;
}

function collectConditionPredicates(
  node: unknown,
  out: { column: string; operator: string }[],
): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) collectConditionPredicates(child, out);
    return;
  }
  const record = node as Record<string, unknown>;
  if (typeof record.column === "string" && typeof record.operator === "string") {
    out.push({ column: record.column, operator: record.operator });
  }
  for (const key of ["conditions", "and", "or"]) {
    if (key in record) collectConditionPredicates(record[key], out);
  }
}
