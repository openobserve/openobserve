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

import { gt, type I18nText } from "@/types/i18n";

import { ref, shallowRef } from "vue";
import { useStore } from "vuex";
import sessionsService, { type SessionSortField, type SessionSortOrder } from "@/services/sessions";
import { type GenAiAgentListItem } from "@/services/gen-ai-agent-mapping.service";
import type { AgentsLoadError } from "@/enterprise/composables/useAgentScope";
import { isCancelledRequest, useLLMStreamQuery } from "./useLLMStreamQuery";
import { compactSql } from "../config/llmInsightsPanels";
import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import { quoteSqlIdentifier } from "@/utils/telemetryCorrelation";
import { onQueryPurge } from "@/composables/query/queryClient";
import { unpricedFields } from "../llmDataTrust.utils";

export interface SessionDetail {
  sessionId: string;
  userId: string | null;
  serviceName: string | null;
  firstSeenMicros: number;
  durationNanos: number;
  /** The session's turn count, loaded or not. Every other total covers the loaded turns. */
  turns: number;
  inputTokens: number;
  outputTokens: number;
  tokens: number;
  cost: number;
  /** Tokens with no price (their cost is missing from `cost`) and their models. */
  unpricedTokens: number;
  unpricedModels: string[];
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputCost: number;
  cacheCreationInputCost: number;
  estimatedCostWithoutCache: number;
  cacheReadSavings: number;
  netCacheImpact: number;
  errorCount: number;
  status: "ok" | "error";
}

export interface SessionTraceRow {
  traceId: string;
  startTimeMicros: number;
  durationNanos: number;
  spanCount: number;
  inputTokens: number;
  outputTokens: number;
  tokens: number;
  cost: number;
  unpricedTokens: number;
  unpricedModels: string[];
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputCost: number;
  cacheCreationInputCost: number;
  estimatedCostWithoutCache: number;
  cacheReadSavings: number;
  netCacheImpact: number;
  errorCount: number;
  status: "ok" | "error";
  /** Primary model (first entry in the trace's models array). */
  model: string | null;
  /** All models used across spans in this trace. */
  models: string[];
  /**
   * Current turn's user question — the last user-role entry in this trace's
   * `gen_ai_input_messages` (the full prompt carries history; the last user
   * message is this turn's ask). Drives the turn-preview hover card. Empty
   * string when no user message is present.
   */
  turnUserMessage: string;
  /** First service on the trace; the session rollup takes the first one found. */
  serviceName?: string | null;
  /** First non-empty user id on the trace; the session rollup takes the first one found. */
  userId?: string | null;
  agentName?: string | null;
}

/** Turns per session-details page: the newest page loads first, "Load older turns" pages back. */
export const SESSION_TURNS_PAGE_SIZE = 1000;
/** Turns are packed by span count so no query hits its LIMIT and drops spans. */
export const SESSION_SPANS_PER_QUERY = 2000;
const MAX_TURN_DETAIL_CACHE = 200;
const TOOL_HOTSPOTS_TRACE_BATCH = 200;
const ALLOWED_CACHE_COLUMNS = new Set([
  "gen_ai_usage_cache_read_input_tokens",
  "gen_ai_usage_cache_creation_input_tokens",
]);

let turnCacheGen = 0;
const turnDetailCache = new Map<string, { gen: number; detail: TurnDetail }>();
const inFlightTurnFetches = new Map<string, Promise<TurnDetail>>();
const turnKeyRevisions = new Map<string, number>();
const streamsWithoutToolName = new Set<string>();

export function clearTurnDetailCache(): void {
  turnCacheGen++;
  turnDetailCache.clear();
  inFlightTurnFetches.clear();
  turnKeyRevisions.clear();
  streamsWithoutToolName.clear();
}

onQueryPurge(clearTurnDetailCache);

function sanitizeCacheColumns(cols: string[] = []): string[] {
  return cols.filter((c) => ALLOWED_CACHE_COLUMNS.has(c));
}

function isMissingToolNameFieldError(reason: unknown): boolean {
  const err = reason as
    | { message?: string; raw?: { content?: { message?: string; error_detail?: string } } }
    | undefined;
  const msg = [
    err?.message,
    err?.raw?.content?.message,
    err?.raw?.content?.error_detail,
    typeof reason === "string" ? reason : "",
  ]
    .filter(Boolean)
    .join(" ");
  return /(?:No field named\s+["'`]?gen_ai_tool_name["'`]?|Search field not found:\s*["'`]?gen_ai_tool_name["'`]?(?:\b|$)|Column\s+["'`]?gen_ai_tool_name["'`]?\s+not found)/i.test(
    msg,
  );
}

export interface FetchTurnDetailOptions {
  cacheColumns?: string[];
  limit?: number;
  signal?: AbortSignal;
  bypassCache?: boolean;
}

export interface ToolHotspotAggregateRow {
  toolName: string;
  traceId: string;
  calls: number;
  totalDurationUs: number;
  maxDurationUs: number;
}

/** Some span queries failed: `rows` holds the spans that loaded, `failedTraceIds` the turns left out. */
export class PartialSpansError extends Error {
  constructor(
    readonly rows: Record<string, unknown>[],
    readonly failedTraceIds: string[],
  ) {
    super("Some session span queries failed");
  }
}

export class PartialToolHotspotsError extends Error {
  constructor(
    readonly rows: ToolHotspotAggregateRow[],
    readonly failedTraceIds: string[],
  ) {
    super("Some tool hotspot queries failed");
  }
}

/** `limit` is never below a chunk's span total, so every span of every turn comes back. */
export function chunkTurnsBySpans(
  turns: Pick<SessionTraceRow, "traceId" | "spanCount">[],
  budget = SESSION_SPANS_PER_QUERY,
  maxTraces = SESSION_TURNS_PAGE_SIZE,
): { traceIds: string[]; limit: number }[] {
  const chunks: { traceIds: string[]; spans: number }[] = [];
  let current: { traceIds: string[]; spans: number } | null = null;
  for (const turn of turns) {
    const spans = Math.max(1, turn.spanCount);
    if (!current || current.spans + spans > budget || current.traceIds.length >= maxTraces) {
      current = { traceIds: [], spans: 0 };
      chunks.push(current);
    }
    current.traceIds.push(turn.traceId);
    current.spans += spans;
  }
  return chunks.map((c) => ({ traceIds: c.traceIds, limit: Math.max(budget, c.spans) }));
}

/** Single message inside a turn (USER block / ASSISTANT block). */
export interface TurnMessage {
  role: "user" | "assistant" | "system" | "tool";
  content: I18nText;
}

/** Full per-turn payload, lazy-loaded when a turn row is expanded. */
export interface TurnDetail {
  traceId: string;
  /** First user-role message in the turn — drives the USER block. */
  userMessage: TurnMessage | null;
  /** Last assistant-role message in the turn — drives the ASSISTANT block. */
  assistantMessage: TurnMessage | null;
  model: string | null;
  /** Number of LLM call spans (chat / text_completion / generate_content / embeddings). */
  llmCalls: number;
  /** Number of tool execution spans (execute_tool). */
  toolCalls: number;
  /** gen_ai spans with an unrecognised operation name — neither LLM nor execute_tool. */
  otherCalls: number;
  /** Distinct operation names that make up otherCalls — used in the tooltip. */
  otherOps: string[];
  /** Raw gen_ai spans for this turn when loaded via `fetchTurnDetail`. */
  spans?: Record<string, unknown>[];
}

/**
 * One row in the sessions list. Mirrors the
 * `GET /api/{org}/{stream}/traces/session` response shape, normalised
 * to the camelCase + unit-suffixed convention used elsewhere here.
 *
 * Backend returns timestamps + duration in NANOSECONDS — we keep the
 * nanos values on the row and the UI formats from there. (Same shape
 * span data uses elsewhere in OO.)
 */
export interface SessionRow {
  sessionId: string;
  /** Earliest span start_time in the session (nanoseconds). */
  firstSeenNanos: number;
  /** Latest span end_time in the session (nanoseconds). */
  lastSeenNanos: number;
  /** Number of distinct trace_ids in the session = conversation turns. */
  turns: number;
  /** Session duration in nanoseconds (end_time - start_time). */
  durationNanos: number;
  inputTokens: number;
  outputTokens: number;
  tokens: number;
  cost: number;
  unpricedTokens: number;
  unpricedModels: string[];
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputCost: number;
  cacheCreationInputCost: number;
  estimatedCostWithoutCache: number;
  cacheReadSavings: number;
  netCacheImpact: number;
  errorCount: number;
  /** Derived from error_count: any error span → "error", else "ok". */
  status: "ok" | "error";
  /** First user from the session's users array (may be empty string). */
  userId: string;
  /** First user message in the session (truncated server-side). */
  firstUserMessage: string;
  /** Harness blocks the agent's patterns hid from it. */
  harnessHidden: number;
  /** The tag that hid a message that was only harness text. */
  harnessOnly: string;
  title: string;
}

// ---------------------------------------------------------------------------
// Module-scoped list state — a singleton that outlives the SessionsList
// component. Because it isn't re-created on each mount, navigating into a
// session detail and back restores the previously fetched page instead of
// re-hitting the API. Fresh data comes only from an explicit refresh or a date
// change.
// ---------------------------------------------------------------------------
const sessions = shallowRef<SessionRow[]>([]);
const total = ref(0);
const hasMore = ref(false);
const loading = ref(false);
const error = ref<string | null>(null);
const hasLoadedOnce = ref(false);
// When the current page was last fetched (drives the header's "last refreshed"
// label) and the org it was fetched for (so switching org re-fetches rather
// than showing the previous org's sessions).
const lastRunAt = ref<number | null>(null);
const loadedOrg = ref<string | null>(null);
const loadedStartTime = ref<number | null>(null);
const loadedEndTime = ref<number | null>(null);
const loadedRangeKey = ref<string | null>(null);
const loadedStream = ref<string | null>(null);
// The actual predicate distinguishes env, version and agent even for same-name selections.
const loadedAgentFilter = ref<string | null>(null);
// Shared pagination so the page/size the user was on is preserved across the
// unmount/remount cycle and stays in sync with the restored rows.
const currentPage = ref(1);
const rowsPerPage = ref(20);
// Sort state travels with the server-paginated rows. Keeping it module-scoped
// preserves the exact list when navigating into a session and back.
const sortBy = ref<SessionSortField>("end_time");
const sortOrder = ref<SessionSortOrder>("desc");
// Span predicate from the filter bar; kept on back navigation with the list.
const searchFilter = ref("");
// Monotonic id of the most recent `fetchPage` call. A response from an older
// call (Enter pressed again while a search was still in flight) is dropped, so
// a slow first run can never overwrite the newer result. Last request wins.
let fetchSeq = 0;
let activePage: AbortController | undefined;
// Agent-filter list is loaded lazily by `loadSessions` (agent mode only), so it
// lives here too — otherwise a back-navigation, which skips that load, would
// reset `agentsLoaded` to false and strand the agent picker on its skeleton.
const agents = ref<GenAiAgentListItem[]>([]);
const agentsLoaded = ref(false);
const agentsError = ref<AgentsLoadError | null>(null);
// The org `agents` belongs to: another org's list must not decide this org's
// mode or fill its picker, so SessionsList resets the three above on a mismatch.
const agentsOrg = ref<string | null>(null);

/**
 * Composable owning the Sessions tab's list state and fetch flow.
 *
 * One session = one value of `gen_ai_conversation_id`. Each session
 * may span many traces (turns) and many spans. We aggregate at the
 * session level on the server (GROUP BY gen_ai_conversation_id) and
 * the dashboard renders one row per session.
 *
 * List state is a module-scoped singleton so it survives the SessionsList
 * component's unmount/remount cycle (e.g. drilling into a session detail and
 * navigating back) — the list only re-fetches on an explicit refresh or a date
 * change, not on every remount.
 *
 * @example
 *   const { sessions, total, loading, error, fetchPage, cancelAll }
 *     = useSessions();
 *   await fetchPage("llm-stream", 1700000000000000, 1700001000000000, 0, 25);
 */
export function useSessions() {
  const store = useStore();
  let pageController: AbortController | undefined;
  let detailController: AbortController | undefined;
  const activeTurnRequests = new Map<
    AbortController,
    { key: string; request: Promise<TurnDetail> } | null
  >();
  // `fetchTurnDetail` still uses the raw SQL streaming search to grab
  // the messages of a single trace when its row is expanded — the
  // session-list and session-detail endpoints
  // don't expose final assistant text or per-span output.
  const { executeQuery, runCancellable, cancelAll } = useLLMStreamQuery({ cancelOnServer: true });

  /**
   * Fetch one page of sessions from the backend's dedicated sessions
   * endpoint (`GET /api/{org}/{stream}/traces/session`). The endpoint
   * runs the GROUP BY + per-trace gen_ai usage rollup server-side, so
   * the frontend doesn't construct any SQL.
   *
   * `page` is zero-indexed.
   *
   * Note: the response does not include service_name/span_status details for
   * each turn. The detail page uses `fetchSession` for per-turn rows.
   */
  async function fetchPage(
    streamName: string,
    startTime: number,
    endTime: number,
    page: number,
    pageSize: number,
    filter = "",
    rangeKey?: string,
  ): Promise<void> {
    if (!streamName || !startTime || !endTime) return;
    const seq = ++fetchSeq;
    activePage?.abort();
    pageController = new AbortController();
    activePage = pageController;
    const { signal } = pageController;
    loading.value = true;
    error.value = null;

    try {
      const orgId = store.state.selectedOrganization?.identifier || "default";
      const res = await runCancellable(
        (ctx) =>
          sessionsService.list({
            orgId,
            streamName,
            startTime,
            endTime,
            page,
            pageSize,
            filter,
            sortBy: sortBy.value,
            sortOrder: sortOrder.value,
            ...ctx,
          }),
        { onServer: true, signal },
      );
      // Stale: a newer fetch has started since — its result (or error) owns
      // the list now, so leave every piece of state to it.
      if (seq !== fetchSeq || signal.aborted) return;
      const body = res.data;
      sessions.value = (body.hits || []).map((h) => {
        const errorCount = Number(h.error_count) || 0;
        const usersArr: string[] = Array.isArray(h.user_ids) ? h.user_ids : [];
        return {
          sessionId: h.session_id,
          firstSeenNanos: Number(h.start_time) || 0,
          lastSeenNanos: Number(h.end_time) || 0,
          durationNanos: Number(h.duration) || 0,
          turns: Number(h.trace_count) || 0,
          inputTokens: Number(h.gen_ai_usage_input_tokens) || 0,
          outputTokens: Number(h.gen_ai_usage_output_tokens) || 0,
          tokens: Number(h.gen_ai_usage_total_tokens) || 0,
          cost: Number(h.gen_ai_usage_cost) || 0,
          ...unpricedFields(h),
          cacheReadInputTokens: Number(h.gen_ai_usage_cache_read_input_tokens) || 0,
          cacheCreationInputTokens: Number(h.gen_ai_usage_cache_creation_input_tokens) || 0,
          cacheReadInputCost: Number(h.gen_ai_usage_cost_cache_read_input) || 0,
          cacheCreationInputCost: Number(h.gen_ai_usage_cost_cache_creation_input) || 0,
          estimatedCostWithoutCache: Number(h.gen_ai_usage_cost_estimated_without_cache) || 0,
          cacheReadSavings: Number(h.gen_ai_usage_cost_cache_read_savings) || 0,
          netCacheImpact: Number(h.gen_ai_usage_cost_net_cache_impact) || 0,
          errorCount,
          status: errorCount > 0 ? "error" : "ok",
          userId: usersArr[0] || "",
          firstUserMessage: String(h.first_user_message || ""),
          harnessHidden: Number(h.harness_hidden) || 0,
          harnessOnly: h.harness_only ?? "",
          title: h.session_title ?? "",
        };
      });
      total.value = Number(body.total) || 0;
      hasMore.value = body.has_more ?? false;
      hasLoadedOnce.value = true;
      // Stamp when/which-org this page was fetched — used to keep the "last
      // refreshed" label accurate and to invalidate the cache on org switch.
      lastRunAt.value = Date.now();
      loadedOrg.value = orgId;
      loadedStartTime.value = startTime;
      loadedEndTime.value = endTime;
      loadedRangeKey.value = rangeKey || `absolute:${startTime}-${endTime}`;
      loadedStream.value = streamName;
      loadedAgentFilter.value = filter;
    } catch (e: any) {
      if (seq !== fetchSeq || signal.aborted || isCancelledRequest(e)) return;
      // axios error shape — surface the server's message if present.
      const serverMsg =
        e?.response?.data?.message ||
        e?.response?.data?.error ||
        e?.message ||
        gt("traces.failedToFetchSessions");
      error.value = serverMsg;
      // A failed read has no rows or count of its own, so the pager must not keep the last page's.
      sessions.value = [];
      total.value = 0;
      hasMore.value = false;
      console.error("Sessions fetch error:", e?.response?.data ?? e);
    } finally {
      // Only the latest call releases the skeleton — an older one settling
      // first must not blank it while the newer request is still running.
      if (seq === fetchSeq) {
        activePage = undefined;
        loading.value = false;
      }
    }
  }

  /** Fetch one page of a session's turns, newest first; `total` is the session's turn count. */
  async function fetchSession(
    streamName: string,
    sessionId: string,
    startTime: number,
    endTime: number,
    loaded: SessionTraceRow[] = [],
  ): Promise<{ detail: SessionDetail | null; traces: SessionTraceRow[]; hasOlder: boolean }> {
    if (!streamName || !sessionId || !startTime || !endTime) {
      return { detail: null, traces: [], hasOlder: false };
    }
    const orgId = store.state.selectedOrganization?.identifier || "default";
    detailController?.abort();
    detailController = new AbortController();
    const { signal } = detailController;
    const res = await runCancellable(
      (ctx) =>
        sessionsService.details({
          orgId,
          streamName,
          sessionId,
          startTime,
          endTime,
          from: loaded.length,
          size: SESSION_TURNS_PAGE_SIZE,
          preview: true,
          ...ctx,
        }),
      { onServer: true, signal },
    );
    signal.throwIfAborted();
    const accumulated: any[] = res.data?.hits || [];

    if (accumulated.length === 0 && loaded.length === 0) {
      return { detail: null, traces: [], hasOlder: false };
    }

    // Map each trace summary to SessionTraceRow.
    //
    // Field-name + unit notes from the live response:
    //   start_time / end_time → nanoseconds (UInt64 on the span)
    //   duration              → microseconds (server returns ns/1000)
    //   spans                 → [total_spans, error_spans] tuple
    //   service_name          → [{ service_name, count, duration }]
    //   gen_ai_usage_*        → summed over LLM-call spans (chat / text_completion /
    //                           generate_content / embeddings, or no operation name)
    //   gen_ai_input_messages → FIRST_VALUE — the user question
    //
    // `startTimeMicros` / `durationNanos` on the row type are
    // misnomers — both formatters in SessionDetails.vue divide by
    // 1_000_000 / 1_000 respectively, i.e. they expect nanoseconds.
    // We keep the unit convention (nanos) so the existing template
    // keeps formatting correctly without touching the UI layer.
    //
    // Parse the per-trace user question from `gen_ai_input_messages` (already
    // in the response) so the turn-preview hover card has a message preview
    // without a second fetch. Lazy-import keeps the list-only path light.
    const { messagesFromInput } = await import("../threadView.utils");
    signal.throwIfAborted();
    const userMessageOf = (raw: any): string => {
      const msgs = messagesFromInput(raw);
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role === "user" && msgs[i].content) return msgs[i].content;
      }
      return "";
    };
    const page = accumulated.map((r: any): SessionTraceRow => {
      const spansArr = Array.isArray(r.spans) ? r.spans : [];
      const spanCount = Number(spansArr[0]) || 0;
      const errorCount = Number(spansArr[1]) || 0;
      const svcArr = Array.isArray(r.service_name) ? r.service_name : [];
      const modelsArr: string[] = Array.isArray(r.models)
        ? r.models.map(String).filter(Boolean)
        : [];
      const startNanos = Number(r.start_time) || 0;
      const endNanos = Number(r.end_time) || 0;
      return {
        traceId: String(r.trace_id ?? ""),
        startTimeMicros: startNanos,
        // Prefer the computed (end - start) so we stay in nanos —
        // the server's `duration` is already divided to micros and
        // would 1000× under-render through formatDuration.
        durationNanos: endNanos > startNanos ? endNanos - startNanos : 0,
        spanCount,
        inputTokens: Number(r.gen_ai_usage_input_tokens) || 0,
        outputTokens: Number(r.gen_ai_usage_output_tokens) || 0,
        tokens: Number(r.gen_ai_usage_total_tokens) || 0,
        cost: Number(r.gen_ai_usage_cost) || 0,
        ...unpricedFields(r),
        cacheReadInputTokens: Number(r.gen_ai_usage_cache_read_input_tokens) || 0,
        cacheCreationInputTokens: Number(r.gen_ai_usage_cache_creation_input_tokens) || 0,
        cacheReadInputCost: Number(r.gen_ai_usage_cost_cache_read_input) || 0,
        cacheCreationInputCost: Number(r.gen_ai_usage_cost_cache_creation_input) || 0,
        estimatedCostWithoutCache: Number(r.gen_ai_usage_cost_estimated_without_cache) || 0,
        cacheReadSavings: Number(r.gen_ai_usage_cost_cache_read_savings) || 0,
        netCacheImpact: Number(r.gen_ai_usage_cost_net_cache_impact) || 0,
        errorCount,
        status: errorCount > 0 ? "error" : "ok",
        model: modelsArr[0] ?? null,
        models: modelsArr,
        turnUserMessage: userMessageOf(r.gen_ai_input_messages),
        serviceName: svcArr[0]?.service_name ? String(svcArr[0].service_name) : null,
        agentName: r.agent_name ? String(r.agent_name) : null,
        userId:
          (Array.isArray(r.user_ids) &&
            r.user_ids.find(
              (value: unknown) => typeof value === "string" && value.trim().length > 0,
            )) ||
          null,
      };
    });

    // Offsets shift when a new turn arrives, so an older page can repeat a loaded turn.
    const loadedIds = new Set(loaded.map((tr) => tr.traceId));
    const traces = [...loaded, ...page.filter((tr) => !loadedIds.has(tr.traceId))].sort(
      (a, b) => a.startTimeMicros - b.startTimeMicros,
    );
    // `total` keeps ids whose spans were deleted, so a page adding no turn also ends loading.
    const total = Number(res.data?.total) || 0;
    const exhausted =
      accumulated.length === 0 ||
      traces.length === loaded.length ||
      loaded.length + SESSION_TURNS_PAGE_SIZE >= total;
    const turns = exhausted ? traces.length : Math.max(total, traces.length);

    // Roll the per-trace rows up into the session-level detail.
    let firstSeenNanos = Infinity;
    let lastSeenNanos = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalTokens = 0;
    let totalCost = 0;
    let totalCacheReadInputTokens = 0;
    let totalCacheCreationInputTokens = 0;
    let totalCacheReadInputCost = 0;
    let totalCacheCreationInputCost = 0;
    let totalEstimatedCostWithoutCache = 0;
    let totalCacheReadSavings = 0;
    let totalNetCacheImpact = 0;
    let totalUnpricedTokens = 0;
    const unpricedModels = new Set<string>();
    let totalErrors = 0;
    let userId: string | null = null;
    let serviceName: string | null = null;
    for (const t of traces) {
      const sn = t.startTimeMicros;
      const en = sn + t.durationNanos;
      if (sn && sn < firstSeenNanos) firstSeenNanos = sn;
      if (en > lastSeenNanos) lastSeenNanos = en;
      totalInputTokens += t.inputTokens;
      totalOutputTokens += t.outputTokens;
      totalTokens += t.tokens;
      totalCost += t.cost;
      totalUnpricedTokens += t.unpricedTokens;
      for (const m of t.unpricedModels) unpricedModels.add(m);
      totalCacheReadInputTokens += t.cacheReadInputTokens;
      totalCacheCreationInputTokens += t.cacheCreationInputTokens;
      totalCacheReadInputCost += t.cacheReadInputCost;
      totalCacheCreationInputCost += t.cacheCreationInputCost;
      totalEstimatedCostWithoutCache += t.estimatedCostWithoutCache;
      totalCacheReadSavings += t.cacheReadSavings;
      totalNetCacheImpact += t.netCacheImpact;
      totalErrors += t.errorCount;
      if (!userId && t.userId) userId = t.userId;
      if (!serviceName && t.serviceName) serviceName = t.serviceName;
    }
    if (firstSeenNanos === Infinity) firstSeenNanos = 0;

    const detail: SessionDetail = {
      sessionId,
      userId,
      serviceName,
      firstSeenMicros: firstSeenNanos,
      durationNanos: lastSeenNanos > firstSeenNanos ? lastSeenNanos - firstSeenNanos : 0,
      turns,
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      tokens: totalTokens,
      cost: totalCost,
      unpricedTokens: totalUnpricedTokens,
      unpricedModels: [...unpricedModels],
      cacheReadInputTokens: totalCacheReadInputTokens,
      cacheCreationInputTokens: totalCacheCreationInputTokens,
      cacheReadInputCost: totalCacheReadInputCost,
      cacheCreationInputCost: totalCacheCreationInputCost,
      estimatedCostWithoutCache: totalEstimatedCostWithoutCache,
      cacheReadSavings: totalCacheReadSavings,
      netCacheImpact: totalNetCacheImpact,
      errorCount: totalErrors,
      status: totalErrors > 0 ? "error" : "ok",
    };

    return { detail, traces, hasOlder: !exhausted };
  }

  /**
   * Fetch the message payload for a single turn (one trace). Used by
   * the SessionDetails accordion when a turn row is expanded.
   *
   * Fetches every `gen_ai` span of the trace in one query — tool spans
   * included, so the LLM/tool call badges can be counted client-side rather
   * than via a second COUNT query — and hands them to `buildTurnDetail`,
   * the same projection the session-detail turn cards use.
   */
  async function fetchTurnDetail(
    streamName: string,
    traceId: string,
    startTime: number,
    endTime: number,
    opts: FetchTurnDetailOptions = {},
  ): Promise<TurnDetail> {
    if (!streamName || !traceId || !startTime || !endTime) {
      return {
        traceId,
        userMessage: null,
        assistantMessage: null,
        model: null,
        llmCalls: 0,
        toolCalls: 0,
        otherCalls: 0,
        otherOps: [],
        spans: [],
      };
    }
    if (opts.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const orgId = store.state.selectedOrganization?.identifier || "default";
    const safeCacheCols = sanitizeCacheColumns(opts.cacheColumns);
    const limit = Math.max(50, opts.limit ?? 200);
    const cacheKey = `${orgId}|${streamName}|${traceId}|${startTime}|${endTime}|${safeCacheCols.join(",")}|${limit}`;
    if (!opts.bypassCache) {
      const cached = turnDetailCache.get(cacheKey);
      if (cached && cached.gen === turnCacheGen) {
        turnDetailCache.delete(cacheKey);
        turnDetailCache.set(cacheKey, cached);
        return cached.detail;
      }
      const inFlight = inFlightTurnFetches.get(cacheKey);
      if (inFlight && !opts.signal) return inFlight;
    }

    const gen = turnCacheGen;
    const keyRev = (turnKeyRevisions.get(cacheKey) ?? 0) + 1;
    turnKeyRevisions.set(cacheKey, keyRev);
    const controller = new AbortController();
    const onCallerAbort = () => controller.abort();
    opts.signal?.addEventListener("abort", onCallerAbort, { once: true });
    activeTurnRequests.set(controller, null);

    const streamKey = `${orgId}|${streamName}`;
    const quotedStream = quoteSqlIdentifier(streamName);
    const buildSql = (includeToolName: boolean) =>
      compactSql(`
        SELECT
          span_id, trace_id, operation_name, gen_ai_operation_name,
          ${includeToolName ? "gen_ai_tool_name," : ""}
          duration, start_time, end_time,
          span_status, status_message,
          gen_ai_request_model, gen_ai_response_model,
          gen_ai_usage_cost, gen_ai_usage_total_tokens,
          ${safeCacheCols.map((c) => `${c},`).join(" ")}
          gen_ai_input_messages, gen_ai_output_messages
        FROM ${quotedStream}
        WHERE trace_id = ${sqlLiteral(traceId)}
          AND gen_ai_operation_name IS NOT NULL
        ORDER BY start_time ASC
        LIMIT ${limit}
      `);

    const request = (async (): Promise<TurnDetail> => {
      try {
        let includeToolName = !streamsWithoutToolName.has(streamKey);
        let hits: unknown[];
        try {
          hits = await executeQuery(buildSql(includeToolName), startTime, endTime, "traces", {
            signal: controller.signal,
            rejectIncomplete: true,
          });
        } catch (err) {
          if (includeToolName && isMissingToolNameFieldError(err)) {
            if (gen === turnCacheGen) streamsWithoutToolName.add(streamKey);
            includeToolName = false;
            hits = await executeQuery(buildSql(false), startTime, endTime, "traces", {
              signal: controller.signal,
              rejectIncomplete: true,
            });
          } else {
            throw err;
          }
        }
        controller.signal.throwIfAborted();
        const { buildTurnDetail } = await import("../threadView.utils");
        controller.signal.throwIfAborted();
        const spans = (hits || []) as Record<string, unknown>[];
        const detail: TurnDetail = { ...buildTurnDetail(traceId, spans), spans };
        if (gen === turnCacheGen && turnKeyRevisions.get(cacheKey) === keyRev) {
          if (turnDetailCache.size >= MAX_TURN_DETAIL_CACHE) {
            const oldestKey = turnDetailCache.keys().next().value;
            if (oldestKey !== undefined) turnDetailCache.delete(oldestKey);
          }
          turnDetailCache.set(cacheKey, { gen, detail });
        }
        return detail;
      } finally {
        activeTurnRequests.delete(controller);
        opts.signal?.removeEventListener("abort", onCallerAbort);
      }
    })();

    activeTurnRequests.set(controller, { key: cacheKey, request });
    if (!opts.bypassCache && !opts.signal) {
      inFlightTurnFetches.set(cacheKey, request);
      request
        .finally(() => {
          if (inFlightTurnFetches.get(cacheKey) === request) inFlightTurnFetches.delete(cacheKey);
        })
        .catch(() => {});
    }
    return request;
  }

  /** Lightweight streaming aggregate for Tool Hotspots without loading message payloads. */
  async function fetchToolHotspots(
    streamName: string,
    turns: (string | Pick<SessionTraceRow, "traceId" | "spanCount">)[],
    startTime: number,
    endTime: number,
    signal?: AbortSignal,
  ): Promise<ToolHotspotAggregateRow[]> {
    if (!streamName || !turns.length || !startTime || !endTime) return [];
    const orgId = store.state.selectedOrganization?.identifier || "default";
    const streamKey = `${orgId}|${streamName}`;
    const gen = turnCacheGen;
    if (streamsWithoutToolName.has(streamKey)) return [];
    const normalizedTurns = turns
      .map((item) => (typeof item === "string" ? { traceId: item, spanCount: 10 } : item))
      .filter((item) => Boolean(item.traceId));
    if (!normalizedTurns.length) return [];
    const chunks = chunkTurnsBySpans(
      normalizedTurns,
      SESSION_SPANS_PER_QUERY,
      TOOL_HOTSPOTS_TRACE_BATCH,
    );
    const quotedStream = quoteSqlIdentifier(streamName);
    const pages = await Promise.allSettled(
      chunks.map(({ traceIds, limit }) => {
        const inList = traceIds.map(sqlLiteral).join(",");
        const sql = compactSql(`
          SELECT
            gen_ai_tool_name,
            trace_id,
            COUNT(*) AS calls,
            COALESCE(SUM(duration), 0) AS total_duration_us,
            COALESCE(MAX(duration), 0) AS max_duration_us
          FROM ${quotedStream}
          WHERE trace_id IN (${inList})
            AND gen_ai_operation_name = 'execute_tool'
          GROUP BY gen_ai_tool_name, trace_id
          ORDER BY calls DESC, total_duration_us DESC
          LIMIT ${limit}
        `);
        return executeQuery(sql, startTime, endTime, "traces", { signal, rejectIncomplete: true });
      }),
    );
    const rows: ToolHotspotAggregateRow[] = [];
    const failedTraceIds: string[] = [];
    let succeededBatches = 0;
    let hardError: unknown = null;
    pages.forEach((page, idx) => {
      if (page.status === "fulfilled") {
        succeededBatches++;
        for (const hit of page.value || []) {
          rows.push({
            toolName: String(hit.gen_ai_tool_name || ""),
            traceId: String(hit.trace_id || ""),
            calls: Number(hit.calls) || 0,
            totalDurationUs: Number(hit.total_duration_us) || 0,
            maxDurationUs: Number(hit.max_duration_us) || 0,
          });
        }
      } else if (isMissingToolNameFieldError(page.reason)) {
        if (gen === turnCacheGen) streamsWithoutToolName.add(streamKey);
        succeededBatches++;
      } else {
        hardError ??= page.reason;
        failedTraceIds.push(...chunks[idx].traceIds);
      }
    });
    if (failedTraceIds.length === 0) return rows;
    if (succeededBatches === 0) throw hardError;
    throw new PartialToolHotspotsError(rows, failedTraceIds);
  }

  /** Lightweight per-span cache metadata for session-wide KPI parity without transferring message payloads. */
  async function fetchSessionCacheMetadata(
    streamName: string,
    turns: Pick<SessionTraceRow, "traceId" | "spanCount">[],
    startTime: number,
    endTime: number,
    cacheColumns: string[] = [],
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>[]> {
    const safeCacheCols = sanitizeCacheColumns(cacheColumns);
    if (!streamName || !turns.length || !safeCacheCols.length || !startTime || !endTime) return [];
    const chunks = chunkTurnsBySpans(turns);
    const quotedStream = quoteSqlIdentifier(streamName);
    const usagePredicate = [
      "COALESCE(gen_ai_usage_total_tokens, 0) > 0",
      ...safeCacheCols.map((c) => `COALESCE(${c}, 0) > 0`),
    ].join(" OR ");
    // Scalar-only WHERE keeps gen_ai_input_messages pruned at the Parquet reader.
    const pages = await Promise.all(
      chunks.map(({ traceIds, limit }) => {
        const inList = traceIds.map(sqlLiteral).join(",");
        const sql = compactSql(`
          SELECT
            span_id, trace_id, start_time, gen_ai_operation_name,
            gen_ai_request_model, gen_ai_response_model,
            gen_ai_usage_total_tokens,
            ${safeCacheCols.join(", ")}
          FROM ${quotedStream}
          WHERE trace_id IN (${inList})
            AND gen_ai_operation_name IN ('chat', 'text_completion', 'generate_content')
            AND (${usagePredicate})
          ORDER BY start_time ASC
          LIMIT ${limit}
        `);
        return executeQuery(sql, startTime, endTime, "traces", { signal, rejectIncomplete: true });
      }),
    );
    return pages.flatMap((rows) => (rows || []) as Record<string, unknown>[]);
  }

  /** Two-stage search: find candidate traceIds on server, then verify against each candidate turn's full LLM spans. */
  async function fetchMatchingTurnIds(
    streamName: string,
    turns: (string | Pick<SessionTraceRow, "traceId" | "spanCount">)[],
    query: string,
    startTime: number,
    endTime: number,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const trimmed = query.trim();
    if (!streamName || !turns.length || !trimmed || !startTime || !endTime) return [];
    const normalized = turns
      .map((item) => (typeof item === "string" ? { traceId: item, spanCount: 10 } : item))
      .filter((item) => Boolean(item.traceId));
    if (!normalized.length) return [];

    const turnById = new Map(normalized.map((t) => [t.traceId, t]));
    const quotedStream = quoteSqlIdentifier(streamName);
    const idBatches = chunkTurnsBySpans(
      normalized,
      SESSION_SPANS_PER_QUERY,
      TOOL_HOTSPOTS_TRACE_BATCH,
    );
    const lit = sqlLiteral(trimmed);
    const jsonEscaped = JSON.stringify(trimmed).slice(1, -1);
    const matchTerms = jsonEscaped !== trimmed ? [lit, sqlLiteral(jsonEscaped)] : [lit];
    const matchClause = matchTerms
      .map(
        (term) =>
          `str_match_ignore_case(gen_ai_input_messages, ${term}) OR str_match_ignore_case(gen_ai_output_messages, ${term})`,
      )
      .join(" OR ");
    const idPages = await Promise.all(
      idBatches.map(({ traceIds }) => {
        const inList = traceIds.map(sqlLiteral).join(",");
        // Interpolate user search literals after compactSql so repeated spaces inside queries stay verbatim.
        const sql =
          `SELECT DISTINCT trace_id FROM ${quotedStream} ` +
          `WHERE trace_id IN (${inList}) ` +
          `AND (gen_ai_operation_name IS NULL OR gen_ai_operation_name != 'execute_tool') ` +
          `AND (${matchClause}) ` +
          `LIMIT ${traceIds.length}`;
        return executeQuery(sql, startTime, endTime, "traces", { signal, rejectIncomplete: true });
      }),
    );

    const candidateTurns: Pick<SessionTraceRow, "traceId" | "spanCount">[] = [];
    const seenCandidates = new Set<string>();
    for (const hits of idPages) {
      for (const hit of (hits || []) as Record<string, unknown>[]) {
        const tid = String(hit?.trace_id || "");
        if (!tid || seenCandidates.has(tid)) continue;
        seenCandidates.add(tid);
        candidateTurns.push(turnById.get(tid) ?? { traceId: tid, spanCount: 10 });
      }
    }
    if (!candidateTurns.length) return [];

    // Fetch all non-tool spans for candidate turns so buildTurnDetail checks the true final assistant answer.
    const spanBatches = chunkTurnsBySpans(
      candidateTurns,
      SESSION_SPANS_PER_QUERY,
      TOOL_HOTSPOTS_TRACE_BATCH,
    );
    const spanPages = await Promise.all(
      spanBatches.map(({ traceIds, limit }) => {
        const inList = traceIds.map(sqlLiteral).join(",");
        const sql = compactSql(`
          SELECT
            span_id, trace_id, start_time, gen_ai_operation_name,
            gen_ai_input_messages, gen_ai_output_messages
          FROM ${quotedStream}
          WHERE trace_id IN (${inList})
            AND (gen_ai_operation_name IS NULL OR gen_ai_operation_name != 'execute_tool')
          ORDER BY start_time ASC
          LIMIT ${limit}
        `);
        return executeQuery(sql, startTime, endTime, "traces", { signal, rejectIncomplete: true });
      }),
    );

    const byTrace = new Map<string, Record<string, unknown>[]>();
    for (const hits of spanPages) {
      for (const hit of (hits || []) as Record<string, unknown>[]) {
        const tid = String(hit?.trace_id || "");
        if (!tid) continue;
        const list = byTrace.get(tid);
        if (list) list.push(hit);
        else byTrace.set(tid, [hit]);
      }
    }
    if (!byTrace.size) return [];
    const { buildTurnDetail } = await import("../threadView.utils");
    const needle = trimmed.toLowerCase();
    const matched: string[] = [];
    for (const [tid, spans] of byTrace.entries()) {
      const detail = buildTurnDetail(tid, spans);
      const userText = detail.userMessage?.content?.toLowerCase() ?? "";
      const assistantText = detail.assistantMessage?.content?.toLowerCase() ?? "";
      if (userText.includes(needle) || assistantText.includes(needle)) {
        matched.push(tid);
      }
    }
    return matched;
  }

  /**
   * Fetch all gen_ai spans of the given turns, by trace id so tool-execution spans are included.
   * `cacheColumns` are selected only when the caller knows the stream has them.
   */
  async function fetchSessionSpans(
    streamName: string,
    turns: Pick<SessionTraceRow, "traceId" | "spanCount">[],
    startTime: number,
    endTime: number,
    cacheColumns: string[] = [],
  ): Promise<any[]> {
    if (!streamName || !turns.length || !startTime || !endTime) return [];
    const orgId = store.state.selectedOrganization?.identifier || "default";
    const streamKey = `${orgId}|${streamName}`;
    const gen = turnCacheGen;
    const safeCacheCols = sanitizeCacheColumns(cacheColumns);
    const quotedStream = quoteSqlIdentifier(streamName);
    const chunks = chunkTurnsBySpans(turns);
    const buildChunkSql = (traceIds: string[], limit: number, includeToolName: boolean) => {
      const inList = traceIds.map(sqlLiteral).join(",");
      return compactSql(`
        SELECT
          span_id, trace_id, operation_name, gen_ai_operation_name,
          ${includeToolName ? "gen_ai_tool_name," : ""}
          duration, start_time, end_time,
          span_status, status_message,
          gen_ai_request_model, gen_ai_response_model,
          gen_ai_usage_cost, gen_ai_usage_total_tokens,
          ${safeCacheCols.map((c) => `${c},`).join(" ")}
          gen_ai_input_messages, gen_ai_output_messages
        FROM ${quotedStream}
        WHERE trace_id IN (${inList})
          AND gen_ai_operation_name IS NOT NULL
        ORDER BY start_time ASC
        LIMIT ${limit}
      `);
    };
    const pages = await Promise.allSettled(
      chunks.map(async ({ traceIds, limit }) => {
        const includeToolName = !streamsWithoutToolName.has(streamKey);
        try {
          return await executeQuery(
            buildChunkSql(traceIds, limit, includeToolName),
            startTime,
            endTime,
            "traces",
            { rejectIncomplete: true },
          );
        } catch (err) {
          if (includeToolName && isMissingToolNameFieldError(err)) {
            if (gen === turnCacheGen) streamsWithoutToolName.add(streamKey);
            return await executeQuery(
              buildChunkSql(traceIds, limit, false),
              startTime,
              endTime,
              "traces",
              { rejectIncomplete: true },
            );
          }
          throw err;
        }
      }),
    );
    // One failed query leaves out only its own turns, not the whole session.
    const rows = pages.flatMap((p) => (p.status === "fulfilled" ? p.value || [] : []));
    const failed = pages.flatMap((p, i) => (p.status === "rejected" ? [i] : []));
    if (!failed.length) return rows;
    if (failed.length === pages.length) throw (pages[0] as PromiseRejectedResult).reason;
    throw new PartialSpansError(
      rows,
      failed.flatMap((i) => chunks[i].traceIds),
    );
  }

  /** Cancels the list fetch and every request of this instance; the list keeps its previous rows. */
  function cancelAllSessionStreams() {
    // An unmounting detail view must not cancel the next list's page.
    if (activePage && activePage === pageController) {
      fetchSeq++;
      activePage.abort();
      activePage = undefined;
      loading.value = false;
    }
    detailController?.abort();
    for (const [c, entry] of activeTurnRequests) {
      c.abort();
      if (entry && inFlightTurnFetches.get(entry.key) === entry.request) {
        inFlightTurnFetches.delete(entry.key);
      }
    }
    activeTurnRequests.clear();
    cancelAll();
  }

  return {
    sessions,
    total,
    hasMore,
    loading,
    error,
    hasLoadedOnce,
    lastRunAt,
    loadedOrg,
    loadedStartTime,
    loadedEndTime,
    loadedRangeKey,
    loadedStream,
    loadedAgentFilter,
    currentPage,
    rowsPerPage,
    searchFilter,
    sortBy,
    sortOrder,
    agents,
    agentsLoaded,
    agentsError,
    agentsOrg,
    fetchPage,
    fetchSession,
    fetchTurnDetail,
    fetchSessionSpans,
    fetchToolHotspots,
    fetchSessionCacheMetadata,
    fetchMatchingTurnIds,
    clearTurnDetailCache,
    cancelAll: cancelAllSessionStreams,
  };
}
