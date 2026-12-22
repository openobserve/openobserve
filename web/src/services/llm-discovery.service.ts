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

import { isAxiosError } from "axios";
import { z } from "zod";
import http from "@/services/http";
import analytics from "@/services/product_analytics";

// ─── LLM Annotation · Discovery ─────────────────────────────────────────────
// Discovery is the stateless triage list: "find unhealthy traces/spans/sessions
// worth reviewing" → bulk Add-to-queue. Bound to:
//   GET  /api/{org}/discovery                              — list unhealthy items
//   POST /api/{org}/annotation_queues/{queueId}/items       — enqueue one item
//   POST /api/{org}/annotation_queues/{queueId}/items/batch — enqueue several items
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

export type BatchEnqueueResult = z.infer<typeof batchEnqueueResponseSchema>;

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

function accountsForEveryItem(result: BatchEnqueueResult, count: number): boolean {
  const { enqueued, skipped, errors } = result;
  const indexes = new Set(errors.map((error) => error.index));
  return (
    enqueued + skipped + errors.length === count &&
    indexes.size === errors.length &&
    errors.every((error) => error.index < count)
  );
}

type QueueCandidate = Pick<LlmDiscoveryItem, "scope" | "targetId" | "traceId" | "refTimestamp">;

function enqueueBody(item: QueueCandidate) {
  return {
    refType: item.scope,
    refId: item.targetId,
    refTraceId: item.scope === "session" ? undefined : (item.traceId ?? undefined),
    refTraceStartTime: item.refTimestamp,
  };
}

/** Whether the server lacks the batch route; a missing queue answers 404 with a message. */
function isBatchRouteMissing(error: unknown): boolean {
  if (!isAxiosError(error)) return false;
  const { status, data } = error.response ?? {};
  return status === 405 || (status === 404 && !data?.message);
}

/** Adds one item; true when it is new, false when the queue already holds it. */
async function enqueueOne(url: string, item: QueueCandidate): Promise<boolean> {
  try {
    await http().post(url, enqueueBody(item));
    return true;
  } catch (error) {
    if (isAxiosError(error) && error.response?.status === 409) return false;
    throw error;
  }
}

async function enqueueEach(url: string, items: QueueCandidate[]): Promise<BatchEnqueueResult> {
  const result: BatchEnqueueResult = { enqueued: 0, skipped: 0, errors: [] };
  const outcomes = await Promise.allSettled(items.map((item) => enqueueOne(url, item)));
  outcomes.forEach((outcome, index) => {
    if (outcome.status === "fulfilled") {
      result[outcome.value ? "enqueued" : "skipped"] += 1;
      return;
    }
    const { reason } = outcome;
    result.errors.push({
      index,
      refType: items[index].scope,
      refId: items[index].targetId,
      status: (isAxiosError(reason) && reason.response?.status) || 0,
      error: String(reason),
    });
  });
  return result;
}

async function enqueueBatch(url: string, items: QueueCandidate[]): Promise<BatchEnqueueResult> {
  const res = await http().post(`${url}/batch`, { items: items.map(enqueueBody) });
  const parsed = batchEnqueueResponseSchema.safeParse(res.data);
  if (!parsed.success || !accountsForEveryItem(parsed.data, items.length)) {
    throw new Error("Malformed batch enqueue response");
  }
  return parsed.data;
}

async function enqueueItems(url: string, items: QueueCandidate[]): Promise<BatchEnqueueResult> {
  if (items.length === 1) {
    const added = await enqueueOne(url, items[0]);
    return { enqueued: added ? 1 : 0, skipped: added ? 0 : 1, errors: [] };
  }
  try {
    return await enqueueBatch(url, items);
  } catch (error) {
    // A server from before the batch route, as during a rolling upgrade.
    if (isBatchRouteMissing(error)) return enqueueEach(url, items);
    throw error;
  }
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

  /** Adds the items in one request; the page size keeps a selection under the API's 500-item cap. */
  async addToQueue(
    orgId: string,
    queueId: string,
    items: QueueCandidate[],
  ): Promise<BatchEnqueueResult> {
    const url = `/api/${orgId}/annotation_queues/${queueId}/items`;
    const result = await enqueueItems(url, items);
    const { enqueued } = result;
    if (enqueued > 0) analytics.track("llm_discovery_items_queued", { count: enqueued });
    return result;
  },
};

export default llmDiscoveryService;
