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

import type { AxiosRequestConfig } from "axios";
import { z } from "zod";

import type { CreditMode, StoredTurn, Tri } from "@/composables/assistant";
import { licenseDeniedFeatures } from "@/utils/featureGate";
import { getUUIDv7 } from "@/utils/uuid";

import http from "./http";

/** `GET /api/{org}/ai/capabilities` (B-06); every field is optional so consumers only read it. */
export interface AssistantCapabilitiesResponse {
  health?: {
    status?: "ok" | "down" | "unreachable" | "unknown";
    checked_at?: number | string;
    last_error?: string | { message?: string; at?: string };
    /** False when the server has no shared secret, so every change the assistant asks for is refused. */
    approvals_enforced?: boolean;
  };
  model?: string;
  agent_version?: string;
  model_provider?: string;
  redaction_applied?: boolean;
  can_chat?: boolean;
  can_write?: boolean;
  can_use_tools?: boolean;
  can_share?: boolean;
  can_read_shares?: boolean;
  persistence?: boolean;
  public_links?: boolean;
  agents?: unknown[];
  toolsets?: unknown[];
  toolset_secret_merge?: boolean;
  policy_enforced?: boolean;
  retention_days?: number;
  attachments?: boolean;
  /** `/confirm {id, extend:true}` resets a card's expiry. */
  approval_extend?: boolean;
  /** Split user and background extension budgets (W-10); the `{user, background}` sizes when given. */
  approval_extend_budgets?: boolean | { user?: number; background?: number };
  context_used?: boolean;
  answer_locale?: boolean;
  history_search?: boolean;
  history_pins?: boolean;
  history_import?: boolean;
  can_read_history?: boolean;
  /** `chat_stream` takes `replaces_turn_id`. */
  turn_versions?: boolean;
  rca_chat_mode?: boolean;
  data_sharing_level?: string;
  rca_feedback?: boolean;
  /** `/ai/events` streams chat-list changes; off by default. */
  live_sync?: boolean;
  gate?: string;
}

/** `GET /api/{org}/ai/usage`, validated; `resetsAt` (ms) only once the server sends `resets_at`. */
export interface AssistantUsage {
  mode: CreditMode;
  credits_used: number;
  credits_limit: number;
  resetsAt?: number;
  /** Credits one chat message and one incident analysis take. */
  costs?: { chat: number; incident: number };
  /** Credits spent so far, by feature. */
  used_by_feature?: { chat: number; incident: number; incident_reanalysis: number };
  /** A contract org whose credits are out needs sales, not a subscription. */
  requires_additional_credits?: boolean;
}

/** `POST /api/{org}/ai/capabilities/test` (B-06): no chat, no credit. */
export interface AssistantCapabilitiesTestResponse {
  ok: boolean;
  duration_ms: number;
  error?: string;
}

/** `POST /ai/confirm/{sid}`; Edit then approve resolves as a deny, so there is no `edits` (round 2 X-30). */
export interface ConfirmBody {
  approved?: boolean;
  scope?: string;
  items?: string[];
  reply?: string;
  /** Answers the question card `id`, with a choice's id or the user's own text. */
  answer?: string;
  /** Asks for more time on the card `id` instead of deciding. */
  id?: string;
  extend?: boolean;
  /** Which budget an extend spends; absent reads as `user`. */
  by?: "user" | "background";
}

/** o2-ai answers a delete batch item by item; a permission or CLI answer only echoes the decision. */
export interface ConfirmResponse {
  approved?: boolean;
  deleted?: boolean | number;
  count?: number;
  total?: number;
  results?: unknown[];
  /** The same rows as `results`, under the name newer servers use. */
  items?: unknown[];
  kind?: string;
  /** A permission approve: false when the agent was never unblocked. */
  replied?: boolean;
  /** The card's new expiry after `extend`. */
  expires_at?: number;
  user_extends_left?: number;
  background_extends_left?: number;
  /** What the decision came to; older servers send no `resolved`. */
  resolved?: { outcome?: string; detail?: string; code?: string } | null;
  /** Whether the grant a chat or always approve asked for was stored; absent for any other decision. */
  grant?: { stored?: boolean; reason?: unknown } | null;
  /** An approved write's follow-up turn: `query` goes as the chat's next message, done or failed alike. */
  resume?: { approval_id: string; query: string };
}

/** The restored object, when the server's action ledger can undo an entry. */
export interface UndoResponse {
  /** The undo's own ledger row, not the object: that is `target.id`. */
  id?: string;
  target?: { id?: string | null };
}

/** `POST /api/{org}/ai/feedback`; the server keeps the vote with its chat only when `turn_id` names a stored turn. */
export interface AnswerFeedbackBody {
  rating: "up" | "down";
  feedback_type: "thumbs_up" | "thumbs_down";
  /** The reason picked for a down vote; a stored vote reads it back. */
  comment?: string;
  turn_id: string;
  session_id: string;
  trace_id?: string;
}

/** `stored` is false when the vote reached the AI service but not the chat's record; `unavailable` is a storage error. */
export interface AnswerFeedbackResponse {
  stored?: boolean;
  stored_reason?: "history_disabled" | "not_a_vote" | "no_session" | "unknown_turn" | "unavailable";
}

/** One row of `GET /api/{org}/ai/chats`; the marker, pin and agent fields are absent on today's server. */
export interface ChatSummaryWire {
  session_id: string;
  title: string;
  /** Microseconds. */
  created_at: number;
  updated_at: number;
  last_committed_seq: number;
  forked_from_share?: string;
  /** C1: the chat and answer this chat was branched from; null on any other chat. */
  branched_from?: { session_id: string; turn_id: string; title: string } | null;
  active_turn?: boolean;
  active_turn_id?: string;
  pending_approval?: boolean;
  pinned?: boolean;
  agent_type?: string | null;
  /** The AutoResolve run behind a chat whose `agent_type` is `autoresolve`. */
  autoresolve_run_id?: string;
  origin?: string;
  /** `state=active` (W-11); each absent on a server without it. */
  last_turn_status?: string | null;
  /** Microseconds. */
  last_turn_ended_at?: number | null;
  seen?: boolean;
  /** The `x-o2-assistant-client-id` of the tab that runs the active turn. */
  active_turn_client_id?: string | null;
}

export interface ChatsPage {
  chats: ChatSummaryWire[];
  next_cursor?: string | null;
  retention_days?: number;
  /** Every chat of this user in the org, when the server counts them. */
  total?: number;
}

/** `GET /api/{org}/ai/chats/{sid}`; `not_modified` keeps the caller's copy. */
export interface ChatDetail extends ChatSummaryWire {
  not_modified?: boolean;
  state_version?: string;
  turns?: StoredTurn[];
  partial_from_seq?: number;
  has_more?: boolean;
  /** Each approval card the chat raised and the server's record of its decision. */
  approvals?: ChatApproval[];
  /** A fork's or branch's carried turns, which come before the chat's own; `as_of` is microseconds. */
  seed?: { turns: StoredTurn[]; owner_name?: string; title?: string; as_of?: number };
}

export interface ChatApproval {
  id: string;
  /** `withdrawn` and a denied row's `expired` come from the stored `confirmation_resolved`, since the row stores both as `denied`. */
  status: "pending" | "approved" | "denied" | "expired" | "withdrawn";
  /** Epoch ms of the decision, from the stored `confirmation_resolved`. */
  at?: number;
  /** The expiry the server holds now, so a returning tab never counts down a stale one. */
  expires_at?: number;
  user_extends_left?: number;
  /** The stored `confirmation_required` frame; the turns never hold it, so a reload rebuilds the card from here. */
  card?: Record<string, unknown>;
  /** What the stored `confirmation_resolved` says the approve came to; the turn's own copy of that frame lacks it. */
  resolved?: {
    outcome?: string;
    code?: string;
    detail?: string;
    scope?: "once" | "chat" | "always";
    /** Per-target results, when the server stores them; the reducer bounds each one. */
    items?: unknown[];
  };
}

/** One row of the action ledger (`GET /ai/activity`), as far as a chat's records read it. */
export interface ChatActivityRow {
  id: string;
  /** Microseconds. */
  at: number;
  target: { type?: string; id?: string | null; name?: string | null };
  result: { state: string; message?: string };
  undo: { available: boolean; until?: number; reason?: string };
  chat_id?: string;
  undo_of?: string;
  /** The tool that made the change, e.g. `MuteAlert`. */
  tool?: string;
  /** `standing` rows ran under a grant; `grant_id` is absent once that grant was revoked, and `id` is the approval a granted write's live frame names. */
  approval?: { kind: string; by?: string; id?: string; scope?: string; grant_id?: string };
}

export interface ChatImportItem {
  client_id: string;
  title: string;
  created: number;
  origin: string;
  pinned?: boolean;
  turns: StoredTurn[];
}

export interface ChatImportResult {
  imported: { client_id: string; session_id: string }[];
  skipped: string[];
  failed: { client_id: string; code: string }[];
}

export interface ListChatsParams {
  cursor?: string | null;
  limit?: number;
  /** Sent only when the server advertises `history_search`; today's server ignores it. */
  q?: string;
}

export const PROBE_TIMEOUT_MS = 5_000;

/** Past OpenObserve's 60 s `/confirm` relay, so its own answer lands first; an approve adds time per item. */
export const CONFIRM_TIMEOUT_MS = 65_000;

/** An undo with no answer by then reads as unconfirmed. */
export const UNDO_TIMEOUT_MS = 15_000;

/** What `capabilities` resolves to when the license does not include the assistant (403 + 40001). */
export const CAPABILITIES_NOT_ENTITLED: Readonly<AssistantCapabilitiesResponse> = Object.freeze({
  gate: "not_entitled",
  can_chat: false,
});

// Assistant calls render their own 403 and 503 and handle 401 without the interceptor's logout-and-reload.
const ASSISTANT_REQUEST: AxiosRequestConfig = {
  silentForbidden: true,
  silentAuthzUnavailable: true,
  assistantManaged: true,
};

// A cancel must outlive the page that sent it (sign-out, tab close), which only fetch's keepalive gives.
const KEEPALIVE_REQUEST: AxiosRequestConfig = {
  ...ASSISTANT_REQUEST,
  adapter: "fetch",
  fetchOptions: { keepalive: true },
};

const enc = encodeURIComponent;

// The server's own page size (`chats.rs` default), so Load older and the client search see the same pages.
const CHATS_PAGE = 50;
// The server's largest page (`chats.rs` `MAX_PAGE`).
const ACTIVE_CHATS_PAGE = 200;
const PINNED_CHATS_PAGE = 200;
const MAX_PINNED_PAGES = 10;
// A node from before the pinned filter is asked again after this, so a rolling upgrade does not keep the filter off.
const PINNED_IGNORED_RETRY_MS = 5 * 60_000;

const inProgress = (chat: ChatSummaryWire) =>
  !!chat.active_turn || !!chat.pending_approval || chat.seen === false;

const statusOf = (err: unknown): number | undefined =>
  (err as { response?: { status?: number } })?.response?.status;

const CREDIT_MODES: ReadonlySet<string> = new Set([
  "free",
  "consent_required",
  "pay_as_you_go",
  "exhausted",
]);

// A count past the safe-integer range is not a count; it would render as hundreds of digits.
const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(Math.floor(value)) && value >= 0
    ? Math.floor(value)
    : null;

/** Every key a safe count, or null, so a half-filled breakdown never shows. */
function counts<K extends string>(body: unknown, keys: readonly K[]): Record<K, number> | null {
  if (!body || typeof body !== "object") return null;
  const out = {} as Record<K, number>;
  for (const key of keys) {
    const value = count((body as Record<string, unknown>)[key]);
    if (value === null) return null;
    out[key] = value;
  }
  return out;
}

/** The server's body is untrusted: an unknown mode or a non-numeric count reads as no usage. */
export function parseAiUsage(body: unknown): AssistantUsage | null {
  if (!body || typeof body !== "object") return null;
  const value = body as Record<string, unknown>;
  const used = count(value.credits_used);
  const limit = count(value.credits_limit);
  const mode = typeof value.mode === "string" && CREDIT_MODES.has(value.mode) ? value.mode : null;
  if (used === null || limit === null || !mode) return null;
  const usage: AssistantUsage = {
    mode: mode as CreditMode,
    credits_used: used,
    credits_limit: limit,
  };
  const resets =
    typeof value.resets_at === "string" && value.resets_at.length <= 64
      ? Date.parse(value.resets_at)
      : NaN;
  if (!Number.isNaN(resets)) usage.resetsAt = resets;
  const costs = counts(value.costs, ["chat", "incident"]);
  if (costs) usage.costs = costs;
  const byFeature = counts(value.used_by_feature, ["chat", "incident", "incident_reanalysis"]);
  if (byFeature) usage.used_by_feature = byFeature;
  if (value.requires_additional_credits === true) usage.requires_additional_credits = true;
  return usage;
}

// Server output is untrusted: unknown keys are dropped, sizes bounded, and a bad row skipped, never the page.
const MAX_CHATS_PER_PAGE = 200;
const MAX_TURNS = 2_000;
const MAX_FRAMES_PER_TURN = 5_000;
const MAX_APPROVALS = 500;
const CHAT_ACTIVITY_PAGE = 200;
const CHAT_ACTIVITY_PAGES = 5;

const chatSummarySchema = z.object({
  session_id: z.string().min(1).max(128),
  title: z
    .string()
    .catch("")
    .transform((title) => title.slice(0, 200)),
  created_at: z.number().catch(0),
  updated_at: z.number().catch(0),
  last_committed_seq: z.number().catch(0),
  forked_from_share: z.string().max(128).optional().catch(undefined),
  branched_from: z
    .object({
      session_id: z.string().min(1).max(128),
      turn_id: z.string().max(128),
      title: z
        .string()
        .catch("")
        .transform((title) => title.slice(0, 200)),
    })
    .nullable()
    .optional()
    .catch(null),
  active_turn: z.boolean().optional().catch(undefined),
  active_turn_id: z.string().max(128).optional().catch(undefined),
  pending_approval: z.boolean().optional().catch(undefined),
  pinned: z.boolean().optional().catch(undefined),
  agent_type: z.string().max(64).nullable().optional().catch(undefined),
  autoresolve_run_id: z.string().max(128).optional().catch(undefined),
  origin: z.string().max(32).optional().catch(undefined),
  last_turn_status: z.string().max(32).nullable().optional().catch(undefined),
  last_turn_ended_at: z.number().nullable().optional().catch(undefined),
  seen: z.boolean().optional().catch(undefined),
  active_turn_client_id: z.string().max(128).nullable().optional().catch(undefined),
});

const chatApprovalSchema = z.object({
  id: z.string().min(1).max(128),
  status: z.enum(["pending", "approved", "denied", "expired"]),
  expires_at: z.number().optional().catch(undefined),
  user_extends_left: z.number().optional().catch(undefined),
  card: z.record(z.string(), z.unknown()).nullable().optional().catch(undefined),
  resolved: z
    .object({
      at: z.number().optional().catch(undefined),
      withdrawn: z.boolean().optional().catch(undefined),
      expired: z.boolean().optional().catch(undefined),
      outcome: z.string().max(32).optional().catch(undefined),
      code: z.string().max(64).optional().catch(undefined),
      detail: z.string().max(2_000).optional().catch(undefined),
      scope: z.enum(["once", "chat", "always"]).optional().catch(undefined),
      items: z.array(z.unknown()).max(50).optional().catch(undefined),
    })
    .nullable()
    .optional()
    .catch(null),
});

const storedTurnSchema = z.object({
  user_message_id: z.string().max(128).optional().catch(undefined),
  turn_id: z.string().max(128).optional().catch(undefined),
  created: z.number().nullable().optional().catch(undefined),
  user: z
    .object({
      text: z.string().catch(""),
      images: z
        .array(z.object({ filename: z.string(), mime: z.string(), url: z.string() }))
        .max(16)
        .optional()
        .catch(undefined),
      window: z
        .object({
          from: z.number().finite(),
          to: z.number().finite(),
          relative: z.string().max(16).optional().catch(undefined),
        })
        .optional()
        .catch(undefined),
      entry_kind: z.string().max(32).optional().catch(undefined),
    })
    .nullable()
    .catch(null),
  frames: z.array(z.unknown()).max(MAX_FRAMES_PER_TURN).catch([]),
  error: z.string().nullable().optional().catch(undefined),
  status: z
    .enum(["running", "completed", "failed", "cancelled", "interrupted"])
    .optional()
    .catch(undefined),
  error_code: z.string().max(64).nullable().optional().catch(undefined),
  version_of: z.string().max(128).nullable().optional().catch(undefined),
  agent_type: z.string().max(64).nullable().optional().catch(undefined),
  handoff_from: z.string().max(64).nullable().optional().catch(undefined),
  feedback: z
    .object({
      rating: z.enum(["up", "down"]),
      comment: z.string().max(4000).nullable().optional().catch(undefined),
    })
    .optional()
    .catch(undefined),
});

/** One page of the list, keeping only rows that parse. */
export function parseChatsPage(data: unknown): ChatsPage {
  const body = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const rows = Array.isArray(body.chats) ? body.chats.slice(0, MAX_CHATS_PER_PAGE) : [];
  const chats = rows.flatMap((row) => {
    const parsed = chatSummarySchema.safeParse(row);
    return parsed.success ? [parsed.data as ChatSummaryWire] : [];
  });
  const next = typeof body.next_cursor === "string" ? body.next_cursor.slice(0, 512) : null;
  const retention = typeof body.retention_days === "number" ? body.retention_days : undefined;
  const total =
    typeof body.total === "number" && Number.isInteger(body.total) && body.total >= 0
      ? body.total
      : undefined;
  return {
    chats,
    next_cursor: next,
    ...(retention !== undefined && { retention_days: retention }),
    ...(total !== undefined && { total }),
  };
}

/** A chat read; turns beyond the bound are dropped and malformed ones skipped. */
export function parseChatDetail(data: unknown): ChatDetail {
  const summary = chatSummarySchema.parse(data);
  const body = data as Record<string, unknown>;
  const raw = Array.isArray(body.turns) ? body.turns.slice(-MAX_TURNS) : undefined;
  const turns = raw?.flatMap((turn) => {
    const parsed = storedTurnSchema.safeParse(turn);
    return parsed.success ? [parsed.data as StoredTurn] : [];
  });
  const approvals = Array.isArray(body.approvals)
    ? body.approvals.slice(0, MAX_APPROVALS).flatMap(chatApprovalOf)
    : undefined;
  const seed = seedOf(body.seed);
  return {
    ...(summary as ChatSummaryWire),
    ...(body.not_modified === true && { not_modified: true }),
    ...(typeof body.state_version === "string" && {
      state_version: body.state_version.slice(0, 128),
    }),
    ...(turns && { turns }),
    ...(typeof body.partial_from_seq === "number" && { partial_from_seq: body.partial_from_seq }),
    ...(typeof body.has_more === "boolean" && { has_more: body.has_more }),
    ...(approvals && { approvals }),
    ...(seed && { seed }),
  };
}

function seedOf(value: unknown): ChatDetail["seed"] | undefined {
  const body = value as
    { turns?: unknown; owner_name?: unknown; title?: unknown; as_of?: unknown } | null | undefined;
  if (!Array.isArray(body?.turns)) return undefined;
  return {
    turns: body.turns.slice(-MAX_TURNS).flatMap((turn) => {
      const parsed = storedTurnSchema.safeParse(turn);
      return parsed.success ? [parsed.data as StoredTurn] : [];
    }),
    ...(typeof body.owner_name === "string" && { owner_name: body.owner_name.slice(0, 256) }),
    ...(typeof body.title === "string" && body.title && { title: body.title.slice(0, 512) }),
    ...(typeof body.as_of === "number" && Number.isFinite(body.as_of) && { as_of: body.as_of }),
  };
}

// A ledger row of this chat with the fields a record reads; an undo's own row is never one.
function activityRowOf(row: unknown, sid: string): boolean {
  if (!row || typeof row !== "object") return false;
  const value = row as Record<string, unknown>;
  return (
    value.chat_id === sid &&
    !value.undo_of &&
    typeof value.id === "string" &&
    typeof value.at === "number" &&
    !!value.target &&
    typeof value.target === "object" &&
    !!value.result &&
    typeof value.result === "object" &&
    !!value.undo &&
    typeof value.undo === "object"
  );
}

function chatApprovalOf(value: unknown): ChatApproval[] {
  const parsed = chatApprovalSchema.safeParse(value);
  if (!parsed.success) return [];
  const { id, resolved, expires_at, user_extends_left, card } = parsed.data;
  const at = resolved?.at;
  const { outcome, code, detail, scope, items } = resolved ?? {};
  const decided = {
    ...(outcome && { outcome }),
    ...(code && { code }),
    ...(detail && { detail }),
    ...(scope && { scope }),
    ...(items?.length && { items }),
  };
  const status =
    parsed.data.status !== "denied"
      ? parsed.data.status
      : resolved?.withdrawn === true
        ? "withdrawn"
        : resolved?.expired === true
          ? "expired"
          : "denied";
  return [
    {
      id,
      status,
      ...(typeof at === "number" && at > 0 && { at }),
      ...(expires_at !== undefined && { expires_at }),
      ...(user_extends_left !== undefined && { user_extends_left }),
      ...(card?.type === "confirmation_required" && card.id === id && { card }),
      ...(Object.keys(decided).length && { resolved: decided }),
    },
  ];
}

// Orgs whose server answered `pinned=true` with an unpinned row, until when it is not asked again.
const pinnedIgnoredUntil = new Map<string, number>();

/** What this tab read of an org's chat lists; memory only, so every tab advances on its own reads. */
interface ListVersion {
  /** The newest list version this tab has read. */
  applied: number;
  /** A version a same-browser hint proves exists; reads ask for it until one returns it. */
  target: number;
  /** The next first page of the history list follows a `history_changed` hint. */
  historyHinted: boolean;
  /** Counts history hints, so a read clears only the hints that arrived before it started. */
  historyHints?: number;
  active?: { etag: string; validUntil: number; page: ChatsPage };
  /** `performance.now()` time the last active read can change by time alone. */
  activeValidUntil?: number;
}

const listVersions = new Map<string, ListVersion>();

function listVersion(org: string): ListVersion {
  let version = listVersions.get(org);
  if (!version) {
    version = { applied: 0, target: 0, historyHinted: false };
    listVersions.set(org, version);
  }
  return version;
}

// `W/"v<version>-o<clients>"` on the active list, `W/"v<version>"` on a hinted history read.
function etagVersion(etag: unknown): number | null {
  const match = typeof etag === "string" ? /^W\/"v(\d+)[-"]/.exec(etag) : null;
  return match ? Number(match[1]) : null;
}

function noteListRead(version: ListVersion, etag: unknown): void {
  const read = etagVersion(etag);
  if (read === null) return;
  version.applied = Math.max(version.applied, read);
  if (version.target <= version.applied) version.target = 0;
}

// Sent on every active read, so a lagging replica never shows this tab an older list than it saw.
function minVersion(version: ListVersion): Record<string, string> {
  const min = Math.max(version.applied, version.target);
  return min > 0 ? { min_v: String(min) } : {};
}

/** A same-browser hint proves a list change this tab has not read; `history` for `history_changed`. */
function noteListChange(org: string, history = false): void {
  const version = listVersion(org);
  version.target = Math.max(version.target, version.applied + 1);
  if (history) {
    version.historyHinted = true;
    version.historyHints = (version.historyHints ?? 0) + 1;
  }
}

/** A version the server announced: reads ask for it until one returns it; true while this tab is behind. */
function noteListTarget(org: string, target: number, history = false): boolean {
  const version = listVersion(org);
  if (history) {
    version.historyHinted = true;
    version.historyHints = (version.historyHints ?? 0) + 1;
  }
  if (target <= version.applied) return false;
  version.target = Math.max(version.target, target);
  return true;
}

function appliedListVersion(org: string): number {
  return listVersions.get(org)?.applied ?? 0;
}

/** Milliseconds until the last active read lapses by time alone; undefined when it never does. */
function activeListValidFor(org: string): number | undefined {
  const until = listVersions.get(org)?.activeValidUntil;
  return until === undefined ? undefined : Math.max(0, until - performance.now());
}

// Why this tab polls an org instead of following live sync; sent as `lr`, so the server counts it.
const liveFallbackReasons = new Map<string, string>();

function noteLiveFallback(org: string, reason: string | null): void {
  if (reason) liveFallbackReasons.set(org, reason);
  else liveFallbackReasons.delete(org);
}

// One read beside the first page in the common case; the page loads whatever this does.
async function listPinnedChats(
  org: string,
  floor: Record<string, string> = {},
): Promise<ChatSummaryWire[]> {
  if ((pinnedIgnoredUntil.get(org) ?? 0) > Date.now()) return [];
  const pinned: ChatSummaryWire[] = [];
  const visited = new Set<string>();
  let cursor: string | undefined;
  let reads = 0;
  try {
    do {
      if (cursor) visited.add(cursor);
      reads += 1;
      const res = await http().get<ChatsPage>(`/api/${enc(org)}/ai/chats`, {
        ...ASSISTANT_REQUEST,
        params: {
          limit: String(PINNED_CHATS_PAGE),
          pinned: "true",
          ...(cursor && { cursor }),
          ...(!cursor && floor),
        },
      });
      const page = parseChatsPage(res.data);
      pinned.push(...page.chats.filter((chat) => chat.pinned === true));
      if (page.chats.some((chat) => chat.pinned !== true)) {
        pinnedIgnoredUntil.set(org, Date.now() + PINNED_IGNORED_RETRY_MS);
        break;
      }
      // The server sets a cursor only when more rows exist; a row the schema dropped never ends the walk.
      cursor = page.next_cursor ?? undefined;
    } while (cursor && !visited.has(cursor) && reads < MAX_PINNED_PAGES);
  } catch {
    // The rows read before a failure are still pinned chats.
  }
  return pinned;
}

const assistant = {
  noteListChange,
  noteListTarget,
  appliedListVersion,
  activeListValidFor,
  noteLiveFallback,

  /** Whether this browser's session cookie is still signed in; a 401 never logs the page out. */
  sessionAlive: async (): Promise<boolean> => {
    const probe: AxiosRequestConfig = {
      ...ASSISTANT_REQUEST,
      params: { page_num: 1, page_size: 1 },
      timeout: PROBE_TIMEOUT_MS,
    };
    try {
      await http().get("/api/organizations", probe);
      return true;
    } catch {
      return false;
    }
  },

  /** `null` when the backend has no capabilities route (404); a license without the assistant reads as `not_entitled`. */
  capabilities: async (org: string): Promise<AssistantCapabilitiesResponse | null> => {
    try {
      const res = await http().get<AssistantCapabilitiesResponse>(
        `/api/${enc(org)}/ai/capabilities`,
        ASSISTANT_REQUEST,
      );
      return res.data;
    } catch (err) {
      if (statusOf(err) === 404) return null;
      if (licenseDeniedFeatures(err) !== null) return { ...CAPABILITIES_NOT_ENTITLED };
      throw err;
    }
  },

  /** `null` where `/ai/usage` is not served (404) or its body is not a usage. */
  usage: async (org: string): Promise<AssistantUsage | null> => {
    try {
      const res = await http().get<unknown>(`/api/${enc(org)}/ai/usage`, ASSISTANT_REQUEST);
      return parseAiUsage(res.data);
    } catch (err) {
      if (statusOf(err) === 404) return null;
      throw err;
    }
  },

  /** The access probe: OpenFGA maps every `POST /{org}/ai/*` to the chat permission, so only a 403 says no. */
  probeChatAccess: async (org: string): Promise<Tri> => {
    try {
      await http().post(
        `/api/${enc(org)}/ai/chats/${getUUIDv7()}/cancel`,
        {},
        {
          ...ASSISTANT_REQUEST,
          timeout: PROBE_TIMEOUT_MS,
        },
      );
      return "yes";
    } catch (err) {
      const status = statusOf(err);
      if (status === 403) return "no";
      // 401 and 503 (authorization service down) prove nothing about the role; no status means the network or timeout failed.
      return status === undefined || status === 401 || status === 503 ? "unknown" : "yes";
    }
  },

  testCapabilities: async (org: string): Promise<AssistantCapabilitiesTestResponse> => {
    const res = await http().post<AssistantCapabilitiesTestResponse>(
      `/api/${enc(org)}/ai/capabilities/test`,
      {},
      ASSISTANT_REQUEST,
    );
    return res.data;
  },

  /** Stop on the server; JSON, because a cross-site form post cannot send that content type (constraint 15). */
  cancelTurn: async (org: string, sid: string, turnId?: string | null): Promise<void> => {
    // The server refuses an empty `turn_id`; without one it cancels whatever turn the chat runs.
    await http().post(
      `/api/${enc(org)}/ai/chats/${enc(sid)}/cancel`,
      turnId ? { turn_id: turnId } : {},
      { ...KEEPALIVE_REQUEST, headers: { "x-o2-assistant-session-id": sid } },
    );
  },

  /** Posts a message into the turn running in `sid`; the agent reads it at its next step. */
  steerTurn: async (
    org: string,
    sid: string,
    turnId: string,
    text: string,
    steerId: string,
  ): Promise<{ steer_id: string; delivered_at: number }> => {
    const res = await http().post<{ steer_id: string; delivered_at: number }>(
      `/api/${enc(org)}/ai/chats/${enc(sid)}/steer`,
      { turn_id: turnId, text, steer_id: steerId },
      { ...ASSISTANT_REQUEST, headers: { "x-o2-assistant-session-id": sid } },
    );
    return res.data;
  },

  /** Posted on the originating session only; keepalive, so a decision made as the page goes still lands, and bounded, so a card never hangs on it. */
  confirm: async (
    org: string,
    sid: string,
    body: ConfirmBody,
    timeout: number = CONFIRM_TIMEOUT_MS,
  ): Promise<ConfirmResponse> => {
    const res = await http().post<ConfirmResponse>(
      `/api/${enc(org)}/ai/confirm/${enc(sid)}`,
      body,
      { ...KEEPALIVE_REQUEST, timeout },
    );
    return res.data ?? {};
  },

  /** The ledger rows one chat wrote since `fromMicros`, newest first; the ledger has no chat filter, so pages are read and filtered here. */
  chatActivity: async (
    org: string,
    sid: string,
    fromMicros: number,
  ): Promise<ChatActivityRow[]> => {
    const rows: ChatActivityRow[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < CHAT_ACTIVITY_PAGES; page += 1) {
      const res = await http().get<{ rows?: unknown; next_cursor?: unknown }>(
        `/api/${enc(org)}/ai/activity`,
        {
          ...ASSISTANT_REQUEST,
          params: {
            from: String(fromMicros),
            limit: String(CHAT_ACTIVITY_PAGE),
            ...(cursor && { cursor }),
          },
        },
      );
      const page = Array.isArray(res.data?.rows) ? res.data.rows : [];
      rows.push(...page.filter((row): row is ChatActivityRow => activityRowOf(row, sid)));
      cursor = typeof res.data?.next_cursor === "string" ? res.data.next_cursor : undefined;
      if (!cursor) break;
    }
    return rows;
  },

  /** Undoes one entry of the server's action ledger. */
  undo: async (org: string, ledgerId: string): Promise<UndoResponse> => {
    const res = await http().post<UndoResponse>(
      `/api/${enc(org)}/ai/activity/${enc(ledgerId)}/undo`,
      {},
      { ...ASSISTANT_REQUEST, timeout: UNDO_TIMEOUT_MS },
    );
    return res.data ?? {};
  },

  /** A thumbs vote on one answer; the session header routes it to the replica that owns the chat. */
  answerFeedback: async (
    org: string,
    body: AnswerFeedbackBody,
  ): Promise<AnswerFeedbackResponse> => {
    const res = await http().post<AnswerFeedbackResponse>(`/api/${enc(org)}/ai/feedback`, body, {
      ...ASSISTANT_REQUEST,
      headers: { "x-o2-assistant-session-id": body.session_id },
    });
    return res.data ?? {};
  },

  /** The first page also lists every pinned chat, so one older than the page stays in the Pinned group. */
  listChats: async (org: string, params: ListChatsParams = {}): Promise<ChatsPage> => {
    const query: Record<string, string> = { limit: String(params.limit ?? CHATS_PAGE) };
    if (params.cursor) query.cursor = params.cursor;
    if (params.q) query.q = params.q;
    const first = !params.cursor && !params.q;
    const version = listVersion(org);
    const hinted = first && version.historyHinted;
    const hints = version.historyHints;
    // Read after another tab's change, neither first-page read may come from a replica that lacks it.
    const floor = hinted ? minVersion(version) : {};
    Object.assign(query, floor);
    const [res, pinned] = await Promise.all([
      http().get<ChatsPage>(`/api/${enc(org)}/ai/chats`, { ...ASSISTANT_REQUEST, params: query }),
      first ? listPinnedChats(org, floor) : Promise.resolve([]),
    ]);
    if (hinted && version.historyHints === hints) version.historyHinted = false;
    noteListRead(version, res.headers?.etag);
    const page = parseChatsPage(res.data);
    const listed = new Set(page.chats.map((chat) => chat.session_id));
    const older = pinned.filter((chat) => !listed.has(chat.session_id));
    return older.length ? { ...page, chats: [...page.chats, ...older] } : page;
  },

  /** Running, waiting and recently finished chats, every page of them; a server without `state` answers its plain first page. */
  listActiveChats: async (org: string): Promise<ChatsPage> => {
    const version = listVersion(org);
    const chats: ChatSummaryWire[] = [];
    const visited = new Set<string>();
    let cursor: string | undefined;
    let first: unknown = null;
    let pageVersion: number | null | undefined;
    let validUntil = Infinity;
    const lr = liveFallbackReasons.get(org);
    do {
      if (cursor) visited.add(cursor);
      const asked = performance.now();
      const cached = !cursor && version.active;
      const conditional = cached && performance.now() < cached.validUntil ? cached : undefined;
      const res = await http().get<ChatsPage>(`/api/${enc(org)}/ai/chats`, {
        ...ASSISTANT_REQUEST,
        params: {
          limit: String(ACTIVE_CHATS_PAGE),
          state: "active",
          ...(cursor && { cursor }),
          ...minVersion(version),
          ...(lr && { lr }),
        },
        ...(conditional && {
          headers: { "If-None-Match": conditional.etag },
          validateStatus: (status: number) => (status >= 200 && status < 300) || status === 304,
        }),
      });
      noteListRead(version, res.headers?.etag);
      if (conditional && res.status === 304) return conditional.page;
      first ??= res.headers?.etag;
      // Every page must name one version, else the assembled list mixes two and is never cached.
      const read = etagVersion(res.headers?.etag);
      pageVersion = pageVersion === undefined || pageVersion === read ? read : null;
      const validForMs = (res.data as { valid_for_ms?: unknown } | undefined)?.valid_for_ms;
      validUntil = Math.min(
        validUntil,
        typeof validForMs === "number" && validForMs > 0 ? asked + validForMs : -Infinity,
      );
      const parsed = parseChatsPage(res.data);
      chats.push(...parsed.chats);
      // The server pages its recent rows before it filters them, so an empty page can still have a next one and a live chat may sit behind any number of them.
      cursor = parsed.next_cursor ?? undefined;
      if (!parsed.chats.every(inProgress)) break;
    } while (cursor && !visited.has(cursor));
    const page = { chats };
    version.activeValidUntil = Number.isFinite(validUntil) ? validUntil : undefined;
    version.active =
      typeof first === "string" && pageVersion != null && validUntil > performance.now()
        ? { etag: first, validUntil, page }
        : undefined;
    return page;
  },

  /** With `known`, an unchanged chat answers `not_modified` and a stale one only its newer turns. */
  getChat: async (
    org: string,
    sid: string,
    known?: { seq?: number; version?: string },
  ): Promise<ChatDetail> => {
    const query: Record<string, string> = {};
    if (typeof known?.seq === "number") query.known_seq = String(known.seq);
    if (typeof known?.seq === "number" && known.version) query.known_version = known.version;
    const res = await http().get<unknown>(`/api/${enc(org)}/ai/chats/${enc(sid)}`, {
      ...ASSISTANT_REQUEST,
      params: query,
    });
    return parseChatDetail(res.data);
  },

  renameChat: async (org: string, sid: string, title: string): Promise<void> => {
    await http().patch(`/api/${enc(org)}/ai/chats/${enc(sid)}`, { title }, ASSISTANT_REQUEST);
  },

  /** Only when the server advertises pins; today's server rejects a `PATCH` without `title`. */
  pinChat: async (org: string, sid: string, pinned: boolean): Promise<void> => {
    await http().patch(`/api/${enc(org)}/ai/chats/${enc(sid)}`, { pinned }, ASSISTANT_REQUEST);
  },

  /** Marks the newest ended turn seen for the caller on every device; a running turn is left unseen. */
  markChatSeen: async (org: string, sid: string): Promise<void> => {
    await http().patch(`/api/${enc(org)}/ai/chats/${enc(sid)}`, { seen: true }, ASSISTANT_REQUEST);
  },

  deleteChat: async (org: string, sid: string): Promise<void> => {
    await http().delete(`/api/${enc(org)}/ai/chats/${enc(sid)}`, ASSISTANT_REQUEST);
  },

  /** Also cancels every running turn of the caller (`DELETE /ai/chats`). */
  deleteAllChats: async (org: string): Promise<void> => {
    await http().delete(`/api/${enc(org)}/ai/chats`, ASSISTANT_REQUEST);
  },

  /** Idempotent on `client_id`, so a resumed import re-posts safely. */
  importBrowserChats: async (org: string, chats: ChatImportItem[]): Promise<ChatImportResult> => {
    const res = await http().post<ChatImportResult>(
      `/api/${enc(org)}/ai/chats/import`,
      { chats },
      ASSISTANT_REQUEST,
    );
    const list = (value: unknown) => (Array.isArray(value) ? value.slice(0, chats.length) : []);
    const str = (value: unknown) => typeof value === "string";
    return {
      imported: list(res.data?.imported).filter(
        (row): row is ChatImportResult["imported"][number] =>
          str(row?.client_id) && str(row?.session_id),
      ),
      skipped: list(res.data?.skipped).filter(str),
      failed: list(res.data?.failed).filter(
        (row): row is ChatImportResult["failed"][number] => str(row?.client_id) && str(row?.code),
      ),
    };
  },
};

export default assistant;
