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
import { onQueryPurge } from "@/composables/query/queryClient";
import type { AgentsLoadError } from "@/enterprise/composables/useAgentScope";
import type { SessionListPage, SessionListQuery } from "./useSessionNavContext";
import { isCancelledRequest, useLLMStreamQuery } from "./useLLMStreamQuery";
import { compactSql } from "../config/llmInsightsPanels";
import { sqlLiteral } from "@/utils/query/sqlFilterBuilder";
import { quoteSqlIdentifier } from "@/utils/telemetryCorrelation";
import { IncompleteSearchError } from "@/utils/searchComplete";
import { QueryObserver } from "@tanstack/vue-query";
import { queryClient } from "@/composables/query/queryClient";
import { turnSpansQuery } from "@/services/sessions.queries";
import { sessionKeys } from "@/services/sessions.querykeys";
import { unpricedFields } from "../llmDataTrust.utils";
import {
  FAILED_SPANS_LIMIT,
  failedSpansSql,
  toFailedSpan,
  type FailedSpan,
} from "../utils/turnFailures";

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
  /** Failed spans of the loaded turns that did not fail their turn. */
  failedCalls: number;
  /** "error" when a loaded turn failed. */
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
  /** Every failed span of the turn: the failed calls, the root and the last LLM call. */
  errorSpans: number;
  /** Failed spans other than the one that failed the turn. */
  failedCalls: number;
  /** The turn's last LLM call failed; with `status` it tells which span failed the turn. */
  lastCallFailed: boolean;
  /** "error" when the turn's root span or its last LLM call failed. */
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

/** A query that was cut is sent again for twice the spans, at most this often. */
const MAX_SPAN_LIMIT_DOUBLINGS = 3;

/** Enough of a prompt to tell a real one from an empty `[]`, `{}` or `""`. */
const PROMPT_HEAD_CHARS = 64;

const TRANSCRIPT_OPS = new Set(["chat", "text_completion", "generate_content"]);

/** Whether a prompt cut to `PROMPT_HEAD_CHARS` could still be an empty value: only padding, or an empty one so far. */
function isPromptHeadUnclear(head: unknown): boolean {
  if (typeof head !== "string" || head.length < PROMPT_HEAD_CHARS) return false;
  return /^\s*(?:n(?:u(?:l(?:l\s*)?)?)?|\[\s*\]?\s*|\{\s*\}?\s*|"\s*(?:[\\"].*)?)?$/s.test(head);
}

/** Part of every cached turn's key: a refresh takes the next one, so it never joins an older read. */
let turnSpansRefresh = 0;

type TurnRef = Pick<SessionTraceRow, "traceId" | "spanCount">;
type SpanRow = Record<string, unknown>;

/** A session's spans without their messages, plus the outputs that hold tool calls no span records. */
export interface SessionOutline {
  spans: SpanRow[];
  toolCallOutputs: SpanRow[];
  /** Turns with a query that failed or ended partial: their rows may be missing. */
  failedTraceIds: string[];
}

/** Some span queries failed: `rows` holds the spans that loaded, `failedTraceIds` the turns with spans missing. */
export class PartialSpansError extends Error {
  constructor(
    readonly rows: Record<string, unknown>[],
    readonly failedTraceIds: string[],
  ) {
    super("Some session span queries failed");
  }
}

/** `limit` is never below a chunk's span total, so every span of every turn comes back. */
export function chunkTurnsBySpans(
  turns: Pick<SessionTraceRow, "traceId" | "spanCount">[],
  budget = SESSION_SPANS_PER_QUERY,
): { traceIds: string[]; limit: number }[] {
  const chunks: { traceIds: string[]; spans: number }[] = [];
  let current: { traceIds: string[]; spans: number } | null = null;
  for (const turn of turns) {
    const spans = Math.max(1, turn.spanCount);
    if (
      !current ||
      current.spans + spans > budget ||
      current.traceIds.length >= SESSION_TURNS_PAGE_SIZE
    ) {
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
  /** Turns whose root span or last LLM call failed. */
  failedTurns: number;
  /** Every other failed span of the session. */
  failedCalls: number;
  /** "error" when a turn failed. */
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
// Where the list was scrolled to when it was left. It belongs to the rows it showed: any other rows start at the top.
let leftAt: { rows: SessionRow[]; top: number } | null = null;
function keepScroll(top: number) {
  leftAt = { rows: sessions.value, top };
}
/** The kept offset, once, if the list still shows the same loaded page. */
function takeScroll(): number {
  const top = leftAt?.rows === sessions.value ? leftAt.top : 0;
  leftAt = null;
  return top;
}
// After an organization switch the list is built again: rows, page, error and refresh time of the last one would show
// until the first answer, or for good when the new organization has nothing to read. `loadedOrg` stays: SessionsList
// compares it to drop the filter of the last organization.
onQueryPurge(() => {
  activePage?.abort();
  leftAt = null;
  sessions.value = [];
  total.value = 0;
  hasMore.value = false;
  hasLoadedOnce.value = false;
  error.value = null;
  lastRunAt.value = null;
  loadedStartTime.value = null;
  loadedEndTime.value = null;
  loadedRangeKey.value = null;
  loadedStream.value = null;
  loadedAgentFilter.value = null;
  currentPage.value = 1;
});
// Agent-filter list is loaded lazily by `loadSessions` (agent mode only), so it
// lives here too — otherwise a back-navigation, which skips that load, would
// reset `agentsLoaded` to false and strand the agent picker on its skeleton.
const agents = ref<GenAiAgentListItem[]>([]);
const agentsLoaded = ref(false);
const agentsError = ref<AgentsLoadError | null>(null);
// The org `agents` belongs to: another org's list must not decide this org's
// mode or fill its picker, so SessionsList resets the three above on a mismatch.
const agentsOrg = ref<string | null>(null);
const agentsWindow = ref("");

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
        const failedTurns = Number(h.failed_turns) || 0;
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
          failedTurns,
          failedCalls: Number(h.failed_calls) || 0,
          status: failedTurns > 0 ? "error" : "ok",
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

  /** One more page of the list a session was opened from, for the stepper; `page` counts from 1. */
  async function fetchListPage(query: SessionListQuery, page: number): Promise<SessionListPage> {
    const res = await runCancellable(
      (ctx) =>
        sessionsService.list({
          orgId: query.orgId,
          streamName: query.stream,
          startTime: query.startTime,
          endTime: query.endTime,
          page: page - 1,
          pageSize: query.pageSize,
          filter: query.filter,
          sortBy: query.sortBy,
          sortOrder: query.sortOrder,
          ...ctx,
        }),
      { onServer: true },
    );
    const hasMore = res.data?.has_more ?? false;
    return {
      sessions: (res.data?.hits ?? []).map((h) => ({
        id: h.session_id,
        userId: h.user_ids?.[0] ?? "",
      })),
      total: hasMore ? null : Number(res.data?.total) || null,
      hasMore,
    };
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
    //   turn_failed           → the root span or the last LLM call failed
    //   failed_calls          → every other failed span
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
      const errorSpans = Number(spansArr[1]) || 0;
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
        errorSpans,
        failedCalls: Number(r.failed_calls) || 0,
        lastCallFailed: r.last_call_failed === true,
        status: r.turn_failed === true ? "error" : "ok",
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
    let totalFailedCalls = 0;
    let anyFailed = false;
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
      totalFailedCalls += t.failedCalls;
      anyFailed ||= t.status === "error";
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
      failedCalls: totalFailedCalls,
      status: anyFailed ? "error" : "ok",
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
      };
    }
    // Fetch all gen_ai spans for this trace in one query. No
    // gen_ai_input_messages IS NOT NULL filter, so the LLM/tool call badge
    // counts can be computed client-side from the same result set rather than
    // via a second parallel COUNT query.
    const sql = compactSql(`
      SELECT
        gen_ai_input_messages,
        gen_ai_output_messages,
        gen_ai_response_model,
        gen_ai_request_model,
        gen_ai_operation_name,
        start_time
      FROM "${streamName}"
      WHERE trace_id = ${sqlLiteral(traceId)}
        AND gen_ai_operation_name IS NOT NULL
      ORDER BY start_time ASC
      LIMIT 50
    `);

    const hits = await executeQuery(sql, startTime, endTime);

    // Lazy-import the projection so this composable stays light when only the
    // list view is in use. Shared with the session-detail turn cards and
    // ThreadView so all three classify spans identically.
    const { buildTurnDetail } = await import("../threadView.utils");
    return buildTurnDetail(traceId, hits || []);
  }

  /** Every row of one query. A turn can gain spans after its row was read, so one row more is asked for to see a cut. */
  async function readEveryRow(
    sqlFor: (limit: number) => string,
    expected: number,
    startTime: number,
    endTime: number,
    signal?: AbortSignal,
  ): Promise<SpanRow[]> {
    for (let doublings = 0, limit = expected; ; doublings++, limit *= 2) {
      const rows = await executeQuery(compactSql(sqlFor(limit + 1)), startTime, endTime, "traces", {
        rejectIncomplete: true,
        signal,
      });
      if (rows.length <= limit) return rows;
      if (doublings === MAX_SPAN_LIMIT_DOUBLINGS)
        throw new IncompleteSearchError(`More than ${limit} spans`, rows);
    }
  }

  /** Runs one query per chunk of turns; a failed chunk leaves out only its own turns, not the session. */
  async function readTurns(
    turns: TurnRef[],
    startTime: number,
    endTime: number,
    buildSql: (traceIdList: string, limit: number) => string,
    signal?: AbortSignal,
  ): Promise<{ rows: SpanRow[]; failedTraceIds: string[]; error?: unknown }> {
    const chunks = chunkTurnsBySpans(turns);
    const pages = await Promise.allSettled(
      chunks.map(({ traceIds, limit }) =>
        readEveryRow(
          (rowLimit) => buildSql(traceIds.map(sqlLiteral).join(","), rowLimit),
          limit,
          startTime,
          endTime,
          signal,
        ),
      ),
    );
    signal?.throwIfAborted();
    const rows: SpanRow[] = [];
    const failedTraceIds: string[] = [];
    let error: unknown;
    pages.forEach((page, i) => {
      if (page.status === "fulfilled") {
        rows.push(...(page.value || []));
        return;
      }
      error ??= page.reason;
      failedTraceIds.push(...chunks[i].traceIds);
      if (page.reason instanceof IncompleteSearchError) rows.push(...page.reason.rows);
    });
    return { rows, failedTraceIds, error };
  }

  /**
   * Fetch all gen_ai spans of the given turns, by trace id so tool-execution spans are included.
   * `cacheColumns` are selected only when the caller knows the stream has them.
   */
  async function fetchSessionSpans(
    streamName: string,
    turns: TurnRef[],
    startTime: number,
    endTime: number,
    cacheColumns: string[] = [],
    signal?: AbortSignal,
  ): Promise<any[]> {
    if (!streamName || !turns.length || !startTime || !endTime) return [];
    const { rows, failedTraceIds, error } = await readTurns(
      turns,
      startTime,
      endTime,
      (traceIdList, limit) => `
          SELECT
            span_id, trace_id, operation_name, gen_ai_operation_name,
            gen_ai_tool_name,
            duration, start_time, end_time,
            span_status, status_message,
            gen_ai_request_model, gen_ai_response_model,
            gen_ai_usage_cost, gen_ai_usage_total_tokens,
            ${cacheColumns.map((c) => `${c},`).join(" ")}
            gen_ai_input_messages, gen_ai_output_messages
          FROM ${quoteSqlIdentifier(streamName)}
          WHERE trace_id IN (${traceIdList})
            AND gen_ai_operation_name IS NOT NULL
          ORDER BY start_time ASC
          LIMIT ${limit}
        `,
      signal,
    );
    if (!failedTraceIds.length) return rows;
    if (!rows.length && failedTraceIds.length === turns.length) throw error;
    throw new PartialSpansError(rows, failedTraceIds);
  }

  /** One turn's spans, cached per turn so opening it again costs no request. Aborting `signal` leaves it. */
  async function fetchTurnSpans(
    streamName: string,
    turn: TurnRef,
    startTime: number,
    endTime: number,
    cacheColumns: string[],
    signal: AbortSignal,
  ): Promise<SpanRow[]> {
    signal.throwIfAborted();
    const query = turnSpansQuery(
      store.state.selectedOrganization?.identifier || "default",
      {
        stream: streamName,
        traceId: turn.traceId,
        startTime,
        endTime,
        spanCount: turn.spanCount,
        cacheColumns,
        refresh: turnSpansRefresh,
      },
      (querySignal) =>
        fetchSessionSpans(streamName, [turn], startTime, endTime, cacheColumns, querySignal),
    );
    // Counts this caller on the shared request: leaving cancels it only when no other caller remains.
    const leave = new QueryObserver(queryClient, { ...query, enabled: false }).subscribe(() => {});
    signal.addEventListener("abort", leave, { once: true });
    try {
      return await queryClient.fetchQuery(query);
    } finally {
      signal.removeEventListener("abort", leave);
      leave();
    }
  }

  /**
   * A refresh must not be answered from the cache or by a read already running: a running turn gains
   * spans and replies. A read another view waits for still ends for that view.
   */
  function expireTurnSpans(streamName: string) {
    turnSpansRefresh++;
    queryClient.removeQueries({
      queryKey: sessionKeys.turns(
        store.state.selectedOrganization?.identifier || "default",
        streamName,
      ),
      predicate: (query) => query.state.fetchStatus === "idle",
    });
  }

  /**
   * What the session's rails and KPIs need from its spans, without the prompts: one row per span, and
   * the outputs that name a tool only for turns that recorded no tool span. Spans without an operation
   * name come too when they hold input, since one of them can supply the turn row's question.
   */
  async function fetchSessionOutline(
    streamName: string,
    turns: TurnRef[],
    startTime: number,
    endTime: number,
    cacheColumns: string[],
    signal: AbortSignal,
  ): Promise<SessionOutline> {
    if (!streamName || !turns.length || !startTime || !endTime)
      return { spans: [], toolCallOutputs: [], failedTraceIds: [] };
    const from = quoteSqlIdentifier(streamName);
    const outlineOf = (traceIdList: string) => `
          SELECT
            span_id, trace_id, operation_name, gen_ai_operation_name,
            gen_ai_tool_name, duration, start_time,
            gen_ai_request_model, gen_ai_response_model, gen_ai_usage_total_tokens,
            ${cacheColumns.map((c) => `${c},`).join(" ")}
            substr(gen_ai_input_messages, 1, ${PROMPT_HEAD_CHARS}) AS prompt_head
          FROM ${from}
          WHERE trace_id IN (${traceIdList})`;
    const outline = await readTurns(
      turns,
      startTime,
      endTime,
      // Two parts: one filter with OR takes the server as long as reading every whole prompt.
      (traceIdList, limit) => `
          ${outlineOf(traceIdList)}
            AND gen_ai_operation_name IS NOT NULL
          UNION ALL
          ${outlineOf(traceIdList)}
            AND gen_ai_operation_name IS NULL AND gen_ai_input_messages IS NOT NULL
          ORDER BY start_time ASC
          LIMIT ${limit}
        `,
      signal,
    );
    if (outline.error) console.error("Session outline fetch error:", outline.error);
    const spans: SpanRow[] = outline.rows.map(({ prompt_head, ...span }) => ({
      ...span,
      gen_ai_input_messages: prompt_head,
    }));

    const unclear = spans.filter(
      (span) =>
        TRANSCRIPT_OPS.has(String(span.gen_ai_operation_name)) &&
        isPromptHeadUnclear(span.gen_ai_input_messages),
    );
    const unclearTraces = new Set(unclear.map((span) => String(span.trace_id)));
    // Its start does not tell whether such a prompt is empty, so the whole of it decides.
    const prompts = await readTurns(
      turns.filter(({ traceId }) => unclearTraces.has(traceId)),
      startTime,
      endTime,
      (traceIdList, limit) => `
          SELECT span_id, trace_id, gen_ai_input_messages
          FROM ${from}
          WHERE trace_id IN (${traceIdList})
            AND span_id IN (${unclear.map((span) => sqlLiteral(String(span.span_id))).join(",")})
          ORDER BY start_time ASC
          LIMIT ${limit}
        `,
      signal,
    );
    if (prompts.error) console.error("Session prompt fetch error:", prompts.error);
    const wholePrompts = new Map(
      prompts.rows.map((row) => [`${row.trace_id}/${row.span_id}`, row.gen_ai_input_messages]),
    );
    for (const span of unclear) {
      const whole = wholePrompts.get(`${span.trace_id}/${span.span_id}`);
      if (whole !== undefined) span.gen_ai_input_messages = whole;
    }

    const { classify } = await import("../threadView.utils");
    signal.throwIfAborted();
    const failedOutline = [...outline.failedTraceIds, ...prompts.failedTraceIds];
    const failed = new Set(failedOutline);
    const withToolSpans = new Set<string>();
    const llmSpans = new Set<string>();
    const withLlmSpans = new Set<string>();
    for (const span of spans) {
      const traceId = String(span.trace_id);
      if (String(span.gen_ai_operation_name).toLowerCase() === "execute_tool") {
        withToolSpans.add(traceId);
      } else if (classify(span) === "llm_turn") {
        withLlmSpans.add(traceId);
        llmSpans.add(`${traceId}/${span.span_id}`);
      }
    }
    // A turn with tool spans is counted by them alone, so only the others can hide calls in a reply.
    const unrecorded = turns.filter(
      ({ traceId }) =>
        withLlmSpans.has(traceId) && !withToolSpans.has(traceId) && !failed.has(traceId),
    );
    if (!unrecorded.length) return { spans, toolCallOutputs: [], failedTraceIds: failedOutline };
    // Every tool call shape `toolCallParts` reads has a key or type naming "tool" or "function".
    // An escaped letter of those names starts with \u006 or \u007.
    const outputs = await readTurns(
      unrecorded,
      startTime,
      endTime,
      (traceIdList, limit) => `
          SELECT span_id, trace_id, end_time, gen_ai_output_messages
          FROM ${from}
          WHERE trace_id IN (${traceIdList})
            AND gen_ai_operation_name IN ('chat', 'text_completion', 'generate_content')
            AND (str_match_ignore_case(gen_ai_output_messages, 'tool')
              OR str_match_ignore_case(gen_ai_output_messages, 'function')
              OR str_match_ignore_case(gen_ai_output_messages, '\\u006')
              OR str_match_ignore_case(gen_ai_output_messages, '\\u007'))
          ORDER BY start_time ASC
          LIMIT ${limit}
        `,
      signal,
    );
    if (outputs.error) console.error("Session tool call fetch error:", outputs.error);
    return {
      spans,
      toolCallOutputs: outputs.rows.filter((row) => llmSpans.has(`${row.trace_id}/${row.span_id}`)),
      failedTraceIds: [...failedOutline, ...outputs.failedTraceIds],
    };
  }

  /**
   * Final assistant reply of each turn, from outputs alone: a prompt repeats the whole conversation.
   * Every span has a row, so a turn that changed since its details were read is known by its count.
   */
  async function fetchTurnReplies(
    streamName: string,
    turns: TurnRef[],
    startTime: number,
    endTime: number,
    signal: AbortSignal,
  ): Promise<{
    replies: Map<string, string>;
    /** Turns with other spans than their details counted, so their question may be another one. */
    changedTraceIds: string[];
    /** Turns this read does not settle: the changed ones too. */
    failedTraceIds: string[];
  }> {
    const { rows, failedTraceIds, error } = await readTurns(
      turns,
      startTime,
      endTime,
      (traceIdList, limit) => `
          SELECT span_id, trace_id, start_time, gen_ai_operation_name,
            CASE WHEN lower(gen_ai_operation_name) != 'execute_tool'
              THEN gen_ai_output_messages END AS reply_output
          FROM ${quoteSqlIdentifier(streamName)}
          WHERE trace_id IN (${traceIdList})
          ORDER BY start_time ASC
          LIMIT ${limit}
        `,
      signal,
    );
    if (error) console.error("Session reply fetch error:", error);
    const { buildTurnDetail } = await import("../threadView.utils");
    signal.throwIfAborted();
    const byTrace = new Map<string, SpanRow[]>();
    for (const { reply_output, ...span } of rows) {
      const traceId = String(span.trace_id);
      const row = { ...span, gen_ai_output_messages: reply_output };
      const spans = byTrace.get(traceId);
      if (spans) spans.push(row);
      else byTrace.set(traceId, [row]);
    }
    const failed = new Set(failedTraceIds);
    const replies = new Map<string, string>();
    const changedTraceIds: string[] = [];
    for (const { traceId, spanCount } of turns) {
      if (failed.has(traceId)) continue;
      const spans = byTrace.get(traceId) ?? [];
      if (spans.length !== spanCount) changedTraceIds.push(traceId);
      const detail = buildTurnDetail(traceId, spans);
      replies.set(traceId, detail.assistantMessage?.content ?? "");
    }
    return { replies, changedTraceIds, failedTraceIds: [...failedTraceIds, ...changedTraceIds] };
  }

  /** The failed spans of the given turns, read when the session opens; `columns` are the stream's text columns. */
  async function fetchTurnFailedSpans(
    streamName: string,
    turns: Pick<SessionTraceRow, "traceId" | "errorSpans">[],
    startTime: number,
    endTime: number,
    columns: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<FailedSpan[]> {
    if (!streamName || !turns.length || !startTime || !endTime) return [];
    // Each turn's exact failed-span count sizes its chunk, so no chunk is cut.
    const chunks = chunkTurnsBySpans(
      turns.map((tr) => ({ traceId: tr.traceId, spanCount: tr.errorSpans })),
      FAILED_SPANS_LIMIT,
    );
    const pages = await Promise.all(
      chunks.map(({ traceIds, limit }) =>
        executeQuery(
          failedSpansSql(streamName, traceIds, columns, limit),
          startTime,
          endTime,
          "traces",
          { signal },
        ),
      ),
    );
    return pages.flatMap((rows) => (rows || []).map(toFailedSpan));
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
    agentsWindow,
    fetchPage,
    fetchListPage,
    keepScroll,
    takeScroll,
    fetchSession,
    fetchTurnDetail,
    fetchSessionSpans,
    fetchTurnFailedSpans,
    fetchTurnSpans,
    expireTurnSpans,
    fetchSessionOutline,
    fetchTurnReplies,
    cancelAll: cancelAllSessionStreams,
  };
}
