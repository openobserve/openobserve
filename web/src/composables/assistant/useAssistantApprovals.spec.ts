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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick } from "vue";

const track = vi.hoisted(() => vi.fn());
vi.mock("@/services/assistantAnalytics", () => ({ trackAssistant: track }));

import type { ChatMessage } from "@/ts/interfaces/chat";
import { raw } from "@/types/i18n";

import { approvalAnnotationKey, registerApprovalAppliers } from "./actions/appliers/approval";
import { registerUndoAppliers } from "./actions/appliers/undo";
import { makeEnv, t } from "./actions/__tests__/actionEnv";
import { createActionDispatcher } from "./actions/registry";
import type { AssistantHint } from "./assistantStore.types";
import type { ConfirmationRequiredFrame } from "./frames";
import { serverCardOf } from "./historyRecords";
import { approvalOf, reduce, type ReducerCtx, type StreamState } from "./reducer";
import { foldTurns } from "./record";
import {
  DECIDING_REREAD_MS,
  DELETE_TTL_MS,
  MAX_CARD_MS,
  PERMISSION_TTL_MS,
  RESUME_RETRY_MS,
  UNCONFIRMED_REREAD_MS,
  approvalEntity,
  approvalHeading,
  approvalOutcomeOf,
  createApprovalsRuntime,
} from "./useAssistantApprovals";

// Today's delete batch carries no id; the reducer gives it the turn's id and its place in the chat.
const DELETE: ConfirmationRequiredFrame = {
  type: "confirmation_required",
  id: "turn-1:1",
  tool: "o2_delete",
  message: 'Do you really want to delete the "checkout-latency-old" alert?',
  args: { items: [{ resource_type: "alert", name: "checkout-latency-old", id: "2Yx9alert" }] },
};

const PERMISSION: ConfirmationRequiredFrame = {
  type: "confirmation_required",
  tool: "bash",
  call_id: "per_1",
  message: "The assistant wants to run: kubectl get pods",
  args: { permission_id: "per_1", detail: "kubectl get pods" },
};

let now = 1_760_000_000_000;

function makeState(over: Partial<StreamState> = {}): StreamState {
  return {
    messages: [],
    activeToolCall: null,
    textSegment: "",
    streamingMsg: "",
    title: undefined,
    lastTraceId: null,
    ownerUnavailable: false,
    pendingConfirmation: null,
    messageComplete: false,
    halted: false,
    ...over,
  };
}

const liveCtx = (): ReducerCtx => ({
  isActive: true,
  phase: "live",
  t,
  generateNavigation: () => null,
});

// An approve always names its card; the specs name the one the session holds.
let held: (sid: string) => string | undefined = () => undefined;

function cardMessage(frame: ConfirmationRequiredFrame): ChatMessage {
  return {
    role: "assistant",
    content: raw(""),
    contentBlocks: [{ type: "approval", approval: approvalOf(frame) }],
  };
}

function setup(
  frame: ConfirmationRequiredFrame = DELETE,
  extendable = false,
  detail?: () => Parameters<typeof serverCardOf>[0],
) {
  const block = approvalOf(frame);
  const messages: ChatMessage[] = [{ role: "user", content: raw("clean up") }, cardMessage(frame)];
  const ctx = makeEnv({ messages, deps: { now: () => now } });
  ctx.env.now = () => now;
  registerApprovalAppliers();
  registerUndoAppliers();
  const dispatcher = createActionDispatcher(ctx.env);
  const handlers = new Map<string, (hint: AssistantHint) => void>();
  const posted = vi.fn();
  const engine = { approvalDecided: vi.fn(), approvalExtended: vi.fn(), approvalSending: vi.fn() };
  const resend = vi.fn(async () => undefined);
  const extend = vi.fn(async () => ({ expires_at: now + 300_000 }));
  const changed = vi.fn();
  const readCards = vi.fn();
  const approvals = createApprovalsRuntime({
    state: () => ctx.store.state,
    annotate: (sid, key, patch) => ctx.store.annotate(sid, key, patch),
    resend,
    engine: () => engine,
    dispatch: dispatcher.approvals,
    extend,
    extendable: () => extendable,
    changed,
    readCard: async (_org, _sid, turnId, id, kind, hold) => {
      readCards(id);
      return serverCardOf(detail!(), turnId, id, kind, hold, now);
    },
    hints: {
      on: (type, handler) => {
        handlers.set(type, handler as (hint: AssistantHint) => void);
        return () => handlers.delete(type);
      },
      postFor: posted,
    },
    now: () => now,
    lastKeydownAt: () => Number.NEGATIVE_INFINITY,
    t,
  });
  ctx.deps.approvals = approvals;
  approvals.onConfirmationRequired(ctx.sid, frame);
  held = (sid) => ctx.store.state.sessions[sid]?.pendingApproval?.id;
  const session = ctx.store.state.sessions[ctx.sid];
  const outcome = () => session.annotations[approvalAnnotationKey(block.id)]?.approvalOutcome;
  return {
    ...ctx,
    approvals,
    engine,
    resend,
    extend,
    changed,
    handlers,
    posted,
    session,
    block,
    outcome,
    readCards,
  };
}

describe("useAssistantApprovals", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    now = 1_760_000_000_000;
    track.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("holds a delete batch ten minutes, a permission 25 s, and takes the server's own expiry", () => {
    expect(setup(DELETE).session.pendingApproval).toMatchObject({
      id: "turn-1:1",
      kind: "delete",
      destructive: true,
      askedIn: "here",
      expiresAt: now + DELETE_TTL_MS,
      targets: [{ type: "alert", id: "2Yx9alert", name: "checkout-latency-old" }],
    });
    expect(setup(PERMISSION).session.pendingApproval).toMatchObject({
      kind: "permission",
      destructive: false,
      expiresAt: now + PERMISSION_TTL_MS,
    });
    const typed = setup({ ...PERMISSION, expires_at: (now + 90_000) / 1000 });
    expect(typed.session.pendingApproval?.expiresAt).toBe(now + 90_000);
    expect(track).toHaveBeenCalledWith(
      "ai_approval_shown",
      expect.objectContaining({ op: "delete", resource_kind: "alert", destructive: true }),
      expect.anything(),
    );
  });

  it("does not hold again a card this chat already answered when a resume re-sends it", async () => {
    const { sid, approvals, session, outcome } = setup();
    await approvals.decide(sid, { approved: true, scope: "once" }, held(sid));
    expect(session.pendingApproval).toBeNull();
    const decided = outcome();
    expect(decided?.state).toBeTruthy();
    expect(approvals.onConfirmationRequired(sid, DELETE)).toBe(false);
    expect(session.pendingApproval).toBeNull();
    expect(outcome()).toEqual(decided);
  });

  it("knows a replayed multi-item delete card by the batch id the live stream gave it", async () => {
    const batch: ConfirmationRequiredFrame = {
      ...DELETE,
      id: "apr_696f3d6b27aab825e8a7",
      args: {
        items: [
          { resource_type: "alert", name: "a", id: "a1" },
          { resource_type: "alert", name: "b", id: "a2" },
        ],
      },
    };
    const { sid, approvals, session } = setup(batch);
    expect(held(sid)).toBe(batch.id);
    await approvals.decide(sid, { approved: true, scope: "once" }, held(sid));
    expect(approvals.onConfirmationRequired(sid, { ...batch })).toBe(false);
    expect(session.pendingApproval).toBeNull();
  });

  it("posts a decision on the session the card was asked in, after a chat switch", async () => {
    const { store, sid, env, approvals } = setup();
    const other = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
      thread: "new",
    });
    store.setActive(other);
    await approvals.decide(sid, { approved: true, scope: "once" }, held(sid));
    expect(env.confirm).toHaveBeenCalledWith("org1", sid, { approved: true }, expect.any(Number));
    expect(env.confirm).not.toHaveBeenCalledWith(
      "org1",
      other,
      expect.anything(),
      expect.anything(),
    );
  });

  it("declines with new_chat, and the new chat starts without a card", async () => {
    const { store, sid, env, session, outcome } = setup();
    await store.decideApproval(sid, { approved: false, reason: "new_chat" });
    expect(env.confirm).toHaveBeenCalledWith("org1", sid, { approved: false }, expect.any(Number));
    expect(session.pendingApproval).toBeNull();
    expect(outcome()?.state).toBe("new_chat");
    const next = store.createSession({
      origin: { entryKind: "thread_new", objectKind: "none", container: "sidebar" },
      thread: "new",
    });
    expect(store.state.sessions[next].pendingApproval).toBeNull();
  });

  it("keeps the card, its buttons disabled, until /confirm answers; a delete answers item by item", async () => {
    const { sid, env, approvals, session, outcome, engine } = setup();
    let answer: (value: unknown) => void = () => undefined;
    env.confirm.mockImplementation(() => new Promise((resolve) => (answer = resolve as never)));
    const done = approvals.decide(sid, { approved: true, scope: "once" }, held(sid));
    await Promise.resolve();
    expect(session.pendingApproval).not.toBeNull();
    expect(outcome()?.state).toBe("sending");
    answer({
      results: [{ resource: "checkout-latency-old", resource_type: "alert", deleted: true }],
    });
    await expect(done).resolves.toMatchObject({ status: "done" });
    expect(session.pendingApproval).toBeNull();
    expect(outcome()?.state).toBe("done");
    expect(engine.approvalDecided).toHaveBeenCalledWith(sid);
  });

  it("sends one decision per card, however often Approve is pressed", async () => {
    const { sid, env, approvals } = setup();
    await Promise.all([
      approvals.decide(sid, { approved: true, scope: "once" }, held(sid)),
      approvals.decide(sid, { approved: true, scope: "once" }, held(sid)),
    ]);
    expect(env.confirm).toHaveBeenCalledTimes(1);
  });

  it("declines at the client expiry and leaves the expired record", async () => {
    const { env, session, outcome, sid } = setup(PERMISSION);
    await vi.advanceTimersByTimeAsync(PERMISSION_TTL_MS);
    expect(env.confirm).toHaveBeenCalledWith("org1", sid, { approved: false }, expect.any(Number));
    expect(session.pendingApproval).toBeNull();
    expect(outcome()?.state).toBe("expired");
    expect(track).toHaveBeenCalledWith(
      "ai_approval_expired",
      { op: "run", resource_kind: "object" },
      expect.anything(),
    );
  });

  it("withdraws a card when a new turn starts, and the record says the conversation moved on", async () => {
    const { store, sid, env, outcome } = setup();
    store.state.sessions[sid].composer.text = "and now?";
    await store.send(sid);
    await vi.runAllTimersAsync();
    expect(env.confirm).toHaveBeenCalledWith("org1", sid, { approved: false }, expect.any(Number));
    expect(outcome()?.state).toBe("withdrawn");
  });

  it("declines before the cancel on Stop, and the record says the answer was stopped", async () => {
    const { store, sid, env, deps, outcome } = setup();
    const order: string[] = [];
    env.confirm.mockImplementation(async () => (order.push("confirm"), {}));
    deps.engine.stop = vi.fn(async () => void order.push("stop"));
    await store.stop(sid);
    await vi.runAllTimersAsync();
    expect(order).toEqual(["confirm", "stop"]);
    expect(outcome()?.state).toBe("stopped");
  });

  it("reads an approve answered 5xx as unknown with nothing to send again, and lets a declined one go again", async () => {
    const approved = setup();
    approved.env.confirm.mockRejectedValueOnce({ response: { status: 503 } });
    await approved.approvals.decide(
      approved.sid,
      { approved: true, scope: "once" },
      held(approved.sid),
    );
    expect(approved.outcome()?.state).toBe("unconfirmed");
    await approved.approvals.sendAgain(approved.sid, "turn-1:1");
    expect(approved.env.confirm).toHaveBeenCalledTimes(1);
    const { sid, env, approvals, session, outcome } = setup();
    env.confirm.mockRejectedValueOnce({ response: { status: 503 } });
    await approvals.decide(sid, { approved: false, reason: "deny" });
    expect(session.pendingApproval).toBeNull();
    expect(outcome()?.state).toBe("delivery_failed");
    env.confirm.mockResolvedValueOnce({ approved: false });
    await approvals.sendAgain(sid, "turn-1:1");
    expect(env.confirm).toHaveBeenNthCalledWith(
      2,
      "org1",
      sid,
      { approved: false },
      expect.any(Number),
    );
    expect(outcome()?.state).toBe("declined");
    expect(track).toHaveBeenCalledWith(
      "ai_approval_result",
      { status: "undelivered", succeeded_count: 0, failed_count: 0 },
      expect.anything(),
    );
  });

  it("C3: an approve o2-ai skipped as changed since asked reads skipped and is never tracked as a success", async () => {
    const { sid, env, approvals, outcome } = setup();
    env.confirm.mockResolvedValueOnce({
      status: "skipped",
      items: [
        {
          id: "2abc",
          type: "alert",
          name: "High error rate",
          status: "skipped",
          code: "changed_since",
          message: "The alert changed after you were asked.",
          before: { threshold: 2.5 },
        },
      ],
      resolved: { outcome: "skipped", code: "changed_since", detail: "changed" },
    });
    await approvals.decide(sid, { approved: true, scope: "once" }, held(sid));
    expect(outcome()?.state).toBe("skipped");
    expect(track).toHaveBeenCalledWith(
      "ai_approval_result",
      { status: "failed", succeeded_count: 0, failed_count: 1 },
      expect.anything(),
    );
  });

  it("drops the card on a sign-out elsewhere without posting anything", () => {
    const { env, session, handlers } = setup();
    handlers.get("signed_out")?.({ v: 1, type: "signed_out", at: now });
    expect(session.pendingApproval).toBeNull();
    expect(env.confirm).not.toHaveBeenCalled();
  });

  it("tells the other tabs which card it answered once the server took the decision", async () => {
    const { sid, approvals, session, posted, block } = setup();
    await approvals.decide(sid, { approved: true, scope: "once" }, held(sid));
    expect(posted).toHaveBeenCalledWith(session.userOrgKey, {
      v: 1,
      type: "approval_resolved",
      sid,
      callId: block.id,
      approved: true,
      at: now,
    });
  });

  it("shows the actual dashboard deleted in a second tab when only one target was approved", async () => {
    const frame: ConfirmationRequiredFrame = {
      ...DELETE,
      kind: "delete",
      targets: [
        { key: "turn-1:1:0", type: "dashboard", name: "Keep", id: "dash-keep" },
        { key: "turn-1:1:1", type: "dashboard", name: "Old", id: "dash-old" },
      ],
    };
    const sender = setup(frame);
    sender.env.confirm.mockResolvedValueOnce({
      items: [{ type: "dashboard", id: "dash-old", name: "Old", status: "done" }],
    });
    const result = await sender.approvals.decide(
      sender.sid,
      { approved: true, scope: "once", items: ["turn-1:1:1"] },
      sender.block.id,
    );
    expect(result.status).toBe("done");
    const hint = sender.posted.mock.calls[0][1];
    expect(hint).toMatchObject({
      outcome: "approved",
      items: [{ key: "turn-1:1:1", status: "done" }],
    });
    expect(Object.keys(hint.items[0]).sort()).toEqual(["key", "status"]);
    const receiver = setup(frame);
    receiver.handlers.get("approval_resolved")?.({ ...hint, sid: receiver.sid });
    const record = approvalOutcomeOf(receiver.session, receiver.block.id);
    expect(record.outcome?.state).toBe("done");
    expect(record.result?.items).toEqual([
      { type: "dashboard", id: "dash-old", name: "Old", status: "done" },
    ]);
  });

  it("enriches a decision-only browser hint with the live delete result", () => {
    const { sid, session, handlers, block, approvals } = setup();
    const hint = {
      v: 1,
      type: "approval_resolved",
      sid,
      callId: block.id,
      approved: true,
      at: now,
    } as const;
    handlers.get("approval_resolved")?.(hint);
    approvals.onResolved(sid, {
      type: "confirmation_resolved",
      id: block.id,
      approved: true,
      outcome: "partial",
      detail: "Delete failed",
      items: [
        { type: "alert", id: "a1", name: "First", status: "done" },
        { type: "alert", id: "a2", name: "Second", status: "failed", message: "Not found" },
      ],
    });
    handlers.get("approval_resolved")?.(hint);
    const record = approvalOutcomeOf(session, block.id);
    expect(record.outcome?.state).toBe("partial");
    expect(record.result?.items[1]).toMatchObject({ name: "Second", message: "Not found" });
  });

  it.each(["failed", "skipped"] as const)(
    "keeps a late live %s execution after a decision-only hint",
    (outcome) => {
      const { sid, session, handlers, block, approvals } = setup();
      handlers.get("approval_resolved")?.({
        v: 1,
        type: "approval_resolved",
        sid,
        callId: block.id,
        approved: true,
        at: now,
      });
      approvals.onResolved(sid, {
        type: "confirmation_resolved",
        id: block.id,
        approved: true,
        outcome,
        items: [
          {
            type: "alert",
            id: "2Yx9alert",
            name: "checkout-latency-old",
            status: outcome,
            code: outcome === "skipped" ? "recheck_failed" : "404",
          },
        ],
      });
      const record = approvalOutcomeOf(session, block.id);
      expect(record.outcome?.state).toBe(outcome);
      expect(record.result?.items[0].status).toBe(outcome);
    },
  );

  it("reconciles a failed execution from a separate sign-in without posting a decision", async () => {
    const { sid, approvals, session, block, env } = setup(DELETE, false, () => ({
      active_turn: false,
      approvals: [
        {
          id: DELETE.id!,
          status: "approved",
          resolved: {
            outcome: "failed",
            items: [
              {
                type: "alert",
                id: "2Yx9alert",
                name: "checkout-latency-old",
                status: "failed",
                code: "404",
              },
            ],
          },
        },
      ],
    }));
    await approvals.reconcile(sid);
    const record = approvalOutcomeOf(session, block.id);
    expect(record.outcome?.state).toBe("failed");
    expect(record.result?.items[0].status).toBe("failed");
    expect(env.confirm).not.toHaveBeenCalled();
  });

  it("omits target keys when a result id matches multiple targets", async () => {
    const { sid, env, approvals, posted, block } = setup({
      ...DELETE,
      kind: "delete",
      targets: [
        { key: "first", type: "panel", name: "First", id: "shared-id" },
        { key: "second", type: "panel", name: "Second", id: "shared-id" },
      ],
    });
    env.confirm.mockResolvedValueOnce({
      items: [{ type: "panel", id: "shared-id", name: "First", status: "done" }],
    });
    await approvals.decide(sid, { approved: true, scope: "once", items: ["first"] }, block.id);
    expect(posted.mock.calls[0][1]).toMatchObject({ approved: true, outcome: "approved" });
    expect(posted.mock.calls[0][1]).not.toHaveProperty("items");
  });

  it("reads a newly created alert's ID from history when a browser hint has only the result status", async () => {
    const frame: ConfirmationRequiredFrame = {
      ...DELETE,
      tool: "CreateAlert",
      kind: "create",
      targets: [{ type: "alert", name: "New alert" }],
    };
    const sender = setup(frame);
    sender.env.confirm.mockResolvedValueOnce({
      items: [{ type: "alert", id: "created-alert-id", name: "New alert", status: "done" }],
    });
    await sender.approvals.decide(sender.sid, { approved: true, scope: "once" }, sender.block.id);
    const hint = sender.posted.mock.calls[0][1];
    expect(hint.outcome).toBe("approved");
    expect(JSON.stringify(hint)).not.toContain("created-alert-id");
    const receiver = setup(frame, false, () => ({
      active_turn: false,
      approvals: [
        {
          id: frame.id!,
          status: "approved",
          resolved: {
            outcome: "approved",
            items: [{ type: "alert", id: "created-alert-id", name: "New alert", status: "done" }],
          },
        },
      ],
    }));
    receiver.handlers.get("approval_resolved")?.({ ...hint, sid: receiver.sid });
    await vi.waitFor(() =>
      expect(approvalOutcomeOf(receiver.session, receiver.block.id).result?.items[0]?.id).toBe(
        "created-alert-id",
      ),
    );
    expect(receiver.outcome()?.state).toBe("done");
    expect(receiver.env.confirm).not.toHaveBeenCalled();
  });

  it("tells the other tabs an approve failed, with the server's reason", async () => {
    const { sid, env, approvals, session, posted, block } = setup();
    env.confirm.mockResolvedValueOnce({
      status: "failed",
      items: [
        {
          id: "2Yx9alert",
          type: "alert",
          name: "checkout-latency-old",
          status: "failed",
          code: "404",
          message: "Alert not found",
        },
      ],
    });
    await approvals.decide(sid, { approved: true, scope: "once" }, held(sid));
    expect(posted).toHaveBeenCalledWith(session.userOrgKey, {
      v: 1,
      type: "approval_resolved",
      sid,
      callId: block.id,
      approved: true,
      outcome: "failed",
      detail: "Alert not found",
      at: now,
    });
  });

  it("shares the server's failure when it has no per-target rows", async () => {
    const { sid, approvals, env, posted, block } = setup();
    env.confirm.mockResolvedValueOnce({
      resolved: { outcome: "failed", detail: "Server refused the approval" },
    });
    await approvals.decide(sid, { approved: true, scope: "once" }, block.id);
    expect(posted.mock.calls[0][1]).toMatchObject({
      approved: true,
      outcome: "failed",
      detail: "Server refused the approval",
    });
  });

  it("shows another tab's failed approve as failed, never as approved elsewhere", () => {
    const { sid, session, handlers, outcome, block } = setup();
    handlers.get("approval_resolved")?.({
      v: 1,
      type: "approval_resolved",
      sid,
      callId: block.id,
      approved: true,
      outcome: "failed",
      detail: "Alert not found",
      at: now,
    });
    expect(session.pendingApproval).toBeNull();
    expect(outcome()).toMatchObject({ state: "failed", reason: "Alert not found", at: now });
  });

  it("lets its copy of a card go when another tab answered that card, never posting it again", () => {
    const { sid, env, session, handlers, outcome, engine, block } = setup();
    handlers.get("approval_resolved")?.({
      v: 1,
      type: "approval_resolved",
      sid,
      approved: true,
      at: now,
    });
    expect(session.pendingApproval?.id).toBe(block.id);
    handlers.get("approval_resolved")?.({
      v: 1,
      type: "approval_resolved",
      sid,
      callId: block.id,
      approved: true,
      at: now,
    });
    expect(session.pendingApproval).toBeNull();
    expect(outcome()?.state).toBe("approved_elsewhere");
    expect(engine.approvalDecided).toHaveBeenCalledWith(sid);
    expect(env.confirm).not.toHaveBeenCalled();
  });

  it("resolves a card another tab answered (confirmation_resolved) without a post", () => {
    const { sid, env, approvals, session, outcome, engine } = setup();
    approvals.onResolved(sid, {
      type: "confirmation_resolved",
      id: "turn-1:1",
      approved: true,
      by: "priya@example.com",
      at: 42,
    });
    expect(session.pendingApproval).toBeNull();
    expect(outcome()).toMatchObject({
      state: "approved_elsewhere",
      by: "priya@example.com",
      at: 42,
    });
    expect(env.confirm).not.toHaveBeenCalled();
    expect(engine.approvalDecided).toHaveBeenCalledWith(sid);
  });

  it("declines with the reply, then sends it as the next turn naming the card once the turn ends", async () => {
    const { sid, approvals, resend, outcome, session } = setup(PERMISSION);
    session.turn = { state: "awaiting_approval", callId: "per_1" };
    await approvals.decide(sid, { approved: false, reason: "reply", reply: "use staging" });
    expect(outcome()?.state).toBe("replied");
    expect(resend).not.toHaveBeenCalled();
    session.turn = { state: "done", saved: "server" };
    await nextTick();
    await vi.runAllTimersAsync();
    expect(resend).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ text: "use staging", chips: [] }),
      "typed",
      { replyToApproval: "per_1" },
    );
  });

  it("still sends a typed deny reply queued before the user stopped the turn", async () => {
    const { sid, approvals, resend, session } = setup(PERMISSION);
    session.turn = { state: "awaiting_approval", callId: "per_1" };
    await approvals.decide(sid, { approved: false, reason: "reply", reply: "use staging" });
    expect(resend).not.toHaveBeenCalled();
    session.turn = { state: "stopped", steps: 1, partial: true };
    await nextTick();
    await vi.advanceTimersByTimeAsync(0);
    expect(resend).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ text: "use staging" }),
      "typed",
      { replyToApproval: "per_1" },
    );
  });

  it("asks for a narrowed batch again when the server takes no subset: the batch is declined and the kept items re-proposed", async () => {
    const batch = {
      ...DELETE,
      args: {
        items: [
          { resource_type: "alert", name: "a", id: "1" },
          { resource_type: "alert", name: "b", id: "2" },
          { resource_type: "alert", name: "c", id: "3" },
        ],
      },
    };
    const { sid, env, approvals, resend, outcome } = setup(batch);
    await approvals.decide(sid, { approved: true, scope: "once", items: ["1", "3"] }, held(sid));
    expect(env.confirm).toHaveBeenCalledWith("org1", sid, { approved: false }, expect.any(Number));
    expect(outcome()?.state).toBe("narrowed");
    await vi.runAllTimersAsync();
    expect(resend).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ text: expect.stringContaining('"names":"a, c"') }),
      "typed",
      { replyToApproval: "turn-1:1" },
    );
  });

  it("keeps the card when the registry refuses an approve on another org's chat, and posts nothing", async () => {
    const { sid, env, approvals, session } = setup();
    env.currentOrg.mockReturnValue("org2");
    await expect(
      approvals.decide(sid, { approved: true, scope: "once" }, held(sid)),
    ).resolves.toMatchObject({
      status: "failed",
    });
    expect(env.confirm).not.toHaveBeenCalled();
    expect(session.pendingApproval).not.toBeNull();
  });

  it("tells the engine nothing when the server answered the decision with a 5xx", async () => {
    const { sid, env, approvals, engine } = setup();
    env.confirm.mockRejectedValueOnce({ response: { status: 503 } });
    await approvals.decide(sid, { approved: false, reason: "deny" });
    expect(engine.approvalDecided).not.toHaveBeenCalled();
  });

  it("asks for more time only when the server allows it, and moves the expiry to the server's", async () => {
    const plain = setup(PERMISSION);
    await expect(plain.approvals.extend(plain.sid)).resolves.toBe(false);
    const more = setup(PERMISSION, true);
    await expect(more.approvals.extend(more.sid)).resolves.toBe(true);
    expect(more.extend).toHaveBeenCalledWith("org1", more.sid, "per_1", "user");
    expect(more.session.pendingApproval?.expiresAt).toBe(now + 300_000);
  });

  it("records the user's budget from the answer, and a refusal ends More time but not the card", async () => {
    const { sid, approvals, extend, session } = setup(PERMISSION, true);
    extend.mockResolvedValueOnce({ expires_at: now + 300_000, user_extends_left: 9 } as never);
    await approvals.extend(sid);
    expect(session.pendingApproval?.userExtendsLeft).toBe(9);
    extend.mockRejectedValueOnce({
      response: { status: 409, data: { code: "extend_limit", by: "user" } },
    });
    await expect(approvals.extend(sid)).resolves.toBe(false);
    expect(session.pendingApproval?.userExtendsLeft).toBe(0);
    expect(session.pendingApproval?.expiresAt).toBe(now + 300_000);
  });

  it("reads the budget's end from the Rust refusal envelope, which carries it as `reason`", async () => {
    const { sid, approvals, extend, session } = setup(PERMISSION, true);
    const refusal = {
      response: {
        status: 409,
        data: { code: "already_submitted", reason: "extend_limit", by: "user" },
      },
    };
    extend.mockRejectedValueOnce(refusal);
    await approvals.extend(sid);
    expect(session.pendingApproval?.userExtendsLeft).toBe(0);
    extend.mockRejectedValueOnce(refusal);
    await expect(approvals.extendInBackground(sid, held(sid)!)).resolves.toBe("spent");
  });

  it("reads a card by its id and its tool call, when the two differ", async () => {
    const frame = { ...DELETE, id: "turn-1:2", call_id: "call_9" };
    const { sid, approvals, session, readCards } = setup(frame, false, () => ({
      active_turn: true,
      pending_approval: true,
      approvals: [],
    }));
    expect(session.pendingApproval).toMatchObject({ id: "turn-1:2", callId: "call_9" });
    await approvals.reconcile(sid);
    expect(readCards).toHaveBeenCalledWith({ id: "turn-1:2", callId: "call_9" });
  });

  it("takes a stored row's expiry in microseconds on a reconcile", async () => {
    const expires_at = (now + 120_000) * 1000;
    const { sid, approvals, session } = setup(PERMISSION, false, () => ({
      active_turn: true,
      pending_approval: true,
      approvals: [{ id: session.pendingApproval!.id, status: "pending", expires_at }],
    }));
    await approvals.reconcile(sid);
    expect(session.pendingApproval?.expiresAt).toBe(now + 120_000);
  });

  it("keeps a delete card its ended turn left pending with an untimed row", async () => {
    const { sid, approvals, session, engine } = setup(DELETE, false, () => ({
      active_turn: false,
      pending_approval: true,
      approvals: [{ id: session.pendingApproval!.id, status: "pending", expires_at: 0 }],
    }));
    await approvals.reconcile(sid);
    expect(session.pendingApproval?.id).toBe("turn-1:1");
    expect(session.pendingApproval?.expiresAt).toBe(now + DELETE_TTL_MS);
    expect(engine.approvalDecided).not.toHaveBeenCalled();
  });

  it("keeps a delete card whose row is not stored yet for 30 s, then withdraws it", async () => {
    const { sid, approvals, session, outcome } = setup(DELETE, false, () => ({
      active_turn: false,
      pending_approval: false,
      approvals: [],
    }));
    now += 29_000;
    await approvals.reconcile(sid);
    expect(session.pendingApproval?.id).toBe("turn-1:1");
    now += 2_000;
    await approvals.reconcile(sid);
    expect(session.pendingApproval).toBeNull();
    expect(outcome()?.state).toBe("withdrawn");
  });

  it("keeps a delete card with a pending row past the grace until the row's expiry", async () => {
    const expiresAt = now + DELETE_TTL_MS;
    const { sid, approvals, session, outcome } = setup(DELETE, false, () => ({
      active_turn: false,
      pending_approval: true,
      approvals: [{ id: "turn-1:1", status: "pending", expires_at: expiresAt * 1000 }],
    }));
    now += 60_000;
    await approvals.reconcile(sid);
    expect(session.pendingApproval?.id).toBe("turn-1:1");
    now = expiresAt;
    await approvals.reconcile(sid);
    expect(session.pendingApproval).toBeNull();
    expect(outcome()?.state).toBe("expired");
  });

  it("keeps a single delete card keyed on the server's id live past its turn, then ends it on that id (3873-1)", async () => {
    const frame = { ...DELETE, id: "apr_x", call_id: "c1" };
    const { sid, approvals, session, outcome, engine } = setup(frame, false, () => ({
      active_turn: false,
      pending_approval: true,
      approvals: [{ id: "apr_x", status: "pending", expires_at: (now + DELETE_TTL_MS) * 1000 }],
    }));
    expect(session.pendingApproval?.id).toBe("apr_x");
    now += 60_000;
    await approvals.reconcile(sid);
    expect(session.pendingApproval?.id).toBe("apr_x");
    expect(engine.approvalDecided).not.toHaveBeenCalled();
    approvals.onResolved(sid, {
      type: "confirmation_resolved",
      id: "apr_x",
      approved: false,
      at: 7,
    });
    expect(session.pendingApproval).toBeNull();
    expect(outcome()?.state).toBe("declined_elsewhere");
  });

  it("reads a 409 approval_deciding as already being decided, offers no Send again, and re-reads the chat until it ends (O2AI-01)", async () => {
    let status: "pending" | "approved" = "pending";
    const { sid, approvals, env, engine, outcome } = setup(PERMISSION, false, () => ({
      active_turn: true,
      pending_approval: true,
      approvals: [{ id: "per_1", status }],
    }));
    env.confirm.mockRejectedValueOnce({
      response: { status: 409, data: { code: "already_submitted", reason: "approval_deciding" } },
    });
    await approvals.decide(sid, { approved: true, scope: "once" }, held(sid));
    expect(outcome()?.state).toBe("deciding");
    expect(engine.approvalDecided).toHaveBeenCalled();
    await approvals.sendAgain(sid, "per_1");
    expect(env.confirm).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DECIDING_REREAD_MS[0]);
    expect(outcome()?.state).toBe("deciding");
    status = "approved";
    await vi.advanceTimersByTimeAsync(DECIDING_REREAD_MS[1]);
    expect(outcome()?.state).toBe("approved_elsewhere");
  });

  it("still offers Send again on a 409 that is not another decision in flight", async () => {
    const { sid, approvals, env, outcome } = setup(PERMISSION);
    env.confirm.mockRejectedValueOnce({ response: { status: 409, data: { code: "conflict" } } });
    await approvals.decide(sid, { approved: true, scope: "once" }, held(sid));
    expect(outcome()?.state).toBe("delivery_failed");
  });

  it("reads the stored outcome of an already settled approval with no resume", async () => {
    const { sid, approvals, env, outcome, session, resend } = setup(DELETE, false, () => ({
      active_turn: false,
      pending_approval: false,
      approvals: [
        {
          id: DELETE.id!,
          status: "approved",
          resolved: {
            outcome: "failed",
            items: [{ type: "alert", name: "checkout-latency-old", status: "failed" }],
          },
        },
      ],
    }));
    env.confirm.mockRejectedValue({
      response: {
        status: 409,
        data: { code: "already_submitted", reason: "approval_resolved", approved: true },
      },
    });
    await approvals.decide(sid, { approved: true, scope: "once" }, held(sid));
    expect(outcome()?.state).toBe("deciding");
    await vi.advanceTimersByTimeAsync(DECIDING_REREAD_MS[0]);
    expect(outcome()?.state).toBe("failed");
    expect(approvalOutcomeOf(session, DELETE.id!).result?.items[0].status).toBe("failed");
    await approvals.sendAgain(sid, DELETE.id!);
    expect(env.confirm).toHaveBeenCalledTimes(1);
    expect(resend).not.toHaveBeenCalled();
  });

  it("extends out of view from the background budget and reports what came of it", async () => {
    const { sid, approvals, extend, session } = setup(PERMISSION, true);
    const id = held(sid)!;
    await expect(approvals.extendInBackground(sid, id)).resolves.toBe("extended");
    expect(extend).toHaveBeenCalledWith("org1", sid, id, "background");
    extend.mockRejectedValueOnce({
      response: { status: 409, data: { code: "extend_limit", by: "background" } },
    });
    await expect(approvals.extendInBackground(sid, id)).resolves.toBe("spent");
    expect(session.pendingApproval?.id).toBe(id);
    extend.mockRejectedValueOnce(new Error("offline"));
    await expect(approvals.extendInBackground(sid, id)).resolves.toBe("failed");
    expect(session.pendingApproval?.id).toBe(id);
    await expect(approvals.extendInBackground(sid, "other")).resolves.toBe("failed");
  });

  it("ends the card here when the server says it already expired", async () => {
    const { sid, approvals, extend, session } = setup(PERMISSION, true);
    const id = held(sid)!;
    extend.mockRejectedValueOnce({ response: { status: 409, data: { code: "approval_expired" } } });
    await expect(approvals.extendInBackground(sid, id)).resolves.toBe("expired");
    await vi.runAllTimersAsync();
    expect(session.pendingApproval).toBeNull();
  });

  it("asks again in one short turn naming the expired card", async () => {
    const { sid, approvals, resend } = setup();
    await approvals.askAgain(sid, "turn-1:1");
    expect(resend).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({
        text: expect.stringContaining("assistant.approval.askAgainPrompt"),
      }),
      "retry",
      { replyToApproval: "turn-1:1" },
    );
  });

  it("tracks the decision with its latency and input, never content", async () => {
    const { sid, approvals } = setup();
    now += 4_000;
    await approvals.decide(sid, { approved: false, reason: "deny" });
    expect(track).toHaveBeenCalledWith(
      "ai_approval_decided",
      { decision: "deny", items_count: 0, latency_ms: 4_000, input: "click" },
      expect.anything(),
    );
  });

  describe("question", () => {
    const QUESTION = {
      type: "confirmation_required",
      id: "q1",
      tool: "ask_user",
      kind: "question",
      message: "Which folder?",
      options: [{ id: "payments", label: "Payments" }],
      allow_other: true,
    } as ConfirmationRequiredFrame;

    it("survives a reconcile while its turn runs, which no chat read can represent", async () => {
      let active_turn = true;
      const { sid, approvals, session, engine } = setup(QUESTION, false, () => ({
        active_turn,
        pending_approval: false,
        approvals: [],
      }));
      await approvals.reconcile(sid);
      expect(session.pendingApproval?.id).toBe("q1");
      expect(engine.approvalDecided).not.toHaveBeenCalled();

      active_turn = false;
      await approvals.reconcile(sid);
      expect(session.pendingApproval).toBeNull();
    });

    it("posts a choice with { answer } on the request id, and records its label", async () => {
      const { sid, env, approvals, session } = setup(QUESTION);
      await approvals.decide(
        sid,
        { approved: false, reason: "answer", answer: "payments", answerLabel: "Payments" },
        "q1",
      );
      expect(env.confirm).toHaveBeenCalledWith(
        expect.anything(),
        sid,
        { id: "q1", answer: "payments" },
        expect.anything(),
      );
      expect(session.pendingApproval).toBeNull();
      expect(approvalOutcomeOf(session, "q1").outcome?.state).toBe("answered");
    });

    it("takes the composer's text as the answer, and sends no follow-up turn", async () => {
      const { sid, env, approvals, session } = setup(QUESTION);
      await approvals.decide(sid, { approved: false, reason: "reply", reply: "Platform" }, "q1");
      expect(env.confirm).toHaveBeenCalledWith(
        expect.anything(),
        sid,
        { id: "q1", answer: "Platform" },
        expect.anything(),
      );
      expect(approvalOutcomeOf(session, "q1").outcome?.state).toBe("answered");
    });
  });

  it("never lets Send again answer a card that arrived after the failed one", async () => {
    const { sid, env, approvals, session } = setup(PERMISSION);
    env.confirm.mockRejectedValueOnce({ response: { status: 502 } });
    await approvals.decide(sid, { approved: false, reason: "deny" }, held(sid));
    const next = { ...PERMISSION, call_id: "per_2", args: { command: "rm b" } };
    session.messages.push(cardMessage(next));
    approvals.onConfirmationRequired(sid, next);
    await approvals.sendAgain(sid, "per_1");
    expect(env.confirm).toHaveBeenCalledTimes(1);
    expect(session.pendingApproval?.id).toBe("per_2");
  });

  it("refuses Always allow on a delete whatever the server says, and posts nothing", async () => {
    const lax = { ...DELETE, kind: "delete", destructive: false, grantable: true };
    const { sid, env, approvals, session } = setup(lax);
    expect(session.pendingApproval).toMatchObject({ destructive: true, grantable: false });
    await approvals.decide(sid, { approved: true, scope: "tool" }, held(sid));
    expect(env.confirm).not.toHaveBeenCalled();
    expect(session.pendingApproval).not.toBeNull();
  });

  it("clamps a far-off server expiry, so the card is not declined at once", async () => {
    const { session, env } = setup({ ...PERMISSION, expires_at: now + 40 * 24 * 3_600_000 });
    expect(session.pendingApproval?.expiresAt).toBe(now + MAX_CARD_MS);
    await vi.advanceTimersByTimeAsync(5);
    expect(env.confirm).not.toHaveBeenCalled();
    expect(session.pendingApproval).not.toBeNull();
  });

  it("keeps two delete batches of one chat apart: each its own record and ledger entries", async () => {
    const { sid, env, approvals, session } = setup();
    env.confirm.mockResolvedValueOnce({
      results: [{ resource: "checkout-latency-old", resource_type: "alert", deleted: true }],
    });
    await approvals.decide(sid, { approved: true, scope: "once" }, held(sid));
    const second = {
      ...DELETE,
      id: "turn-2:2",
      args: { items: [{ resource_type: "dashboard", name: "old board", id: "B1" }] },
    };
    session.messages.push(cardMessage(second));
    approvals.onConfirmationRequired(sid, second);
    env.confirm.mockResolvedValueOnce({
      results: [{ resource: "old board", resource_type: "dashboard", deleted: true }],
    });
    await approvals.decide(sid, { approved: true, scope: "once" }, held(sid));
    expect(session.ledger.map((entry) => entry.resource.name)).toEqual([
      "checkout-latency-old",
      "old board",
    ]);
    const nameOf = (id: string) =>
      session.annotations[approvalAnnotationKey(id)]?.approvalResult?.items.map((i) => i.name);
    expect(nameOf("turn-1:1")).toEqual(["checkout-latency-old"]);
    expect(nameOf("turn-2:2")).toEqual(["old board"]);
  });

  it("posts each session's own decision when two sessions hold cards with the same id", async () => {
    const { store, sid, env, approvals } = setup();
    const other = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
      thread: "new",
    });
    store.state.sessions[other].messages.push(cardMessage(DELETE));
    approvals.onConfirmationRequired(other, DELETE);
    await Promise.all([
      approvals.decide(sid, { approved: false, reason: "deny" }),
      approvals.decide(other, { approved: false, reason: "deny" }),
    ]);
    expect(env.confirm).toHaveBeenCalledWith("org1", sid, { approved: false }, expect.any(Number));
    expect(env.confirm).toHaveBeenCalledWith(
      "org1",
      other,
      { approved: false },
      expect.any(Number),
    );
  });

  it("refuses a decision made on a card that is no longer the pending one", async () => {
    const { sid, env, approvals, session } = setup();
    await approvals.decide(sid, { approved: true, scope: "once" }, "turn-0:9");
    expect(env.confirm).not.toHaveBeenCalled();
    expect(session.pendingApproval).not.toBeNull();
  });

  it("lets an older card go without a post when a new one replaces it", () => {
    const { sid, env, approvals, session, outcome } = setup(PERMISSION);
    const next = { ...PERMISSION, call_id: "per_2" };
    approvals.onConfirmationRequired(sid, next);
    expect(env.confirm).not.toHaveBeenCalled();
    expect(session.pendingApproval?.id).toBe("per_2");
    expect(outcome()?.state).toBe("withdrawn");
  });

  describe("two writes queued in one turn (o2-ai mcp_guard keeps both pending)", () => {
    const write = (
      id: string,
      tool: string,
      type: string,
      name: string,
    ): ConfirmationRequiredFrame => ({
      type: "confirmation_required",
      tool,
      args: { request_body: { name } },
      message: `The assistant wants to create the ${type} "${name}".`,
      id,
      kind: "create",
      operation: tool,
      destructive: false,
      targets: [{ type, name }],
      expires_at: now + 600_000,
      editable: false,
      grantable: true,
      user_extends_left: 10,
      background_extends_left: 3,
    });
    const both = () => {
      const destination = write(
        "apr_6c229cd28e1c3c38595d",
        "CreateDestination",
        "destination",
        "default_webhook",
      );
      const alert = write("apr_8322fe27c073007f4499", "CreateAlert", "alert", "payment_errors");
      const ctx = setup(destination);
      ctx.session.messages.push(cardMessage(alert));
      ctx.approvals.onConfirmationRequired(ctx.sid, alert);
      const alertOutcome = () =>
        ctx.session.annotations[approvalAnnotationKey(alert.id!)]?.approvalOutcome;
      return { ...ctx, destination, alert, alertOutcome };
    };

    it("keeps the first card answerable and queues the second instead of withdrawing the first", () => {
      const { session, env, outcome, alertOutcome } = both();
      expect(session.pendingApproval?.id).toBe("apr_6c229cd28e1c3c38595d");
      expect(session.queuedApprovals?.map((card) => card.id)).toEqual(["apr_8322fe27c073007f4499"]);
      expect(outcome()).toBeUndefined();
      expect(alertOutcome()).toBeUndefined();
      expect(env.confirm).not.toHaveBeenCalled();
    });

    it("names each card in its /confirm and shows the next only after the first is answered", async () => {
      const { sid, env, approvals, session } = both();
      await approvals.decide(sid, { approved: false, reason: "deny" });
      expect(env.confirm).toHaveBeenLastCalledWith(
        "org1",
        sid,
        { id: "apr_6c229cd28e1c3c38595d", approved: false },
        expect.any(Number),
      );
      expect(session.pendingApproval?.id).toBe("apr_8322fe27c073007f4499");
      expect(session.queuedApprovals).toEqual([]);
      await approvals.decide(sid, { approved: false, reason: "deny" });
      expect(env.confirm).toHaveBeenLastCalledWith(
        "org1",
        sid,
        { id: "apr_8322fe27c073007f4499", approved: false },
        expect.any(Number),
      );
      expect(session.pendingApproval).toBeNull();
    });

    it("keeps the next card queued while the first decision is undelivered, so Send again still applies", async () => {
      const { sid, env, approvals, session } = both();
      env.confirm.mockRejectedValueOnce({ response: { status: 409 } });
      await approvals.decide(sid, { approved: false, reason: "deny" });
      expect(session.pendingApproval).toBeNull();
      expect(session.queuedApprovals?.map((card) => card.id)).toEqual(["apr_8322fe27c073007f4499"]);
    });

    it("withdraws every waiting card when a new turn starts", async () => {
      const { store, sid, env, outcome, alertOutcome } = both();
      store.state.sessions[sid].composer.text = "and now?";
      await store.send(sid);
      await vi.runAllTimersAsync();
      const ids = env.confirm.mock.calls.map((call) => (call[2] as { id?: string }).id);
      expect(ids).toEqual(["apr_6c229cd28e1c3c38595d", "apr_8322fe27c073007f4499"]);
      expect(outcome()?.state).toBe("withdrawn");
      expect(alertOutcome()?.state).toBe("withdrawn");
    });

    it("declines every waiting card by id when another tab moves the chat on (lifecycle's withdrawn decision)", async () => {
      const { sid, env, approvals, session, outcome, alertOutcome } = both();
      await approvals.decide(sid, { approved: false, reason: "withdrawn" });
      await vi.runAllTimersAsync();
      const ids = env.confirm.mock.calls.map((call) => (call[2] as { id?: string }).id);
      expect(ids).toEqual(["apr_6c229cd28e1c3c38595d", "apr_8322fe27c073007f4499"]);
      expect(session.pendingApproval).toBeNull();
      expect(outcome()?.state).toBe("withdrawn");
      expect(alertOutcome()?.state).toBe("withdrawn");
    });

    it("drops a queued card another tab answered without showing it", () => {
      const { sid, approvals, session, alertOutcome } = both();
      approvals.onResolved(sid, {
        type: "confirmation_resolved",
        id: "apr_8322fe27c073007f4499",
        approved: false,
      });
      expect(session.pendingApproval?.id).toBe("apr_6c229cd28e1c3c38595d");
      expect(session.queuedApprovals).toEqual([]);
      expect(alertOutcome()?.state).toBe("declined_elsewhere");
    });

    it("names a destination card a destination, not an object", () => {
      const { destination } = both();
      expect(approvalEntity(approvalOf(destination))).toBe("destination");
    });
  });

  it("keeps the stopped record when the deny lands after the turn was cancelled", async () => {
    const { store, sid, env, deps, outcome } = setup();
    const order: string[] = [];
    env.confirm.mockImplementation(async () => {
      order.push("confirm");
      throw { response: { status: 404 } };
    });
    deps.engine.stop = vi.fn(async () => void order.push("stop"));
    await store.stop(sid);
    expect(order).toEqual(["confirm", "stop"]);
    expect(outcome()?.state).toBe("stopped");
  });

  it("takes the card with a turn that ended under it, without a post; a late batch on a done answer stays", async () => {
    const { env, session, outcome } = setup(PERMISSION);
    session.turn = { state: "done", saved: "server" };
    await nextTick();
    expect(session.pendingApproval).not.toBeNull();
    session.turn = { state: "stopped", steps: 0, partial: false };
    await nextTick();
    expect(session.pendingApproval).toBeNull();
    expect(outcome()?.state).toBe("stopped");
    expect(env.confirm).not.toHaveBeenCalled();
  });

  it("records no outcome for a card whose stream was lost, so a reload can hold it again", async () => {
    const { session, outcome } = setup(PERMISSION);
    session.turn = { state: "failed", error: { code: "stream_dropped" } } as never;
    await nextTick();
    expect(session.pendingApproval).toBeNull();
    expect(outcome()).toBeUndefined();
  });

  it("moves the turn's own timer with More time", async () => {
    const { sid, approvals, engine } = setup(PERMISSION, true);
    await approvals.extend(sid);
    expect(engine.approvalExtended).toHaveBeenCalledWith(sid);
  });

  it("is unconfirmed when /confirm times out: the turn stops waiting, nothing goes again and no list re-reads", async () => {
    const { sid, env, approvals, outcome, engine, changed } = setup();
    env.confirm.mockRejectedValueOnce({ code: "ECONNABORTED" });
    await approvals.decide(sid, { approved: true, scope: "once" }, held(sid));
    expect(outcome()?.state).toBe("unconfirmed");
    expect(engine.approvalDecided).toHaveBeenCalledWith(sid);
    expect(changed).not.toHaveBeenCalled();
    await approvals.sendAgain(sid, "turn-1:1");
    expect(env.confirm).toHaveBeenCalledTimes(1);
  });

  it("refuses an approve that names no card, while a decline without one still goes out", async () => {
    const { sid, env, approvals, session } = setup();
    await approvals.decide(sid, { approved: true, scope: "once" });
    expect(env.confirm).not.toHaveBeenCalled();
    expect(session.pendingApproval).not.toBeNull();
    await approvals.decide(sid, { approved: false, reason: "deny" });
    expect(env.confirm).toHaveBeenCalledTimes(1);
  });

  it("still sends a reply as the next turn when its decline's answer was lost", async () => {
    const { sid, env, approvals, resend, session } = setup(PERMISSION);
    env.confirm.mockRejectedValueOnce({ response: { status: 404 } });
    session.turn = { state: "awaiting_approval", callId: "per_1" };
    await approvals.decide(
      sid,
      { approved: false, reason: "reply", reply: "use staging" },
      "per_1",
    );
    session.turn = { state: "done", saved: "server" };
    await nextTick();
    await vi.runAllTimersAsync();
    expect(resend).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ text: "use staging" }),
      "typed",
      { replyToApproval: "per_1" },
    );
  });

  it("keeps an undo whose answer never came as unconfirmed, and never offers it again", async () => {
    const { sid, env, approvals, session } = setup();
    env.confirm.mockResolvedValueOnce({
      results: [
        {
          resource: "checkout-latency-old",
          resource_type: "alert",
          deleted: true,
          undoable: true,
          ledger_id: "srv-led-1",
        },
      ],
    });
    await approvals.decide(sid, { approved: true, scope: "once" }, held(sid));
    env.undo.mockRejectedValueOnce(new Error("timeout of 15000ms exceeded"));
    await expect(approvals.undo(sid, "srv-led-1")).resolves.toMatchObject({ ok: false });
    expect(session.ledger[0]).toMatchObject({ undoUnconfirmed: true, undoing: false });
    await expect(approvals.undo(sid, "srv-led-1")).resolves.toMatchObject({ reason: "gated" });
    expect(env.undo).toHaveBeenCalledTimes(1);
  });

  it("refreshes the open lists of what an approve changed", async () => {
    const { sid, env, approvals, changed } = setup();
    env.confirm.mockResolvedValueOnce({
      results: [{ resource: "checkout-latency-old", resource_type: "alert", deleted: true }],
    });
    await approvals.decide(sid, { approved: true, scope: "once" }, held(sid));
    expect(changed).toHaveBeenCalledWith(["alert"]);
  });

  it("undoes with the server's ledger id, once however often Undo is pressed", async () => {
    const { sid, env, approvals, session, changed } = setup();
    env.confirm.mockResolvedValueOnce({
      results: [
        {
          resource: "checkout-latency-old",
          resource_type: "alert",
          deleted: true,
          undoable: true,
          ledger_id: "srv-led-1",
        },
      ],
    });
    await approvals.decide(sid, { approved: true, scope: "once" }, held(sid));
    expect(session.ledger[0]).toMatchObject({ id: "srv-led-1", undoable: true });
    let release: (value: unknown) => void = () => undefined;
    env.undo.mockImplementation(() => new Promise((resolve) => (release = resolve as never)));
    const first = approvals.undo(sid, "srv-led-1");
    const second = approvals.undo(sid, "srv-led-1");
    await expect(second).resolves.toMatchObject({ ok: false, reason: "gated" });
    release({});
    await expect(first).resolves.toMatchObject({ ok: true });
    expect(env.undo.mock.calls).toEqual([["org1", "srv-led-1"]]);
    expect(session.ledger[0].status).toBe("undone");
    expect(changed).toHaveBeenLastCalledWith(["alert"]);
  });

  it("keeps the turn's own expiry from cancelling while a decision is on its way, and puts it back when it never landed", async () => {
    const { sid, env, approvals, engine, session } = setup(PERMISSION);
    const until = session.pendingApproval?.expiresAt;
    env.confirm.mockImplementationOnce(async () => {
      expect(engine.approvalSending).toHaveBeenCalledWith(sid);
      throw { response: { status: 502 } };
    });
    await approvals.decide(sid, { approved: false, reason: "deny" }, held(sid));
    expect(engine.approvalExtended).toHaveBeenCalledWith(sid, until);
  });

  it("re-arms the card's expiry when a Send again fails again", async () => {
    const { sid, env, approvals, engine, session } = setup(PERMISSION);
    const until = session.pendingApproval?.expiresAt;
    env.confirm.mockRejectedValueOnce({ response: { status: 502 } });
    await approvals.decide(sid, { approved: false, reason: "deny" }, held(sid));
    expect(session.pendingApproval).toBeNull();
    engine.approvalExtended.mockClear();
    env.confirm.mockRejectedValueOnce({ response: { status: 502 } });
    await approvals.sendAgain(sid, "per_1");
    expect(env.confirm).toHaveBeenCalledTimes(2);
    expect(until).toBeTypeOf("number");
    expect(engine.approvalExtended).toHaveBeenCalledWith(sid, until);
  });

  it("re-reads the open lists once, later, after an approve whose outcome is unknown", async () => {
    const { sid, env, approvals, changed } = setup();
    env.confirm.mockRejectedValueOnce({ code: "ECONNABORTED" });
    await approvals.decide(sid, { approved: true, scope: "once" }, held(sid));
    expect(changed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(UNCONFIRMED_REREAD_MS);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(changed).toHaveBeenCalledWith(["alert"]);
    await vi.advanceTimersByTimeAsync(UNCONFIRMED_REREAD_MS * 4);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("attaches a live card's record and ledger entries to the same card after a history fold", async () => {
    const frame = { ...DELETE, id: undefined };
    const live = makeState({
      messages: [
        { role: "user", content: raw("clean up"), turnId: "turn-1" },
        { role: "assistant", content: raw(""), contentBlocks: [], turnId: "turn-1" },
      ],
    });
    const effects = reduce(live, frame, liveCtx());
    const sent = effects.find((effect) => effect.kind === "approval");
    const { sid, env, approvals, session } = setup(sent!.frame as ConfirmationRequiredFrame);
    env.confirm.mockResolvedValueOnce({
      results: [
        {
          resource: "checkout-latency-old",
          resource_type: "alert",
          deleted: true,
          undoable: true,
          ledger_id: "srv-led-1",
        },
      ],
    });
    await approvals.decide(sid, { approved: true, scope: "once" }, held(sid));
    const folded = foldTurns(
      [
        { turn_id: "turn-1", user: { text: "clean up" }, frames: [frame], status: "completed" },
      ] as never,
      t,
      "owner",
      "replay",
    ).messages;
    const card = folded.flatMap((m) => m.contentBlocks ?? []).find((b) => b.approval)!.approval!;
    expect(approvalOutcomeOf(session, card.id).outcome?.state).toBe("done");
    expect(session.ledger.filter((entry) => entry.approvalId === card.id)).toEqual([
      expect.objectContaining({ id: "srv-led-1", undoable: true }),
    ]);
  });

  it("names the heading by kind and entity, never by a tool-name prefix", () => {
    expect(approvalEntity(approvalOf(DELETE))).toBe("alert");
    expect(approvalHeading(t, approvalOf(DELETE), 1)).toContain("assistant.approval.named");
    const two = {
      ...DELETE,
      args: {
        items: [
          { resource_type: "alert", name: "a", id: "a1" },
          { resource_type: "alert", name: "b", id: "b1" },
        ],
      },
    };
    expect(approvalHeading(t, approvalOf(two), 2)).toContain("assistant.approval.heading.delete");
    expect(approvalHeading(t, approvalOf({ ...PERMISSION, tool: "DeleteStream" }), 1)).toContain(
      "assistant.approval.heading.permission",
    );
    expect(
      approvalHeading(
        t,
        approvalOf({ type: "confirmation_required", tool: "acme", args: { command: "ls" } }),
        1,
      ),
    ).toContain("assistant.approval.heading.runCommand");
  });
});

describe("useAssistantApprovals restore after a reload", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    now = 1_760_000_000_000;
    track.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  // The card a reload lost: the session no longer holds it, the transcript block still does.
  function reloaded(expiresAt?: number) {
    const frame = { ...PERMISSION, ...(expiresAt && { expires_at: expiresAt / 1000 }) };
    const ctx = setup(frame);
    ctx.session.pendingApproval = null;
    track.mockReset();
    return { ...ctx, card: approvalOf(frame) };
  }

  it("holds the card again until its stored expiry, never a client default, and counts no second show", async () => {
    const { approvals, sid, session, card, env, outcome } = reloaded(now + 90_000);
    now += 30_000;
    expect(approvals.restore(sid, card)).toBe(true);
    expect(session.pendingApproval).toMatchObject({ id: "per_1", expiresAt: card.expiresAt });
    expect(track).not.toHaveBeenCalledWith(
      "ai_approval_shown",
      expect.anything(),
      expect.anything(),
    );
    await vi.advanceTimersByTimeAsync(59_000);
    expect(env.confirm).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(env.confirm).toHaveBeenCalledWith("org1", sid, { approved: false }, expect.any(Number));
    expect(outcome()?.state).toBe("expired");
  });

  it("never restores a card past its expiry or without one", () => {
    const expired = reloaded(now + 1_000);
    now += 1_000;
    expect(expired.approvals.restore(expired.sid, expired.card)).toBe(false);
    expect(expired.session.pendingApproval).toBeNull();
    const untimed = reloaded();
    expect(untimed.approvals.restore(untimed.sid, untimed.card)).toBe(false);
    expect(untimed.session.pendingApproval).toBeNull();
  });

  it("lets a restored card go with the server's ending, without a POST", () => {
    const { approvals, sid, session, card, env, outcome } = reloaded(now + 90_000);
    approvals.restore(sid, card);
    approvals.release(sid, "other", "approved_elsewhere");
    expect(session.pendingApproval).not.toBeNull();
    approvals.release(sid, card.id, "approved_elsewhere");
    expect(session.pendingApproval).toBeNull();
    expect(outcome()?.state).toBe("approved_elsewhere");
    expect(env.confirm).not.toHaveBeenCalled();
  });

  it("lets a restored card go with no outcome when the server shows no decision", () => {
    const { approvals, sid, session, card, env, outcome } = reloaded(now + 90_000);
    approvals.restore(sid, card);
    approvals.release(sid, card.id, "unknown");
    expect(session.pendingApproval).toBeNull();
    expect(outcome()).toBeUndefined();
    expect(env.confirm).not.toHaveBeenCalled();
  });
});

describe("resuming the agent after an approved write", () => {
  const CREATE: ConfirmationRequiredFrame = {
    type: "confirmation_required",
    id: "apr_8322fe27c073007f4499",
    kind: "create",
    operation: "CreateDashboard",
    tool: "CreateDashboard",
    message: "Create the Checkout dashboard?",
    targets: [{ type: "dashboard", name: "Checkout" }],
    args: {},
  } as ConfirmationRequiredFrame;
  const QUERY = "[o2-approval-result apr_8322fe27c073007f4499]";
  const RESUME = { approval_id: "apr_8322fe27c073007f4499", query: QUERY };
  const approve = { approved: true as const, scope: "once" as const };
  const busy = { state: "refused", error: { code: "turn_busy" } };

  beforeEach(() => {
    vi.useFakeTimers();
    now = 1_760_000_000_000;
  });
  afterEach(() => vi.useRealTimers());

  async function settled() {
    await nextTick();
    await vi.advanceTimersByTimeAsync(0);
  }

  it("sends the resume query once as the card's chat's next turn", async () => {
    const { sid, env, approvals, resend } = setup(CREATE);
    env.confirm.mockResolvedValue({ approved: true, status: "done", resume: RESUME });
    await Promise.all([
      approvals.decide(sid, approve, held(sid)),
      approvals.decide(sid, approve, held(sid)),
    ]);
    await settled();
    expect(resend).toHaveBeenCalledTimes(1);
    expect(resend).toHaveBeenCalledWith(
      sid,
      expect.objectContaining({ text: QUERY, chips: [] }),
      "continue",
      { replyToApproval: CREATE.id },
    );
  });

  it("resumes from a 409 approval_resolved whose answer was lost, and leaves the ending to the server", async () => {
    const { sid, env, approvals, resend, outcome } = setup(CREATE, false, () => ({
      active_turn: false,
      pending_approval: false,
      approvals: [{ id: CREATE.id!, status: "approved" }],
    }));
    const data = { code: "already_submitted", reason: "approval_resolved", approved: true };
    env.confirm.mockRejectedValue({ response: { status: 409, data: { ...data, resume: RESUME } } });
    await approvals.decide(sid, approve, held(sid));
    await settled();
    expect(env.confirm).toHaveBeenCalledTimes(1);
    expect(outcome()?.state).toBe("deciding");
    expect(resend).toHaveBeenCalledTimes(1);
    expect(resend).toHaveBeenCalledWith(sid, expect.objectContaining({ text: QUERY }), "continue", {
      replyToApproval: CREATE.id,
    });
    await vi.advanceTimersByTimeAsync(DECIDING_REREAD_MS[0]);
    expect(outcome()?.state).toBe("approved_elsewhere");
    expect(env.confirm).toHaveBeenCalledTimes(1);
    expect(resend).toHaveBeenCalledTimes(1);
  });

  it("recovers the resume when a re-read finds the approve it was refused as deciding", async () => {
    let status: "pending" | "approved" = "pending";
    const { sid, env, approvals, resend, outcome } = setup(CREATE, false, () => ({
      active_turn: false,
      pending_approval: status === "pending",
      approvals: [{ id: CREATE.id!, status }],
    }));
    const resolved = { code: "already_submitted", reason: "approval_resolved", approved: true };
    env.confirm
      .mockRejectedValueOnce({
        response: { status: 409, data: { code: "already_submitted", reason: "approval_deciding" } },
      })
      .mockRejectedValueOnce({ response: { status: 409, data: { ...resolved, resume: RESUME } } });
    await approvals.decide(sid, approve, held(sid));
    expect(outcome()?.state).toBe("deciding");
    status = "approved";
    await vi.advanceTimersByTimeAsync(DECIDING_REREAD_MS[0]);
    await settled();
    expect(env.confirm).toHaveBeenCalledTimes(2);
    expect(outcome()?.state).toBe("approved_elsewhere");
    await vi.advanceTimersByTimeAsync(1);
    expect(resend).toHaveBeenCalledTimes(1);
    expect(resend).toHaveBeenCalledWith(sid, expect.objectContaining({ text: QUERY }), "continue", {
      replyToApproval: CREATE.id,
    });
  });

  it("sends nothing when the answer offers no resume", async () => {
    const { sid, env, approvals, resend } = setup(CREATE);
    env.confirm.mockResolvedValue({ approved: true, status: "done" });
    await approvals.decide(sid, approve, held(sid));
    await settled();
    expect(resend).not.toHaveBeenCalled();
  });

  it("sends nothing on a decline", async () => {
    const { sid, env, approvals, resend } = setup(CREATE);
    env.confirm.mockResolvedValue({ approved: false, resume: RESUME });
    await approvals.decide(sid, { approved: false, reason: "deny" }, held(sid));
    await settled();
    expect(resend).not.toHaveBeenCalled();
  });

  it("waits for the running turn of the chat to end, then sends it", async () => {
    const { sid, env, approvals, resend, session } = setup(CREATE);
    session.turn = { state: "responding.writing" };
    env.confirm.mockResolvedValue({ approved: true, status: "failed", resume: RESUME });
    await approvals.decide(sid, approve, held(sid));
    await settled();
    expect(resend).not.toHaveBeenCalled();
    session.turn = { state: "done", saved: "server" };
    await settled();
    expect(resend).toHaveBeenCalledTimes(1);
  });

  it("drops the queued resume when the user stops the turn it waited on", async () => {
    const { sid, env, approvals, resend, session } = setup(CREATE);
    session.turn = { state: "responding.writing" };
    env.confirm.mockResolvedValue({ approved: true, status: "done", resume: RESUME });
    await approvals.decide(sid, approve, held(sid));
    await settled();
    session.turn = { state: "stopped", steps: 1, partial: true };
    await settled();
    expect(resend).not.toHaveBeenCalled();
    session.turn = { state: "done", saved: "server" };
    await settled();
    await vi.advanceTimersByTimeAsync(RESUME_RETRY_MS * 2);
    expect(resend).not.toHaveBeenCalled();
  });

  it("drops the resume when the confirm lands after the user already stopped the turn", async () => {
    const { sid, env, approvals, resend, session } = setup(CREATE);
    session.turn = { state: "awaiting_approval", callId: CREATE.id! };
    let answer!: (value: unknown) => void;
    env.confirm.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const decided = approvals.decide(sid, approve, held(sid));
    session.turn = { state: "stopped", steps: 1, partial: true };
    await settled();
    answer({ approved: true, status: "done", resume: RESUME });
    await decided;
    await settled();
    await vi.runAllTimersAsync();
    expect(resend).not.toHaveBeenCalled();
  });

  it("still resumes when the chat was already stopped before the decision was sent", async () => {
    const { sid, env, approvals, resend, session } = setup(CREATE);
    session.turnMeta.turnId = "t-old";
    session.turn = { state: "stopped", steps: 1, partial: true };
    env.confirm.mockResolvedValue({ approved: true, status: "done", resume: RESUME });
    await approvals.decide(sid, approve, held(sid));
    await settled();
    expect(resend).toHaveBeenCalledTimes(1);
  });

  it("drops a turn_busy retry when the turn it waited on ends stopped", async () => {
    const { sid, env, approvals, resend, session } = setup(CREATE);
    resend.mockResolvedValue(busy as never);
    env.confirm.mockResolvedValue({ approved: true, status: "done", resume: RESUME });
    await approvals.decide(sid, approve, held(sid));
    await settled();
    expect(resend).toHaveBeenCalledTimes(1);
    session.turn = { state: "responding.writing" };
    await settled();
    session.turn = { state: "stopped", steps: 1, partial: true };
    await settled();
    await vi.runAllTimersAsync();
    expect(resend).toHaveBeenCalledTimes(1);
  });

  it("keeps waiting when a turn starts between the idle check and the resume send", async () => {
    const { sid, env, approvals, resend, session } = setup(CREATE);
    env.confirm.mockResolvedValue({ approved: true, status: "done", resume: RESUME });
    await approvals.decide(sid, approve, held(sid));
    session.turn = { state: "responding.writing" };
    await settled();
    expect(resend).not.toHaveBeenCalled();
    session.turn = { state: "done", saved: "server" };
    await settled();
    expect(resend).toHaveBeenCalledTimes(1);
  });

  it("retries a turn_busy refusal once, after the running turn ends", async () => {
    const { sid, env, approvals, resend, session } = setup(CREATE);
    resend.mockResolvedValue(busy as never);
    env.confirm.mockResolvedValue({ approved: true, status: "done", resume: RESUME });
    await approvals.decide(sid, approve, held(sid));
    await settled();
    expect(resend).toHaveBeenCalledTimes(1);
    session.turn = { state: "responding.writing" };
    await settled();
    expect(resend).toHaveBeenCalledTimes(1);
    session.turn = { state: "done", saved: "server" };
    await settled();
    expect(resend).toHaveBeenCalledTimes(2);
    session.turn = { state: "responding.writing" };
    await settled();
    session.turn = { state: "done", saved: "server" };
    await vi.runAllTimersAsync();
    expect(resend).toHaveBeenCalledTimes(2);
  });

  it("keeps a turn_busy retry for the end of a turn that outlives the fallback", async () => {
    const { sid, env, approvals, resend, session } = setup(CREATE);
    resend.mockResolvedValue(busy as never);
    env.confirm.mockResolvedValue({ approved: true, status: "done", resume: RESUME });
    await approvals.decide(sid, approve, held(sid));
    await settled();
    session.turn = { state: "responding.writing" };
    await settled();
    await vi.advanceTimersByTimeAsync(RESUME_RETRY_MS * 2);
    expect(resend).toHaveBeenCalledTimes(1);
    session.turn = { state: "done", saved: "server" };
    await settled();
    expect(resend).toHaveBeenCalledTimes(2);
  });

  it("retries a turn_busy refusal after the fallback when no running turn shows in this tab", async () => {
    const { sid, env, approvals, resend } = setup(CREATE);
    resend.mockResolvedValue(busy as never);
    env.confirm.mockResolvedValue({ approved: true, status: "done", resume: RESUME });
    await approvals.decide(sid, approve, held(sid));
    await settled();
    await vi.advanceTimersByTimeAsync(RESUME_RETRY_MS);
    expect(resend).toHaveBeenCalledTimes(2);
    await vi.runAllTimersAsync();
    expect(resend).toHaveBeenCalledTimes(2);
  });
});
