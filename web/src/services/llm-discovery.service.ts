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

import { z } from "zod";
import http from "@/services/http";
import analytics from "@/services/product_analytics";

// ─── LLM Annotation · Discovery ─────────────────────────────────────────────
// Discovery is the stateless triage list: "find unhealthy traces/spans/sessions
// worth reviewing" → bulk Add-to-queue. Bound to:
//   GET  /api/{org}/discovery                              — list unhealthy items
//   POST /api/{org}/annotation_queues/{queueId}/items/batch — enqueue batch of items
// The view consumes ONLY the normalized (flat, camelCase) row below.

export type DiscoveryScope = "span" | "trace" | "session";
export type DiscoveryQuality = "issue" | "multiple";
/** Queue-membership filter — the five values `queue_status` accepts. */
export type DiscoveryQueueStatus = "not_enqueued" | "enqueued" | "pending" | "reviewed" | "all";

export interface DiscoveryQueueMembership {
  queueId: string;
  queueName: string | null;
  status: "pending" | "reviewed";
}

const issueSchema = z
  .object({
    scoreConfigId: z.string(),
    scoreConfigName: z.string(),
    scoreConfigVersion: z.string().nullable(),
    value: z.union([z.number().finite(), z.string(), z.boolean()]),
    healthy: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("numeric"),
        direction: z.enum(["gte", "lte"]),
        value: z.number().finite(),
      }),
      z.object({ kind: z.literal("categorical"), categories: z.array(z.string()) }),
      z.object({ kind: z.literal("boolean"), value: z.boolean() }),
    ]),
    sourceType: z.enum(["llm_judge", "code", "remote"]),
    evaluatorTraceId: z.string().nullable(),
    timestamp: z.number().finite(),
  })
  .refine(({ value, healthy }) => {
    if (healthy.kind === "numeric") return typeof value === "number";
    if (healthy.kind === "categorical") return typeof value === "string";
    return typeof value === "boolean";
  });

export type LlmDiscoveryIssue = z.infer<typeof issueSchema>;

/** The issues that parse; a malformed one (a newer source type, a null threshold) is dropped with a warning, not the whole list. */
function parseIssues(raw: unknown, targetId: unknown): LlmDiscoveryIssue[] {
  if (!Array.isArray(raw)) return [];
  const issues = raw.flatMap((issue) => {
    const parsed = issueSchema.safeParse(issue);
    return parsed.success ? [parsed.data] : [];
  });
  const dropped = raw.length - issues.length;
  if (dropped) {
    console.warn(`[llm-discovery] Dropped ${dropped} malformed issue(s) for target ${targetId}`);
  }
  return issues;
}

/** One unhealthy row (normalized from the `/discovery` response).
 *
 *  The API hydrates a scope-shaped `context` object; the fields that don't apply
 *  to the active scope stay null, so the view reads one flat row per scope
 *  (span: kind/duration · trace: service · session: user/traces/duration/agent). */
export interface LlmDiscoveryItem {
  scope: DiscoveryScope;
  /** The reviewed object's id (span_id / trace_id / session_id per scope). */
  targetId: string;
  traceId: string | null;
  sessionId: string | null;
  /** Reference timestamp, MICROSECONDS. */
  refTimestamp: number;
  sourceStream: string | null;
  quality: DiscoveryQuality;
  issueCount: number;
  issues: LlmDiscoveryIssue[];
  /** Business input, flattened to text (the raw field can be a JSON payload). */
  input: string;
  /** span + trace */
  operationName: string;
  /** span + trace, standardized GenAI operation (for example `chat`) */
  genAiOperationName: string;
  /** span + trace */
  spanKind: string | null;
  /** trace only */
  serviceName: string;
  /** span + session, microseconds */
  durationUs: number | null;
  /** session only */
  userEmail: string | null;
  /** session only */
  traceCount: number | null;
  /** session only, from `context.agentParameters` */
  agentName: string | null;
  queues: DiscoveryQueueMembership[];
  inQueue: boolean;
}

export interface DiscoverySearchParams {
  scope: DiscoveryScope;
  /** Window bounds, MICROSECONDS. */
  startTime: number;
  endTime: number;
  from?: number;
  size?: number;
  queueStatus?: DiscoveryQueueStatus;
  signal?: AbortSignal;
}

/** Unhealthy counts for all three scopes, returned on every response. */
export interface DiscoveryScopeTotals {
  span: number;
  trace: number;
  session: number;
}

export interface DiscoverySearchResult {
  items: LlmDiscoveryItem[];
  total: number;
  scopeTotals: DiscoveryScopeTotals;
  from: number;
  size: number;
  hasMore: boolean;
}

/** The API's page-size ceiling (`size` is validated to 1..100 server-side). */
export const DISCOVERY_MAX_PAGE_SIZE = 100;

/** The API's batch-enqueue ceiling (`items` is capped at 500 server-side). */
export const MAX_BATCH_ENQUEUE_ITEMS = 500;

const batchEnqueueItemErrorSchema = z.object({
  index: z.number().int().nonnegative(),
  refType: z.string(),
  refId: z.string(),
  status: z.number().int(),
  error: z.string(),
});

const batchEnqueueResponseSchema = z.object({
  enqueued: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  errors: z.array(batchEnqueueItemErrorSchema),
});

export type BatchEnqueueItemError = z.infer<typeof batchEnqueueItemErrorSchema>;
export type BatchEnqueueResult = z.infer<typeof batchEnqueueResponseSchema>;

export class PartialBatchEnqueueError extends Error {
  readonly committed: BatchEnqueueResult;
  readonly processedCount: number;
  readonly totalCount: number;
  readonly cause: unknown;

  constructor(
    cause: unknown,
    committed: BatchEnqueueResult,
    processedCount: number,
    totalCount: number,
  ) {
    super(cause instanceof Error ? cause.message : "Batch enqueue failed mid-way");
    this.name = "PartialBatchEnqueueError";
    this.cause = cause;
    this.committed = committed;
    this.processedCount = processedCount;
    this.totalCount = totalCount;
  }
}

const base = (org: string) => `/api/${org}/discovery`;

/** `context.input` is whatever the trace stream held — a plain string for simple
 *  prompts, a JSON messages payload otherwise. The list needs one line of text. */
function inputText(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

function numberOrNull(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length ? value : null;
}

/** Fold a `/discovery` row into the flat shape. Display fields live under a
 *  scope-shaped `context` object hydrated from the target trace stream; a row
 *  whose context couldn't be hydrated still renders (ids + quality only). */
function normalize(d: any): LlmDiscoveryItem {
  const ctx = d.context ?? {};
  const agent = ctx.agentParameters ?? {};
  const queues: DiscoveryQueueMembership[] = Array.isArray(d.queues)
    ? d.queues
        .filter(
          (queue: any) =>
            typeof queue?.queueId === "string" &&
            (queue.status === "pending" || queue.status === "reviewed"),
        )
        .map((queue: any) => ({
          queueId: queue.queueId,
          queueName: stringOrNull(queue.queueName),
          status: queue.status,
        }))
    : [];
  return {
    scope: (d.scope ?? "trace") as DiscoveryScope,
    targetId: d.targetId ?? "",
    traceId: stringOrNull(d.traceId),
    sessionId: stringOrNull(d.sessionId) ?? stringOrNull(ctx.sessionId),
    refTimestamp: numberOrNull(d.refTimestamp) ?? 0,
    sourceStream: stringOrNull(d.sourceStream),
    quality: (d.quality ?? "issue") as DiscoveryQuality,
    issueCount: numberOrNull(d.issueCount) ?? 1,
    issues: parseIssues(d.issues, d.targetId),
    input: inputText(ctx.input),
    operationName: stringOrNull(ctx.operationName) ?? "",
    genAiOperationName: stringOrNull(ctx.genAiOperationName) ?? "",
    spanKind: stringOrNull(ctx.spanKind),
    serviceName: stringOrNull(ctx.serviceName) ?? "",
    durationUs: numberOrNull(ctx.duration),
    userEmail: stringOrNull(ctx.userEmail),
    traceCount: numberOrNull(ctx.traceCount),
    agentName: stringOrNull(agent.name),
    queues,
    inQueue: queues.length > 0,
  };
}

const llmDiscoveryService = {
  async search(orgId: string, params: DiscoverySearchParams): Promise<DiscoverySearchResult> {
    const res = await http().get(base(orgId), {
      params: {
        scope: params.scope,
        queue_status: params.queueStatus ?? "not_enqueued",
        start_time: params.startTime,
        end_time: params.endTime,
        from: params.from ?? 0,
        size: Math.min(params.size ?? 20, DISCOVERY_MAX_PAGE_SIZE),
      },
      signal: params.signal,
    });
    const data = res.data ?? {};
    const list = Array.isArray(data.list) ? data.list : [];
    const totals = data.scopeTotals ?? {};
    return {
      items: list.map(normalize),
      total: numberOrNull(data.total) ?? list.length,
      scopeTotals: {
        span: numberOrNull(totals.span) ?? 0,
        trace: numberOrNull(totals.trace) ?? 0,
        session: numberOrNull(totals.session) ?? 0,
      },
      from: numberOrNull(data.from) ?? 0,
      size: numberOrNull(data.size) ?? list.length,
      hasMore: data.hasMore === true,
    };
  },

  /** Enqueue discovered items in chunks of `MAX_BATCH_ENQUEUE_ITEMS`; throws `PartialBatchEnqueueError` if a later chunk fails. */
  async addToQueue(
    orgId: string,
    queueId: string,
    items: Pick<LlmDiscoveryItem, "scope" | "targetId" | "traceId" | "refTimestamp">[],
    options?: { signal?: AbortSignal },
  ): Promise<BatchEnqueueResult> {
    if (!items.length) {
      return { enqueued: 0, skipped: 0, errors: [] };
    }
    const url = `/api/${orgId}/annotation_queues/${queueId}/items/batch`;
    const config = options?.signal ? { signal: options.signal } : undefined;
    let enqueued = 0;
    let skipped = 0;
    const errors: BatchEnqueueItemError[] = [];

    for (let offset = 0; offset < items.length; offset += MAX_BATCH_ENQUEUE_ITEMS) {
      const chunk = items.slice(offset, offset + MAX_BATCH_ENQUEUE_ITEMS);
      const payload = {
        items: chunk.map((it) => ({
          refType: it.scope,
          refId: it.targetId,
          refTraceId: it.traceId ?? undefined,
          refTraceStartTime: it.refTimestamp,
        })),
      };
      let res: { data?: unknown };
      try {
        res = await http().post(url, payload, config);
      } catch (err) {
        if (offset > 0) {
          if (enqueued > 0) {
            analytics.track("llm_discovery_items_queued", { count: enqueued });
          }
          throw new PartialBatchEnqueueError(
            err,
            { enqueued, skipped, errors },
            offset,
            items.length,
          );
        }
        throw err;
      }
      const parsed = batchEnqueueResponseSchema.safeParse(res?.data);
      const valid =
        parsed.success &&
        parsed.data.enqueued + parsed.data.skipped + parsed.data.errors.length === chunk.length &&
        (() => {
          const seen = new Set<number>();
          for (const itemErr of parsed.data.errors) {
            if (itemErr.index >= chunk.length || seen.has(itemErr.index)) return false;
            seen.add(itemErr.index);
          }
          return true;
        })();
      if (!valid) {
        const malformed = new Error("Malformed batch enqueue response");
        if (offset > 0) {
          if (enqueued > 0) {
            analytics.track("llm_discovery_items_queued", { count: enqueued });
          }
          throw new PartialBatchEnqueueError(
            malformed,
            { enqueued, skipped, errors },
            offset,
            items.length,
          );
        }
        throw malformed;
      }
      enqueued += parsed.data.enqueued;
      skipped += parsed.data.skipped;
      for (const err of parsed.data.errors) {
        errors.push({ ...err, index: err.index + offset });
      }
    }

    if (enqueued > 0) {
      analytics.track("llm_discovery_items_queued", { count: enqueued });
    }
    return { enqueued, skipped, errors };
  },
};

export default llmDiscoveryService;
