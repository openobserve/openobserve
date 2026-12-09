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

import { computed, watch, type ComputedRef } from "vue";
import type { Router } from "vue-router";

import type { ConfirmResponse } from "@/services/assistant";
import { trackAssistant, type AiEventProps, type ApprovalOp } from "@/services/assistantAnalytics";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import type { Explorer } from "@/utils/assistant/explorerRoutes";

import {
  approvalAnnotationKey,
  approvalCardOf,
  approvalResultOf,
  approvalTargetKey,
  type ApprovalDetail,
} from "./actions/appliers/approval";
import type { ActionResult, AssistantAction } from "./actions/types";
import { approvalName, approvalToolEntity, approvalVerb } from "./approvalAnatomy";
import type { ApprovalResume } from "./approvalResume";
import type {
  ActionLedgerEntry,
  ApprovalDecision,
  ApprovalOutcome,
  ApprovalResult,
  ApprovalsService,
  AssistantHint,
  AssistantSession,
  AssistantState,
  BlockAnnotation,
  ComposerSnapshot,
  HintChannel,
  PendingApproval,
  Sid,
  TurnEngine,
  TurnInput,
} from "./assistantStore.types";
import type { ConfirmationRequiredFrame, ConfirmationResolvedFrame } from "./frames";
import type { CardHold, CardRef } from "./historyRecords";
import type { RouteTarget } from "./actions/types";
import { buildNavigationRoute } from "./navigationRoutes";
import { approvalOf, expiryMsOf, type ApprovalBlockData } from "./reducer";
import { runtimeHandle } from "./runtimeHandle";
import { isRunning, isTerminal } from "./turnStates";

/** o2-ai auto-denies an opencode permission or a CLI confirmation at 30 s; the card says so 5 s early. */
export const PERMISSION_TTL_MS = 25_000;

/** A delete batch has no server TTL, so this tab gives it ten minutes and then declines it. */
export const DELETE_TTL_MS = 10 * 60_000;

/** A server expiry further out than this is clamped: a timer past 2^31 ms would fire at once. */
export const MAX_CARD_MS = 24 * 60 * 60_000;

/** An approve with an unknown outcome re-reads the open lists once, this long after it gave up waiting. */
export const UNCONFIRMED_REREAD_MS = 30_000;

/** When a card another `/confirm` is deciding is re-read; the server holds that decision up to 120 s. */
export const DECIDING_REREAD_MS = [2_000, 5_000, 15_000, 40_000, 70_000] as const;

/** A resume refused as `turn_busy` goes once more when the running turn ends, or after this if no turn shows here. */
export const RESUME_RETRY_MS = 15_000;

// Only an approved MCP write gets a follow-up turn from o2-ai.
const RESUMABLE: ReadonlySet<ApprovalBlockData["kind"]> = new Set(["create", "update", "delete"]);

/** A keydown this recent made the decision a keyboard one (`ai_approval_decided.input`). */
const KEYBOARD_INPUT_MS = 1_000;

// The narrowed follow-up names what is kept; model-supplied names are capped like every other list.
const MAX_FOLLOW_UP_NAMES = 20;

const MAX_FOLLOW_UP_NAME_CHARS = 100;

// Objects whose change can send a notification before an Undo lands.
const NOTIFYING: ReadonlySet<string> = new Set(["alert", "destination", "report"]);

// Entity nouns with their own plural key; anything else is "object".
const ENTITY_KEYS: ReadonlySet<string> = new Set([
  "alert",
  "dashboard",
  "destination",
  "template",
  "pipeline",
  "function",
  "stream",
  "user",
  "setting",
  "report",
  "folder",
  "panel",
]);

const MAX_HEADING_NAMES = 2;

// A write tool names its resource after the verb: UpdateDashboard, o2_create_alert, AddDashboardPanel.
const WRITE_TOOL = /(?:create|update|delete|add|edit|set|patch|put|save|remove)([a-z]+)$/;

// The server keeps queued writes side by side; a newer permission or question replaces the older one there.
const QUEUED_WRITE_KINDS: ReadonlySet<string> = new Set(["create", "update", "delete"]);

// Ids the routes of `buildNavigationRoute` read, per target type.
const ROUTE_ID_KEY: Record<string, string> = {
  alert: "alert_id",
  dashboard: "dashboard_id",
  incident: "id",
};

interface ApprovalTargetRef {
  type: string;
  id?: string;
  name?: string;
  folder?: string;
  tab?: string;
  streamType?: Explorer;
}

/** What the approvals runtime reads and calls; `runtime.ts` provides it, specs pass fakes. */
export interface ApprovalsDeps {
  state(): AssistantState;
  annotate(sid: Sid, blockId: string, patch: BlockAnnotation): void;
  /** Sends a prompt that is not the composer's (Reply, Ask again, a narrowed batch). */
  resend(
    sid: Sid,
    snapshot: ComposerSnapshot,
    input: TurnInput,
    opts: { replyToApproval: string },
  ): Promise<unknown>;
  engine(): Pick<TurnEngine, "approvalDecided" | "approvalExtended" | "approvalSending">;
  /** The registry's approvals-only dispatch: the one path that posts a decision or an undo. */
  dispatch(sid: Sid, action: AssistantAction): Promise<ActionResult>;
  /** The server's `extend`, outside the decision path: it decides nothing. */
  extend(org: string, sid: Sid, id: string, by: ExtendBudget): Promise<ConfirmResponse>;
  extendable(): boolean;
  /** The server's view of a card, read fresh; absent or `null` where it keeps no record. */
  readCard?(
    org: string,
    sid: Sid,
    turnId: string,
    card: CardRef,
    kind: ApprovalBlockData["kind"],
    hold?: CardHold,
  ): Promise<ServerCard | null>;
  /** An approve or an undo changed objects of these types, so their open lists refresh. */
  changed?(types: string[]): void;
  hints: Pick<HintChannel, "on"> & { postFor?(userOrgKey: string, hint: AssistantHint): void };
  now(): number;
  lastKeydownAt(): number;
  t: TranslateFn;
}

/** Which of a card's two extension budgets a request spends (PO A11, B71). */
export type ExtendBudget = "user" | "background";

/** What an out-of-view extend came to; `spent` stops further ones, `failed` may be tried again. */
export type BackgroundExtend = "extended" | "spent" | "expired" | "failed";

/** A card as the chat's record has it: how it ended, else its current expiry and user budget. */
export interface ServerCard extends Pick<ConfirmResponse, "expires_at" | "user_extends_left"> {
  ending: ApprovalOutcome["state"] | "unknown" | null;
  resolution?: ConfirmationResolvedFrame;
}

/** `ApprovalsService` plus the record's own actions (Send again, Ask again, More time, Undo). */
export interface ApprovalsRuntime extends ApprovalsService {
  /** Holds again a card a reload lost, until its own `expiresAt`; false when it has none left. */
  restore(sid: Sid, card: ApprovalBlockData): boolean;
  /** Lets a restored card go with the record of how the server ended it, without a POST; `unknown` keeps no outcome. */
  release(sid: Sid, approvalId: string, state: ApprovalOutcome["state"] | "unknown"): void;
  extend(sid: Sid): Promise<boolean>;
  /** The out-of-view extend, spending only the background budget. */
  extendInBackground(sid: Sid, approvalId: string): Promise<BackgroundExtend>;
  /** Re-reads the chat and adopts the server's expiry, or lets a card it ended go. */
  reconcile(sid: Sid): Promise<void>;
  sendAgain(sid: Sid, approvalId: string): Promise<void>;
  askAgain(sid: Sid, approvalId: string): Promise<void>;
  undo(sid: Sid, ledgerId: string): Promise<ActionResult>;
  dispose(): void;
}

// The one undelivered decision of a session that Send again may repeat, while its card is still the turn's.
interface Retry {
  id: string;
  turnId: string | null;
  decision: ApprovalDecision;
  override?: ApprovalOutcome["state"];
  /** The card's expiry when it was first sent, so a resend that fails again re-arms it. */
  until?: number;
}

// The turn already stopped when a decision was sent, so only a later Stop drops its resume.
type StopMark = { turnId: string | null } | null;

/** The pending card of one session and its decision, for the container that shows it. */
export function useAssistantApprovals(sid: Sid): {
  pending: ComputedRef<PendingApproval | null>;
  decide(d: ApprovalDecision, approvalId?: string): Promise<ApprovalResult>;
} {
  const handle = runtimeHandle();
  return {
    pending: computed(() => handle.value?.store.state.sessions[sid]?.pendingApproval ?? null),
    decide: (d, approvalId) =>
      handle.value
        ? handle.value.store.decideApproval(sid, d, approvalId)
        : Promise.resolve(emptyResult("failed", "", Date.now())),
  };
}

/** True while the composer writes the reply or the typed answer to this card. */
export function isReplyingTo(sid: Sid | undefined, approvalId: string): boolean {
  const composer = sid ? runtimeHandle().value?.store.state.sessions[sid]?.composer : null;
  return composer?.mode === "reply" && composer.replyApprovalId === approvalId;
}

/** The built runtime's approvals, for the cards and records that act on it; `null` before it exists. */
export function assistantApprovals(): ApprovalsRuntime | null {
  return runtimeHandle().value?.approvals ?? null;
}

/** The approvals runtime: the pending card per session, its expiry, every decision and its record. */
export function createApprovalsRuntime(deps: ApprovalsDeps): ApprovalsRuntime {
  // Two sessions can hold cards with the same id, so everything per card is keyed by both.
  const keyOf = (sid: Sid, id: string) => `${sid}\u0001${id}`;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const inFlight = new Map<string, Promise<ApprovalResult>>();
  const shownAt = new Map<string, number>();
  const retries = new Map<Sid, Retry>();
  const sessionOf = (sid: Sid) => deps.state().sessions[sid] as AssistantSession | undefined;
  const followUps = createFollowUps(deps, sessionOf);

  const clearTimer = (sid: Sid, id: string) => {
    const timer = timers.get(keyOf(sid, id));
    if (timer) clearTimeout(timer);
    timers.delete(keyOf(sid, id));
  };

  const armTimer = (sid: Sid, id: string, expiresAt: number) => {
    clearTimer(sid, id);
    const delay = Math.min(Math.max(0, expiresAt - deps.now()), MAX_CARD_MS);
    timers.set(
      keyOf(sid, id),
      setTimeout(() => expire(sid, id), delay),
    );
  };

  // A card this tab can no longer answer leaves its record without a POST: the server already let it go.
  const drop = (session: AssistantSession, state: ApprovalOutcome["state"] | "unknown") => {
    const pending = session.pendingApproval;
    if (!pending) return;
    clearTimer(session.sid, pending.id);
    shownAt.delete(keyOf(session.sid, pending.id));
    session.pendingApproval = null;
    if (state === "unknown") return;
    deps.annotate(session.sid, approvalAnnotationKey(pending.id), {
      approvalOutcome: { state, at: deps.now() },
    });
  };

  const dropQueued = (session: AssistantSession, state: ApprovalOutcome["state"] | "unknown") => {
    const queue = session.queuedApprovals ?? [];
    if (!queue.length) return;
    session.queuedApprovals = [];
    if (state === "unknown") return;
    for (const card of queue)
      deps.annotate(session.sid, approvalAnnotationKey(card.id), {
        approvalOutcome: { state, at: deps.now() },
      });
  };

  // The next write waits until the server has the answer to the one before, so cards are decided in the order asked.
  const promote = (session: AssistantSession) => {
    if (session.pendingApproval) return;
    const queue = [...(session.queuedApprovals ?? [])];
    let next = queue.shift();
    while (next && next.expiresAt !== undefined && next.expiresAt <= deps.now()) {
      deps.annotate(session.sid, approvalAnnotationKey(next.id), {
        approvalOutcome: { state: "expired", at: deps.now() },
      });
      next = queue.shift();
    }
    session.queuedApprovals = queue;
    if (!next) return;
    session.pendingApproval = next;
    shownAt.set(keyOf(session.sid, next.id), deps.now());
    if (next.expiresAt !== undefined) armTimer(session.sid, next.id, next.expiresAt);
  };

  const run = (
    sid: Sid,
    id: string,
    decision: ApprovalDecision,
    override?: ApprovalOutcome["state"],
    retryUntil?: number,
  ): Promise<ApprovalResult> => {
    const key = keyOf(sid, id);
    const running = inFlight.get(key);
    if (running) return running;
    const card = approvalCardOf(sessionOf(sid), id);
    if (!card) return Promise.resolve(emptyResult("failed", "", deps.now()));
    // A server that sent an untyped card takes no subset: the batch is declined and the kept items are asked for again.
    const narrowed =
      decision.approved &&
      !!decision.items &&
      !card.typed &&
      decision.items.length < card.targets.length;
    const wire: ApprovalDecision = narrowed ? { approved: false, reason: "edited" } : decision;
    const state = narrowed ? "narrowed" : override;
    const pending = sessionOf(sid)?.pendingApproval;
    const until = pending?.id === id ? pending.expiresAt : retryUntil;
    retries.delete(sid);
    deps.engine().approvalSending?.(sid);
    const mark = stopMarkOf(sessionOf(sid));
    let resume: ApprovalResume | undefined;
    const promise = deps
      .dispatch(sid, { kind: "approval", decision: wire, approvalId: id })
      .then((result) => {
        resume = (result.detail as Partial<ApprovalDetail> | undefined)?.resume;
        return settle(sid, id, { wire, asked: decision, state, until }, result, card);
      })
      .then((result) => {
        if (result.status !== "failed") followUps.send(sid, id, decision, card, narrowed);
        // A failed write resumes too, so the agent can say what happened.
        if (resume) followUps.resume(sid, id, resume, mark);
        return result;
      })
      .finally(() => inFlight.delete(key));
    inFlight.set(key, promise);
    return promise;
  };

  const settle = (
    sid: Sid,
    id: string,
    sent: {
      wire: ApprovalDecision;
      asked: ApprovalDecision;
      state?: ApprovalOutcome["state"];
      until?: number;
    },
    result: ActionResult,
    card: ApprovalBlockData,
  ): ApprovalResult => {
    const session = sessionOf(sid);
    const key = keyOf(sid, id);
    const turnId =
      session?.pendingApproval?.id === id
        ? session.pendingApproval.turnId
        : (session?.turnMeta.turnId ?? "");
    // A decision the registry refused never left this tab, so the card stays to be answered.
    if (!result.ok && (result.reason === "other_org" || result.reason === "gated")) {
      deps.engine().approvalExtended?.(sid);
      return emptyResult("failed", "", deps.now());
    }
    trackDecision(sid, sent.asked, deps, shownAt.get(key));
    shownAt.delete(key);
    clearTimer(sid, id);
    if (session?.pendingApproval?.id === id) session.pendingApproval = null;
    // A Full page tab may show this same card; it lets it go instead of answering it twice.
    if (result.ok && session)
      deps.hints.postFor?.(session.userOrgKey, {
        v: 1,
        type: "approval_resolved",
        sid,
        callId: id,
        approved: sent.wire.approved,
        ...hintOutcomeOf(result.detail as ApprovalDetail | undefined, card),
        at: deps.now(),
      });
    // A card that outlived its turn settles the chat here, so a summary read before this answer reads as stale.
    if (result.ok && session && (session.turn.state === "idle" || isTerminal(session.turn)))
      session.turnMeta.endedAt = deps.now();
    const detail = result.ok ? (result.detail as ApprovalDetail | undefined) : undefined;
    const alreadySettled = (result.detail as Partial<ApprovalDetail> | undefined)?.alreadySettled;
    const outcome = approvalOutcomeOf(session, id).outcome;
    // Stop is followed by the cancel, which declines on the server whatever this POST answered.
    if (sent.state && outcome && (result.ok || sent.state === "stopped"))
      deps.annotate(sid, approvalAnnotationKey(id), {
        approvalOutcome: { ...outcome, state: sent.state },
      });
    else if (outcome?.state === "delivery_failed" && session)
      retries.set(sid, {
        id,
        turnId: session.turnMeta.turnId,
        decision: sent.wire,
        ...(sent.state && { override: sent.state }),
        ...(sent.until !== undefined && { until: sent.until }),
      });
    if (outcome?.state === "deciding")
      rereadDeciding(sid, id, turnId, card.kind, 0, !alreadySettled);
    // A decision that was sent but not confirmed may have run, so the turn stops waiting on the card; one that never landed keeps the card's expiry.
    const unknown = outcome?.state === "unconfirmed" || outcome?.state === "deciding";
    if (result.ok || unknown) deps.engine().approvalDecided?.(sid);
    else deps.engine().approvalExtended?.(sid, sent.until);
    // An undelivered decision keeps its Send again, which needs no other card shown.
    if (session && (result.ok || unknown)) promote(session);
    if (sent.wire.approved) {
      trackResult(sid, id, detail, session);
      if (result.ok) deps.changed?.(changedTypes(card, detail));
      // An approve that may still be running on the server gets one later re-read of the lists, never a loop.
      else if (unknown) rereadLater(key, changedTypes(card, detail));
    }
    return detail?.result ?? emptyResult(result.ok ? "done" : "failed", "", deps.now());
  };

  // The other decision's own answer ends the card, so the record follows the chat until the server says how.
  const rereadDeciding = (
    sid: Sid,
    id: string,
    turnId: string,
    kind: ApprovalBlockData["kind"],
    attempt: number,
    mayRecoverResume: boolean,
  ) => {
    const delay = DECIDING_REREAD_MS[attempt];
    const session = sessionOf(sid);
    if (delay === undefined || !session || !deps.readCard) return;
    const key = `${keyOf(sid, id)}\u0002deciding`;
    const org = session.org;
    const timer = setTimeout(async () => {
      timers.delete(key);
      const card = await deps.readCard?.(org, sid, turnId, id, kind).catch(() => null);
      const outcome = approvalOutcomeOf(sessionOf(sid), id).outcome;
      if (outcome?.state !== "deciding") return;
      const ending = card?.ending;
      if (!ending || ending === "unknown")
        return rereadDeciding(sid, id, turnId, kind, attempt + 1, mayRecoverResume);
      if (
        mayRecoverResume &&
        ending === "approved_elsewhere" &&
        outcome.decision?.approved &&
        RESUMABLE.has(kind)
      )
        await recoverResume(sid, id, outcome.decision);
      if (approvalOutcomeOf(sessionOf(sid), id).outcome?.state !== "deciding") return;
      deps.annotate(sid, approvalAnnotationKey(id), {
        approvalOutcome: { state: ending, at: deps.now() },
      });
      if (card?.resolution) resolveElsewhere(sid, card.resolution);
    }, delay);
    timers.set(key, timer);
  };

  // This tab's approve may be the one that ran, so the server is asked once for its unspent resume.
  const recoverResume = async (sid: Sid, id: string, decision: ApprovalDecision) => {
    if (followUps.resuming(id)) return;
    const action = { kind: "approval", decision, approvalId: id, recover: true } as const;
    const mark = stopMarkOf(sessionOf(sid));
    const result = await deps.dispatch(sid, action).catch(() => null);
    const resume = (result?.detail as Partial<ApprovalDetail> | undefined)?.resume;
    if (resume) followUps.resume(sid, id, resume, mark);
  };

  const rereadLater = (key: string, types: string[]) => {
    const timer = setTimeout(() => {
      timers.delete(`${key}\u0002reread`);
      deps.changed?.(types);
    }, UNCONFIRMED_REREAD_MS);
    timers.set(`${key}\u0002reread`, timer);
  };

  const expire = (sid: Sid, id: string) => {
    timers.delete(keyOf(sid, id));
    const pending = sessionOf(sid)?.pendingApproval;
    if (pending?.id !== id) return;
    trackAssistant(
      "ai_approval_expired",
      { op: opOf(pending.kind), resource_kind: approvalEntity(pending) },
      { sid, turnId: pending.turnId || "unknown" },
    );
    void run(sid, id, { approved: false, reason: "expired" });
  };

  // The server's expiry and extension count win; a card that changed meanwhile is never touched.
  const adopt = (sid: Sid, id: string, response: ConfirmResponse): boolean => {
    const until = expiryMsOf(response.expires_at);
    const current = sessionOf(sid)?.pendingApproval;
    if (until === null || current?.id !== id) return false;
    current.expiresAt = Math.min(until, deps.now() + MAX_CARD_MS);
    if (typeof response.user_extends_left === "number")
      current.userExtendsLeft = response.user_extends_left;
    armTimer(sid, id, current.expiresAt);
    deps.engine().approvalExtended?.(sid);
    return true;
  };

  const resolveElsewhere = (sid: Sid, frame: ConfirmationResolvedFrame, fromHint = false) => {
    const session = sessionOf(sid);
    if (!session || inFlight.has(keyOf(sid, frame.id))) return false;
    const pending = session.pendingApproval?.id === frame.id;
    const queued = session.queuedApprovals?.some((card) => card.id === frame.id);
    const previous = approvalOutcomeOf(session, frame.id);
    const card = approvalCardOf(session, frame.id);
    const at = typeof frame.at === "number" ? frame.at : deps.now();
    const by = typeof frame.by === "string" ? frame.by.slice(0, 200) : undefined;
    const result =
      frame.approved && card && frame.items?.length && frame.outcome
        ? approvalResultOf(card, { items: frame.items }, by ?? "", at)
        : null;
    const ended = frame.approved
      ? result?.status === "done" && frame.outcome === "approved"
        ? "done"
        : endedElsewhere(frame.outcome)
      : frame.expired
        ? "expired"
        : frame.withdrawn
          ? "withdrawn"
          : null;
    const enrich =
      !fromHint &&
      !!ended &&
      previous.outcome &&
      !previous.outcome.decision &&
      remoteApprovalState(previous.outcome.state) &&
      (!!result ||
        previous.outcome.state !== ended ||
        !previous.result ||
        !!frame.code ||
        !!frame.detail);
    if (!pending && !queued && !enrich) return false;
    if (queued)
      session.queuedApprovals = session.queuedApprovals?.filter((card) => card.id !== frame.id);
    else if (pending) {
      clearTimer(sid, frame.id);
      session.pendingApproval = null;
    }
    deps.annotate(sid, approvalAnnotationKey(frame.id), {
      approvalOutcome: {
        state: ended ?? (frame.approved ? "approved_elsewhere" : "declined_elsewhere"),
        at,
        ...(by !== undefined && { by }),
        ...(ended === "skipped" &&
          (frame.code === "changed_since" || frame.code === "recheck_failed") && {
            skipCode: frame.code,
          }),
        ...(ended && typeof frame.detail === "string" && { reason: frame.detail.slice(0, 200) }),
      },
      ...(frame.approved && ended && result
        ? { approvalResult: result }
        : ended !== previous.outcome?.state && previous.result
          ? { approvalResult: undefined }
          : {}),
    });
    if (pending) {
      deps.engine().approvalDecided?.(sid);
      promote(session);
    }
    return true;
  };

  const offs: (() => void)[] = [
    // The server's TTL decides what a signed-out tab left pending; nothing is approved or posted on the way out.
    deps.hints.on("signed_out", () => {
      for (const session of Object.values(deps.state().sessions)) {
        session.queuedApprovals = [];
        if (!session.pendingApproval) continue;
        clearTimer(session.sid, session.pendingApproval.id);
        session.pendingApproval = null;
      }
      retries.clear();
    }),
    // The other tab's answer reached the server; this copy of the card is now its record.
    deps.hints.on("approval_resolved", (hint) => {
      if (!hint.callId) return;
      const session = sessionOf(hint.sid);
      const card = approvalCardOf(session, hint.callId);
      const items = card && hint.items ? hintRows(card, hint.items) : undefined;
      const handled = resolveElsewhere(
        hint.sid,
        {
          type: "confirmation_resolved",
          id: hint.callId,
          approved: hint.approved,
          outcome: hint.outcome,
          detail: hint.detail,
          items,
          at: hint.at,
        },
        true,
      );
      if (
        handled &&
        session &&
        card &&
        hint.approved &&
        hint.outcome &&
        deps.readCard &&
        (!items || hint.outcome !== "approved" || card.kind === "create")
      ) {
        void deps
          .readCard(
            session.org,
            hint.sid,
            card.turnId ?? session.turnMeta.turnId ?? "",
            cardRefOf(card),
            card.kind,
          )
          .then((stored) => {
            if (stored?.resolution) resolveElsewhere(hint.sid, stored.resolution);
          })
          .catch(() => undefined);
      }
    }),
  ];

  // Started with the first card: the store does not exist yet when the runtime is built.
  let turnsWatched = false;

  const endTurnCards = (session: AssistantSession, state: ApprovalOutcome["state"] | "unknown") => {
    drop(session, state);
    dropQueued(session, state);
  };

  const hold = (session: AssistantSession, block: ApprovalBlockData, expiresAt: number) => {
    if (!turnsWatched)
      offs.push(watchEndedTurns(deps, (key) => inFlight.has(key), keyOf, endTurnCards));
    turnsWatched = true;
    const card = pendingOf(block, session.sid, session.turnMeta.turnId ?? "", expiresAt);
    const current = session.pendingApproval;
    if (current && QUEUED_WRITE_KINDS.has(current.kind) && QUEUED_WRITE_KINDS.has(block.kind)) {
      const queue = session.queuedApprovals ?? [];
      if (!queue.some((queued) => queued.id === block.id))
        session.queuedApprovals = [...queue, card];
      return;
    }
    // The server let the older permission or question go when it raised this one.
    if (current) drop(session, "withdrawn");
    retries.delete(session.sid);
    session.pendingApproval = card;
    shownAt.set(keyOf(session.sid, block.id), deps.now());
    armTimer(session.sid, block.id, expiresAt);
  };

  // A withdrawal answers every card waiting now, each by its id; one the next turn raises meanwhile is not its own.
  const declineAll = (
    sid: Sid,
    decision: ApprovalDecision,
    override?: ApprovalOutcome["state"],
  ): { first: Promise<ApprovalResult>; all: Promise<void> } => {
    const session = sessionOf(sid);
    const head = session?.pendingApproval;
    if (!session || !head) {
      const none = Promise.resolve(emptyResult("failed", "", deps.now()));
      return { first: none, all: none.then(() => undefined) };
    }
    const rest = new Set((session.queuedApprovals ?? []).map((card) => card.id));
    const first = run(sid, head.id, decision, override);
    const all = first.then(async () => {
      for (
        let next = sessionOf(sid)?.pendingApproval;
        next && rest.delete(next.id);
        next = sessionOf(sid)?.pendingApproval
      )
        await run(sid, next.id, decision, override);
    });
    return { first, all };
  };

  const runtime: ApprovalsRuntime = {
    onConfirmationRequired(sid: Sid, frame: ConfirmationRequiredFrame) {
      const session = sessionOf(sid);
      const block = approvalOf(frame);
      if (!session || !block.id || session.pendingApproval?.id === block.id) return true;
      // A resume replays the turn from its start, so a card answered here comes again.
      const decided = approvalOutcomeOf(session, block.id).outcome;
      if (inFlight.has(keyOf(sid, block.id))) return true;
      if (decided && decided.state !== "delivery_failed") return false;
      const now = deps.now();
      const ttl =
        block.tool === "o2_delete" || block.kind === "delete" || block.destructive
          ? DELETE_TTL_MS
          : PERMISSION_TTL_MS;
      hold(session, block, Math.min(block.expiresAt ?? now + ttl, now + MAX_CARD_MS));
      trackShown(block, sid, session.turnMeta.turnId);
      return true;
    },
    restore(sid, card) {
      const session = sessionOf(sid);
      const now = deps.now();
      // Only the server's own expiry is trusted after a reload; a card without one, or past it, is not answerable.
      if (!session || !card.id || typeof card.expiresAt !== "number" || card.expiresAt <= now)
        return false;
      if (session.pendingApproval?.id === card.id) return true;
      hold(session, card, Math.min(card.expiresAt, now + MAX_CARD_MS));
      return true;
    },
    release(sid, approvalId, state) {
      const session = sessionOf(sid);
      if (!session || session.pendingApproval?.id !== approvalId) return;
      if (inFlight.has(keyOf(sid, approvalId))) return;
      drop(session, state);
      promote(session);
    },
    decide(sid, decision, approvalId) {
      const pending = sessionOf(sid)?.pendingApproval;
      // A click answers the card it was made on, and an approve always names it; a card that changed since is never decided for it.
      const named = approvalId === undefined ? !decision.approved : pending?.id === approvalId;
      if (!pending || !named) return Promise.resolve(emptyResult("failed", "", deps.now()));
      if (approvalId === undefined && !decision.approved && decision.reason === "withdrawn")
        return declineAll(sid, decision).first;
      // The composer's reply mode is how a question takes the user's own words.
      const typedAnswer =
        pending.kind === "question" && !decision.approved && decision.reason === "reply";
      return run(
        sid,
        pending.id,
        typedAnswer
          ? {
              approved: false,
              reason: "answer",
              answer: decision.reply,
              answerLabel: decision.reply,
            }
          : decision,
      );
    },
    async withdraw(sid, reason) {
      // Stop declines as a plain deny; its record says the answer was stopped.
      const decision: ApprovalDecision =
        reason === "stopped" ? { approved: false, reason: "deny" } : { approved: false, reason };
      await declineAll(sid, decision, reason === "stopped" ? "stopped" : undefined).all;
    },
    onResolved: resolveElsewhere,
    async extend(sid) {
      const session = sessionOf(sid);
      const pending = session?.pendingApproval;
      if (!session || !pending || !deps.extendable()) return false;
      try {
        const response = await deps.extend(session.org, pending.sessionId, pending.id, "user");
        return adopt(sid, pending.id, response);
      } catch (err) {
        const current = sessionOf(sid)?.pendingApproval;
        if (extendRefusal(err) === "spent" && current?.id === pending.id)
          current.userExtendsLeft = 0;
        return false;
      }
    },
    async extendInBackground(sid, approvalId) {
      const session = sessionOf(sid);
      const pending = session?.pendingApproval;
      if (!session || pending?.id !== approvalId) return "failed";
      try {
        const response = await deps.extend(session.org, sid, approvalId, "background");
        return adopt(sid, approvalId, response) ? "extended" : "failed";
      } catch (err) {
        const refusal = extendRefusal(err);
        if (refusal === "expired") expire(sid, approvalId);
        return refusal;
      }
    },
    async reconcile(sid) {
      const session = sessionOf(sid);
      const pending = session?.pendingApproval;
      if (!session || !pending || !deps.readCard) return;
      if (inFlight.has(keyOf(sid, pending.id))) return;
      const card = await deps
        .readCard(session.org, sid, pending.turnId, cardRefOf(pending), pending.kind, {
          expiresAt: pending.expiresAt,
          arrivedAt: shownAt.get(keyOf(sid, pending.id)) ?? 0,
        })
        .catch(() => null);
      if (!card || sessionOf(sid)?.pendingApproval?.id !== pending.id) return;
      if (!card.ending) return void adopt(sid, pending.id, card);
      if (card.resolution && resolveElsewhere(sid, card.resolution)) return;
      runtime.release(sid, pending.id, card.ending);
      deps.engine().approvalDecided?.(sid);
    },
    async sendAgain(sid, approvalId) {
      const entry = retries.get(sid);
      const session = sessionOf(sid);
      // Only the card that is still the turn's own goes again; anything else would answer whatever is pending now.
      if (!entry || !session || entry.id !== approvalId || session.pendingApproval) return;
      if (entry.turnId !== session.turnMeta.turnId) return;
      await run(sid, approvalId, entry.decision, entry.override, entry.until);
    },
    async askAgain(sid, approvalId) {
      const card = approvalCardOf(sessionOf(sid), approvalId);
      if (!card) return;
      const heading = approvalHeading(deps.t, card, card.total ?? card.targets.length);
      await deps.resend(
        sid,
        snapshotOf(deps.t("assistant.approval.askAgainPrompt", { heading })),
        "retry",
        { replyToApproval: approvalId },
      );
    },
    async undo(sid, ledgerId) {
      const entry = sessionOf(sid)?.ledger.find((candidate) => candidate.id === ledgerId);
      const result = await deps.dispatch(sid, { kind: "undo", ledgerId });
      if (result.ok && entry) deps.changed?.([entry.resource.type]);
      return result;
    },
    dispose() {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      followUps.dispose();
      offs.forEach((off) => off());
    },
  };
  return runtime;
}

/** A card's time left as `m:ss`. */
export function approvalClock(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** A card's time left in words, for what is spoken: "45 seconds", "4 minutes". */
export function approvalDuration(ms: number, t: TranslateFn): I18nText {
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 120) return t("assistant.approval.seconds", { count: seconds }, seconds);
  const minutes = Math.round(seconds / 60);
  return t("assistant.approval.minutes", { count: minutes }, minutes);
}

/** The plural entity noun key of a card's targets; mixed or unknown types read "object". */
export function approvalEntity(card: Pick<ApprovalBlockData, "targets">): string {
  // A redacted record keeps no targets.
  const types = new Set((card.targets ?? []).map((target) => target.type));
  return types.size === 1 ? entityKeyOf([...types][0]) : "object";
}

/** The entity noun key of one resource type; a type without its own noun reads "object". */
export function entityKeyOf(type: string | undefined): string {
  return type && ENTITY_KEYS.has(type) ? type : "object";
}

/** Undo cannot take back a sent notification or deleted data, so its limits apply only to writes that can do either. */
export function undoLimitsApply(
  entries: readonly Pick<ActionLedgerEntry, "op" | "resource">[],
): boolean {
  return entries.some(
    (entry) =>
      entry.op === "delete" || entry.op === "run_command" || NOTIFYING.has(entry.resource.type),
  );
}

/** The card's heading: verb, entity and name in one sentence; the raw id is never part of it (D3-n). */
export function approvalHeading(
  t: TranslateFn,
  card: Pick<ApprovalBlockData, "kind" | "targets" | "tool" | "args"> &
    Partial<Pick<ApprovalBlockData, "question">>,
  count: number,
): I18nText {
  if (card.kind === "question") return raw(card.question ?? "");
  const verb = approvalVerb(card);
  const toolset = typeof card.args?.toolset === "string" ? card.args.toolset : card.tool;
  if (verb === "delete") {
    const one = count === 1 && card.targets.length === 1 ? card.targets[0].name : "";
    if (one)
      return t("assistant.approval.named", { verb: approvalVerbText(t, card), name: raw(one) });
    const noun = t(`assistant.entity.${approvalNoun(card)}`, count);
    return t("assistant.approval.heading.delete", { count, entity: noun }, count);
  }
  if (verb) {
    const text = approvalVerbText(t, card);
    const name =
      card.targets.length > 1 ? approvalTargetNames(t, card.targets) : approvalTargetName(card);
    return name ? t("assistant.approval.named", { verb: text, name: raw(name) }) : text;
  }
  if (card.kind === "run_command")
    return t("assistant.approval.heading.runCommand", { toolset: raw(toolset) });
  return t("assistant.approval.heading.permission", { tool: raw(card.tool) });
}

/** "Pause alert", "Update dashboard": the verb with its entity, which also labels Approve. */
export function approvalVerbText(
  t: TranslateFn,
  card: Pick<ApprovalBlockData, "kind" | "targets" | "tool" | "args">,
): I18nText {
  const verb = approvalVerb(card) ?? "update";
  const entity = t(`assistant.entity.${approvalNoun(card)}`, card.targets.length > 1 ? 2 : 1);
  return t(`assistant.approval.verb.${verb}`, { entity });
}

/** The entity noun key of a card: its targets' type, else the type a toggle tool names. */
export function approvalNoun(card: Pick<ApprovalBlockData, "targets" | "tool">): string {
  const entity = approvalEntity(card);
  if (entity !== "object" || card.targets.length) return entity;
  return entityKeyOf(approvalToolEntity(card) ?? toolResourceOf(card.tool));
}

/** The changed object's name, also from a `title` argument (dashboards and panels have no `name`). */
export function approvalTargetName(
  card: Pick<ApprovalBlockData, "kind" | "targets" | "tool" | "args">,
): string | null {
  const named = approvalName(card);
  if (named) return named;
  const body = card.args?.request_body;
  const fromBody =
    body && typeof body === "object" ? (body as Record<string, unknown>).title : undefined;
  const title = fromBody ?? card.args?.title;
  return typeof title === "string" && title.trim() ? title.slice(0, 200) : null;
}

/** "a, b and 3 more": the first targets by name, never by id, and how many more of `total` there are. */
export function approvalTargetNames(
  t: TranslateFn,
  targets: readonly { name: string }[],
  total = targets.length,
): string {
  const shown = targets.slice(0, MAX_HEADING_NAMES).map((target) => target.name);
  const rest = total - shown.length;
  const names = shown.join(", ");
  return rest > 0
    ? `${names} ${String(t("assistant.approval.moreTargets", { count: rest }))}`
    : names;
}

/** The in-app href of a target with an id, or of its type's list without one; `null` when this build has no such route. */
export function approvalTargetHref(
  router: Pick<Router, "resolve">,
  org: string,
  target: ApprovalTargetRef,
): string | null {
  const route = approvalTargetRoute(org, target);
  if (!route) return null;
  try {
    return router.resolve(route).href;
  } catch {
    return null;
  }
}

/** The route a target's Open pushes, in the chat's org; a dashboard without a folder is in `default`, which its view route requires. */
export function approvalTargetRoute(org: string, target: ApprovalTargetRef): RouteTarget | null {
  if (target.type === "pipeline" && target.id)
    return { name: "pipelineEditor", query: { id: target.id, org_identifier: org } };
  if (target.type === "stream" && target.id && target.streamType) {
    return {
      name: target.streamType,
      query: {
        org_identifier: org,
        [target.streamType === "metrics" ? "metric" : "stream"]: target.id,
        ...(target.streamType === "logs" && { stream_type: "logs" }),
      },
    };
  }
  const key = ROUTE_ID_KEY[target.type];
  if (target.id && !key) return null;
  const link = buildNavigationRoute(
    {
      resource_type: target.type,
      action: "navigate_direct",
      target: target.id
        ? {
            [key]: target.id,
            name: target.name ?? "",
            ...(target.type === "dashboard" && { folder: target.folder || "default" }),
            ...(target.type === "alert" && target.folder && { folder: target.folder }),
            ...(target.type === "dashboard" && target.tab && { tab: target.tab }),
          }
        : {},
    },
    org,
  );
  if (!link) return null;
  return { ...link.route, query: { ...link.route.query, ...(org && { org_identifier: org }) } };
}

/** How many objects a card writes; its result opens one of them only when this is at most one. */
export function approvalTotal(card: Pick<ApprovalBlockData, "total" | "targets">): number {
  return card.total ?? card.targets?.length ?? 0;
}

/** The record of an approval id in a session's annotations, or `null` when it was never decided here. */
export function approvalOutcomeOf(
  session: Pick<AssistantSession, "annotations"> | null | undefined,
  approvalId: string,
): { outcome: ApprovalOutcome | null; result: ApprovalResult | null } {
  const annotation = session?.annotations[approvalAnnotationKey(approvalId)];
  return {
    outcome: annotation?.approvalOutcome ?? null,
    result: annotation?.approvalResult ?? null,
  };
}

// A prompt that follows a decision (a reply, a narrowed batch) waits for the turn the decision resumed to end, and for the store to let it go.
function createFollowUps(
  deps: Pick<ApprovalsDeps, "resend" | "t">,
  sessionOf: (sid: Sid) => AssistantSession | undefined,
): {
  send(
    sid: Sid,
    id: string,
    decision: ApprovalDecision,
    card: ApprovalBlockData,
    narrowed: boolean,
  ): void;
  /** The approved write's follow-up turn, once per card, in the card's own chat. */
  resume(sid: Sid, id: string, resume: ApprovalResume, mark: StopMark): void;
  /** Whether this tab already took the card's follow-up turn. */
  resuming(approvalId: string): boolean;
  dispose(): void;
} {
  const waiting = new Set<() => void>();
  const resumed = new Set<string>();
  const stoppedSince = (sid: Sid, mark: StopMark) => {
    const session = sessionOf(sid);
    if (session?.turn.state !== "stopped") return false;
    return !mark || session.turnMeta.turnId !== mark.turnId;
  };
  // Only the automatic resume (a mark) drops on Stop; a follow-up the user typed is always sent.
  const afterTurn = (sid: Sid, send: () => void, mark?: StopMark) => {
    const idle = () => {
      const turn = sessionOf(sid)?.turn;
      return !turn || turn.state === "idle" || isTerminal(turn);
    };
    // A turn may start before the deferred send runs; a send then would only join that turn.
    const later = () =>
      setTimeout(() => {
        if (!sessionOf(sid)) return;
        if (mark !== undefined && stoppedSince(sid, mark)) return;
        if (idle()) send();
        else afterTurn(sid, send, mark);
      }, 0);
    if (idle()) return void later();
    const stop = watch(
      () => sessionOf(sid)?.turn.state,
      () => {
        if (!idle()) return;
        stop();
        waiting.delete(stop);
        if (mark === undefined || !stoppedSince(sid, mark)) later();
      },
    );
    waiting.add(stop);
  };
  // The 409 came from a turn this tab may not run, so the retry waits for one to end here or for a fallback.
  const afterBusyTurn = (sid: Sid, send: () => void, mark: StopMark) => {
    let seen = false;
    // A send while a turn runs only joins that turn, so the retry always waits for an idle chat.
    const fire = () => {
      cancel();
      const turn = sessionOf(sid)?.turn;
      if (!turn) return;
      if (isRunning(turn)) afterTurn(sid, send, mark);
      else if (!stoppedSince(sid, mark)) send();
    };
    const timer = setTimeout(fire, RESUME_RETRY_MS);
    const stop = watch(
      () => sessionOf(sid)?.turn.state,
      () => {
        const turn = sessionOf(sid)?.turn;
        if (turn && isRunning(turn)) {
          seen = true;
          clearTimeout(timer);
        } else if (seen) fire();
      },
    );
    const cancel = () => {
      clearTimeout(timer);
      stop();
      waiting.delete(cancel);
    };
    waiting.add(cancel);
  };
  const sendResume = (sid: Sid, id: string, query: string, mark: StopMark, retried: boolean) =>
    void deps
      .resend(sid, snapshotOf(raw(query)), "continue", { replyToApproval: id })
      .then((ended) => {
        if (!retried && turnBusy(ended))
          afterBusyTurn(sid, () => sendResume(sid, id, query, mark, true), mark);
      })
      .catch(() => undefined);
  return {
    resuming: (approvalId) => resumed.has(approvalId),
    resume(sid, id, resume, mark) {
      if (resumed.has(resume.approvalId)) return;
      resumed.add(resume.approvalId);
      afterTurn(sid, () => sendResume(sid, id, resume.query, mark, false), mark);
    },
    send(sid, id, decision, card, narrowed) {
      const text =
        narrowed && decision.approved
          ? deps.t("assistant.plan.onlyThese", { names: raw(namesOf(card, decision.items ?? [])) })
          : !decision.approved && decision.reason === "reply"
            ? raw(decision.reply ?? "")
            : null;
      if (!text?.trim()) return;
      afterTurn(
        sid,
        () => void deps.resend(sid, snapshotOf(text), "typed", { replyToApproval: id }),
      );
    },
    dispose() {
      waiting.forEach((stop) => stop());
      waiting.clear();
    },
  };
}

// A turn that ended under its card (stopped, failed, cancelled elsewhere) takes the card with it; a late batch on a done answer stays.
function watchEndedTurns(
  deps: Pick<ApprovalsDeps, "state">,
  inFlight: (key: string) => boolean,
  keyOf: (sid: Sid, id: string) => string,
  drop: (session: AssistantSession, state: ApprovalOutcome["state"] | "unknown") => void,
): () => void {
  return watch(
    () =>
      Object.values(deps.state().sessions)
        .filter((session) => session.pendingApproval)
        .map((session) => `${session.sid}:${session.turn.state}`)
        .join(),
    () => {
      for (const session of Object.values(deps.state().sessions)) {
        const pending = session.pendingApproval;
        const turn = session.turn;
        if (!pending || !isTerminal(turn) || turn.state === "done") continue;
        if (inFlight(keyOf(session.sid, pending.id))) continue;
        const expired = turn.state === "failed" && turn.error.code === "approval_expired";
        // A lost stream (a reload, a network drop) says nothing of the card, which the server may still hold.
        const lost = turn.state === "failed" && turn.error.code === "stream_dropped";
        drop(
          session,
          turn.state === "stopped"
            ? "stopped"
            : expired
              ? "expired"
              : lost
                ? "unknown"
                : "withdrawn",
        );
      }
    },
  );
}

function pendingOf(
  block: ApprovalBlockData,
  sid: Sid,
  turnId: string,
  expiresAt: number,
): PendingApproval {
  return {
    id: block.id,
    ...(block.callId && { callId: block.callId }),
    sessionId: sid,
    turnId,
    kind: block.kind,
    destructive: block.destructive,
    operation: block.operation,
    tool: block.tool,
    targets: block.targets,
    ...(block.before !== undefined && { before: block.before }),
    ...(block.after !== undefined && { after: block.after }),
    ...(block.impact && { impact: block.impact }),
    expiresAt,
    askedIn: "here",
    grantable: block.grantable,
    editable: block.editable,
    question: block.question,
    ...(block.options && { options: block.options }),
    ...(block.allowOther !== undefined && { allowOther: block.allowOther }),
  };
}

function cardRefOf(pending: Pick<PendingApproval, "id" | "callId">): CardRef {
  return pending.callId ? { id: pending.id, callId: pending.callId } : pending.id;
}

function trackShown(block: ApprovalBlockData, sid: Sid, turnId: string | null): void {
  trackAssistant(
    "ai_approval_shown",
    {
      op: opOf(block.kind),
      resource_kind: approvalEntity(block),
      destructive: block.destructive,
      grantable: block.grantable,
      asked_in: "here",
      count: block.total ?? block.targets.length,
    },
    { sid, turnId: turnId ?? "unknown" },
  );
}

function trackDecision(
  sid: Sid,
  decision: ApprovalDecision,
  deps: Pick<ApprovalsDeps, "now" | "lastKeydownAt" | "state">,
  shown: number | undefined,
): void {
  const kind = decisionKind(decision);
  if (!kind) return;
  const now = deps.now();
  const pending = (deps.state().sessions[sid] as AssistantSession | undefined)?.pendingApproval;
  trackAssistant(
    "ai_approval_decided",
    {
      decision: kind,
      ...(decision.approved && { scope: decision.scope }),
      items_count: decision.approved ? (decision.items?.length ?? pending?.targets.length ?? 0) : 0,
      latency_ms: shown === undefined ? 0 : Math.max(0, now - shown),
      input: now - deps.lastKeydownAt() < KEYBOARD_INPUT_MS ? "keyboard" : "click",
    },
    { sid, turnId: pending?.turnId || "unknown" },
  );
}

function trackResult(
  sid: Sid,
  id: string,
  detail: ApprovalDetail | undefined,
  session: AssistantSession | undefined,
): void {
  const items = detail?.result?.items ?? [];
  const succeeded = items.filter((item) => item.status === "done").length;
  const status: AiEventProps["ai_approval_result"]["status"] = !detail
    ? "undelivered"
    : detail.result?.status === "partial"
      ? "partial"
      : // A skipped write (C3) wrote nothing, so it never counts as a success.
        detail.result?.status === "failed" ||
          detail.result?.status === "skipped" ||
          detail.outcome.state === "skipped"
        ? "failed"
        : "succeeded";
  trackAssistant(
    "ai_approval_result",
    { status, succeeded_count: succeeded, failed_count: items.length - succeeded },
    { sid, turnId: session?.turnMeta.turnId ?? `approval:${id}` },
  );
}

function decisionKind(
  decision: ApprovalDecision,
): AiEventProps["ai_approval_decided"]["decision"] | null {
  if (decision.approved) return "approve";
  if (decision.reason === "deny" || decision.reason === "reply") return decision.reason;
  return decision.reason === "edited" ? "edit_then_approve" : null;
}

function opOf(kind: ApprovalBlockData["kind"]): ApprovalOp {
  if (kind === "delete" || kind === "update" || kind === "create") return kind;
  return "run";
}

function namesOf(card: ApprovalBlockData, ids: string[]): string {
  const kept = new Set(ids);
  const names = card.targets
    .filter((target) => kept.has(approvalTargetKey(target)))
    .map((target) => target.name.slice(0, MAX_FOLLOW_UP_NAME_CHARS));
  const shown = names.slice(0, MAX_FOLLOW_UP_NAMES).join(", ");
  return names.length > MAX_FOLLOW_UP_NAMES
    ? `${shown} +${names.length - MAX_FOLLOW_UP_NAMES}`
    : shown;
}

// What an approve changed: the types of the rows that went through, or of the card's targets when it answers no rows.
function changedTypes(card: ApprovalBlockData, detail: ApprovalDetail | undefined): string[] {
  const items = detail?.result?.items.filter((item) => item.status === "done");
  return [...new Set((items ?? card.targets).map((item) => item.type))];
}

// A refused extend names the budget it spent; only `approval_expired` and a card the server no longer holds end it here.
function extendRefusal(err: unknown): Exclude<BackgroundExtend, "extended"> {
  const response = (err as { response?: { status?: number; data?: unknown } } | null)?.response;
  const body = (response?.data ?? {}) as {
    reason?: unknown;
    code?: unknown;
    error_code?: unknown;
    error?: unknown;
  };
  // The Rust envelope's `code` is its own ledger's; o2-ai's refusal travels as `reason`.
  const codes = [body.reason, body.code, body.error_code, body.error];
  if (codes.includes("extend_limit")) return "spent";
  if (codes.includes("approval_expired") || response?.status === 404 || response?.status === 410)
    return "expired";
  return "failed";
}

function stopMarkOf(session: AssistantSession | undefined): StopMark {
  return session?.turn.state === "stopped" ? { turnId: session.turnMeta.turnId } : null;
}

// o2-ai's `turn_in_progress` 409 left the resume unspent, so one more send may start it.
function turnBusy(ended: unknown): boolean {
  const turn = ended as { state?: unknown; error?: { code?: unknown } } | null | undefined;
  const refused = turn?.state === "refused" || turn?.state === "failed";
  return refused && turn?.error?.code === "turn_busy";
}

function snapshotOf(text: string): ComposerSnapshot {
  return { text, chips: [], images: [], mentions: [], timeOverride: null };
}

function emptyResult(status: ApprovalResult["status"], by: string, at: number): ApprovalResult {
  return { status, items: [], resolvedBy: by, resolvedAt: at };
}

type ApprovalHintResult = Pick<
  Extract<AssistantHint, { type: "approval_resolved" }>,
  "outcome" | "detail" | "items"
>;

function hintOutcomeOf(
  detail: ApprovalDetail | undefined,
  card: ApprovalBlockData,
): ApprovalHintResult {
  const result = detail?.result;
  if (!result) {
    const state = detail?.outcome?.state;
    if (state !== "failed" && state !== "skipped" && state !== "partial") return {};
    const reason = detail?.outcome?.reason?.trim().slice(0, 200);
    return { outcome: state, ...(reason && { detail: reason }) };
  }
  const statuses =
    (result.status === "done" || result.status === "partial") &&
    result.items.every((item) => item.status !== "skipped")
      ? result.items.flatMap((item) => {
          const targets = item.id
            ? card.targets.filter((target) => target.id === item.id && target.type === item.type)
            : [];
          return targets.length === 1
            ? [{ key: approvalTargetKey(targets[0]), status: item.status }]
            : [];
        })
      : [];
  const items =
    statuses.length > 0 && statuses.length === result.items.length ? statuses : undefined;
  if (result.status === "done") return { outcome: "approved", ...(items && { items }) };
  const missed = result.items.find((item) => item.status !== "done");
  const reason = (detail?.outcome?.reason ?? missed?.message ?? "").trim().slice(0, 200);
  return { outcome: result.status, ...(reason && { detail: reason }), ...(items && { items }) };
}

function hintRows(card: ApprovalBlockData, items: NonNullable<ApprovalHintResult["items"]>) {
  const rows = items.flatMap(({ key, status }) => {
    const targets = card.targets.filter((target) => approvalTargetKey(target) === key);
    if (targets.length !== 1) return [];
    const [target] = targets;
    return [{ id: target.id, name: target.name, type: target.type, status }];
  });
  return rows.length === items.length ? rows : undefined;
}

function toolResourceOf(tool: string): string | undefined {
  const rest = tool
    .toLowerCase()
    .replace(/[^a-z]/g, "")
    .match(WRITE_TOOL)?.[1];
  if (!rest) return undefined;
  const single = rest.endsWith("s") ? rest.slice(0, -1) : rest;
  return [...ENTITY_KEYS].find((key) => single.endsWith(key));
}

function endedElsewhere(outcome: string | undefined): "failed" | "partial" | "skipped" | null {
  if (outcome === "failed" || outcome === "denied") return "failed";
  return outcome === "partial" || outcome === "skipped" ? outcome : null;
}

export function remoteApprovalState(state: string): boolean {
  return (
    state === "approved_elsewhere" ||
    state === "done" ||
    state === "partial" ||
    state === "failed" ||
    state === "skipped"
  );
}
