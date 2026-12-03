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

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import assistantService, {
  parseChatDetail,
  type ChatActivityRow,
  type ChatDetail,
} from "@/services/assistant";
import { raw } from "@/types/i18n";
import type { ChatMessage } from "@/ts/interfaces/chat";

import { decisionsAfterProposal } from "@/components/ai-assistant/approvals/approvalText";

import { parseFrame } from "./frames";
import type { HistoryCtx } from "./historyContext";
import {
  cardEnding,
  grantedLedger,
  joinGrantedLedger,
  ledgerFromActivity,
  serverCardOf,
  shownTurns,
  withGrantedRecords,
  withTargetResults,
} from "./historyRecords";
import { reduce, type StreamState } from "./reducer";
import { projectRecord, type StoredTurn } from "./record";

const HISTORY = join(__dirname, "__fixtures__/history.json");
const CARD_ID = "apr_010996298bcfefd727f5";
const ALERT_ID = "3LrpP3S4OgYZjmWhBm5Isxoi8vI";

function readHistory(name: string) {
  return JSON.parse(readFileSync(HISTORY, "utf8"))[name];
}

// The chat read the server answered for a reopened chat whose update was skipped as changed since asked.
function readDetail(): ChatDetail {
  return parseChatDetail(readHistory("decided-approval"));
}

// The same chat had the approve written: the row says approved with no skip, and the gated call succeeded.
function doneDetail(): ChatDetail {
  const raw = readHistory("decided-approval");
  delete raw.approvals[0].resolved.outcome;
  delete raw.approvals[0].resolved.code;
  delete raw.approvals[0].resolved.detail;
  const gated = raw.turns[0].frames.find((f: any) => f.approval_id === CARD_ID);
  Object.assign(gated, { success: true, message: "UpdateAlert completed successfully" });
  delete gated.error_type;
  return parseChatDetail(raw);
}

function reopened(detail: ChatDetail) {
  const turns = shownTurns(detail, detail.turns as StoredTurn[]);
  return projectRecord(turns, "owner", { timezone: "UTC", approvals: detail.approvals });
}

function answerBlocks(detail: ChatDetail) {
  return reopened(detail).find((m) => m.role === "assistant")?.contentBlocks ?? [];
}

describe("historyRecords: decided approvals after a reload (N1)", () => {
  it("keeps the server row's outcome, code and detail on the parsed approval", () => {
    const row = readDetail().approvals?.[0];
    expect(row?.status).toBe("approved");
    expect(row?.resolved).toEqual({
      outcome: "skipped",
      code: "changed_since",
      detail:
        "The alert changed after you were asked. Nothing was changed; review the new version and ask again.",
      scope: "once",
    });
    expect(row?.at).toBe(1794226329111);
  });

  it("rebuilds the decided card from the row, so the record names what it changed", () => {
    const blocks = answerBlocks(readDetail());
    const card = blocks.find((b) => b.approval?.id === CARD_ID)?.approval;
    expect(card?.kind).toBe("update");
    expect(card?.targets).toEqual([
      { type: "alert", name: "ta_approvals_rca_update_target", id: ALERT_ID },
    ]);
    expect(card?.before).toBeDefined();
    expect(card?.after).toBeDefined();
  });

  it("reads a skipped change as skipped with its code, never as a plain approve", () => {
    const resolved = answerBlocks(readDetail()).find((b) => b.resolved?.id === CARD_ID)?.resolved;
    expect(resolved).toMatchObject({
      approved: true,
      outcome: "skipped",
      code: "changed_since",
      recorded: true,
    });
    expect(resolved?.detail).toMatch(/^The alert changed after you were asked/);
  });

  it("puts the card and its record before the call it gated, as the live stream showed them", () => {
    const blocks = answerBlocks(readDetail());
    const types = blocks.map((b) => b.type);
    const cardAt = blocks.findIndex((b) => b.approval?.id === CARD_ID);
    expect(types.filter((type) => type === "approval_result")).toHaveLength(1);
    expect(blocks[cardAt + 1]?.resolved?.id).toBe(CARD_ID);
    const prose = blocks.findIndex((b) => b.type === "text" && /I proposed/.test(b.text ?? ""));
    expect(cardAt).toBeLessThan(prose);
  });

  it("gives an approved write its ledger entry back from the activity row, with Undo while the server allows it", () => {
    const messages = reopened(doneDetail());
    const rows: ChatActivityRow[] = [
      {
        id: "3LryNxUOqxGh6hVK5RQVTKVQg6M",
        at: 1794226330684027,
        target: { type: "alert", id: ALERT_ID, name: "ta_approvals_rca_update_target" },
        result: { state: "done" },
        undo: { available: true, until: 1794312844684027 },
        chat_id: "01a1c038-b326-7736-aa53-8351c1610de4",
      },
    ];
    const [entry, ...rest] = ledgerFromActivity(messages, rows);
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      id: "3LryNxUOqxGh6hVK5RQVTKVQg6M",
      approvalId: CARD_ID,
      turnId: "01a1c038-bd45-777a-8025-425b736fd044",
      op: "update",
      status: "done",
      undoable: true,
      resource: { type: "alert", id: ALERT_ID, name: "ta_approvals_rca_update_target" },
    });
  });

  it("offers no Undo once the server says the window closed, and matches no row from before the decision", () => {
    const messages = reopened(doneDetail());
    const late: ChatActivityRow = {
      id: "late",
      at: 1794226330684027,
      target: { type: "alert", id: ALERT_ID, name: "ta_approvals_rca_update_target" },
      result: { state: "done" },
      undo: { available: false, reason: "expired" },
    };
    const early: ChatActivityRow = { ...late, id: "early", at: 1794220000000000 };
    const entries = ledgerFromActivity(messages, [early, late]);
    expect(entries.map((e) => [e.id, e.undoable])).toEqual([["late", false]]);
  });

  it("writes no ledger entry for a skipped change, which wrote nothing", () => {
    const messages = reopened(readDetail());
    const row: ChatActivityRow = {
      id: "skip",
      at: 1794226330684027,
      target: { type: "alert", id: ALERT_ID },
      result: { state: "skipped" },
      undo: { available: false, reason: "changed_since" },
    };
    expect(ledgerFromActivity(messages, [row])).toEqual([]);
  });
});

const MULTI_ID = "apr_1e36dce0a948709edf81";

// A gathered pause of two alerts, approved "Always", where one alert was already muted: the real chat read and its ledger rows.
function readMulti(): { detail: ChatDetail; rows: ChatActivityRow[] } {
  const raw = readHistory("multi-target-approval");
  return { detail: parseChatDetail(raw.detail), rows: raw.activity };
}

describe("historyRecords: a multi-target record after a reload (P2-3, P3-2)", () => {
  it("puts the record after the gated calls, so it follows the proposal text", () => {
    const { detail } = readMulti();
    const blocks = decisionsAfterProposal(answerBlocks(detail));
    const proposal = blocks.findIndex((b) => b.type === "text" && /I proposed/.test(b.text ?? ""));
    const record = blocks.findIndex((b) => b.resolved?.id === MULTI_ID);
    expect(proposal).toBeGreaterThanOrEqual(0);
    expect(record).toBeGreaterThan(proposal);
    expect(blocks.filter((b) => b.approval?.id === MULTI_ID)).toHaveLength(1);
  });

  it("keeps the stored scope and partial outcome on the resolution", () => {
    const resolved = answerBlocks(readMulti().detail).find((b) => b.resolved?.id === MULTI_ID);
    expect(resolved?.resolved).toMatchObject({
      approved: true,
      outcome: "partial",
      scope: "always",
    });
  });

  it("gives each target its own ledger entry, verb and Undo, and each target row its result", () => {
    const { detail, rows } = readMulti();
    const messages = reopened(detail);
    const entries = ledgerFromActivity(messages, rows);
    expect(
      entries.map((e) => [e.resource.name, e.status, e.undoable, e.verb, e.approvalId]),
    ).toEqual([
      ["ta_approvals_rca_checkout_5xx", "done", true, "pause", MULTI_ID],
      ["ta_approvals_rca_update_target", "failed", false, "pause", MULTI_ID],
    ]);
    withTargetResults(messages, entries);
    const resolved = messages
      .flatMap((m) => m.contentBlocks ?? [])
      .find((b) => b.resolved?.id === MULTI_ID);
    expect(resolved?.resolved?.items).toEqual([
      {
        type: "alert",
        name: "ta_approvals_rca_checkout_5xx",
        id: "3Lrp9Mt5h7UGo5tNt6sEKkxWzRX",
        status: "done",
        ledgerId: "3Ls8LHD41Ey9cHB2aTMc11YXwMj",
        undoable: true,
      },
      {
        type: "alert",
        name: "ta_approvals_rca_update_target",
        id: "3LrpP3S4OgYZjmWhBm5Isxoi8vI",
        status: "failed",
        message: "The call answered 409",
        ledgerId: "3Ls8LLt87C7RmPWauAJz7d3KK5u",
      },
    ]);
  });
});

const GRANT_ID = "3LsFZCR8P0P3phihr81MOm7u4HX";

// A reopened chat whose pause ran under an Always grant: the real chat read and its `standing` ledger row.
function readStanding(done: boolean): { detail: ChatDetail; rows: ChatActivityRow[] } {
  const raw = readHistory("standing-grant-write");
  const row = raw.rows[0];
  // The live row was written while the grant was active and the alert already paused.
  row.approval.grant_id = GRANT_ID;
  if (done) {
    row.result = { state: "done" };
    row.undo = { available: true, until: row.at + 3_600_000_000 };
  }
  return { detail: parseChatDetail(raw.detail), rows: raw.rows };
}

describe("historyRecords: a write an Always grant let run, after a reload (P2-2)", () => {
  it("rebuilds the standing record after the gated step, with the grant to revoke and its ledger entry", () => {
    const { detail, rows } = readStanding(true);
    const messages = reopened(detail);
    const entries = withGrantedRecords(messages, rows);
    const blocks = messages.find((m) => m.role === "assistant")?.contentBlocks ?? [];
    const step = blocks.findIndex((b) => b.type === "tool_call" && b.tool === "MuteAlert");
    expect(blocks[step + 1]).toEqual({
      type: "approval_result",
      resolved: {
        id: `grant_${rows[0].id}`,
        approved: true,
        by: "grant",
        at: Math.floor(rows[0].at / 1000),
        grant: {
          id: GRANT_ID,
          tool: "MuteAlert",
          operation: "update",
          targets: [
            {
              type: "alert",
              name: "3LrpP6aNCNvoXFqPf6yNtzimvPx",
              id: "3LrpP6aNCNvoXFqPf6yNtzimvPx",
            },
          ],
        },
      },
    });
    expect(entries).toEqual([
      expect.objectContaining({
        id: rows[0].id,
        approvalId: `grant_${rows[0].id}`,
        tool: "MuteAlert",
        verb: "pause",
        status: "done",
        undoable: true,
      }),
    ]);
    expect(withGrantedRecords(messages, rows)).toEqual([]);
  });

  it("keeps a failed standing write failed and offers no Revoke once the grant is gone", () => {
    const { detail, rows } = readStanding(false);
    delete rows[0].approval!.grant_id;
    const messages = reopened(detail);
    withGrantedRecords(messages, rows);
    const resolved = messages
      .flatMap((m) => m.contentBlocks ?? [])
      .find((b) => b.resolved?.by === "grant")?.resolved;
    expect(resolved).toMatchObject({ outcome: "failed", detail: "The call answered 409" });
    expect(resolved?.grant?.id).toBeUndefined();
  });

  it("names the paused alert as the server stored it and keeps the grant's scope (P2-2 gaps 2, 3)", () => {
    const raw = readHistory("standing-grant-named");
    const messages = reopened(parseChatDetail(raw.detail));
    const [entry] = withGrantedRecords(messages, raw.rows);
    const resolved = messages
      .flatMap((m) => m.contentBlocks ?? [])
      .find((b) => b.resolved?.by === "grant")?.resolved;
    expect(resolved?.scope).toBe("always");
    expect(resolved?.grant?.targets).toEqual([
      { type: "alert", name: "ta_approvals_rca_update_target", id: "3LrpP3S4OgYZjmWhBm5Isxoi8vI" },
    ]);
    expect(entry.resource.name).toBe("ta_approvals_rca_update_target");

    raw.rows[0].approval.scope = "chat";
    const chatScoped = reopened(parseChatDetail(raw.detail));
    withGrantedRecords(chatScoped, raw.rows);
    const chatResolved = chatScoped
      .flatMap((m) => m.contentBlocks ?? [])
      .find((b) => b.resolved?.by === "grant")?.resolved;
    expect(chatResolved?.scope).toBe("chat");
  });

  it("adds no record for an approved or unrelated row", () => {
    const { detail, rows } = readStanding(true);
    const messages = reopened(detail);
    const approved = { ...rows[0], approval: { kind: "approved", by: "root@example.com" } };
    const otherTool = { ...rows[0], id: "x", tool: "UpdateDashboard" };
    expect(withGrantedRecords(messages, [approved, otherTool])).toEqual([]);
    expect(messages.flatMap((m) => m.contentBlocks ?? []).some((b) => b.resolved)).toBe(false);
  });
});

// The live stream of a pause an Always grant let run, and the ledger row it wrote, as the browser got them.
function liveGrantedWrite(): { messages: ChatMessage[]; rows: ChatActivityRow[]; frame: any } {
  const wire = readHistory("granted-write-live");
  const state: StreamState = {
    messages: [
      { role: "user", content: raw("Pause the alert"), turnId: "t1" },
      { role: "assistant", content: raw(""), contentBlocks: [] },
    ],
    activeToolCall: null,
    textSegment: "",
    streamingMsg: "",
    title: undefined,
    lastTraceId: null,
    ownerUnavailable: false,
    pendingConfirmation: null,
    messageComplete: false,
    halted: false,
  };
  const ctx = {
    isActive: false,
    phase: "live" as const,
    t: ((key: string) => key) as any,
    generateNavigation: () => null,
  };
  for (const data of wire.frames) {
    const parsed = parseFrame(JSON.stringify(data));
    reduce(state, parsed.type === "unknown" ? data : parsed, ctx);
  }
  const frame = wire.frames.find((f: any) => f.by === "grant");
  return { messages: state.messages, rows: wire.rows, frame };
}

describe("historyRecords: a write an Always grant let run, live (P2-2 gap 1)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("joins the live record to its ledger row by the approval id they share, so Undo shows", () => {
    const { messages, rows, frame } = liveGrantedWrite();
    expect(grantedLedger(messages, rows)).toEqual([
      expect.objectContaining({
        id: rows[0].id,
        approvalId: frame.id,
        turnId: "t1",
        tool: "MuteAlert",
        status: "done",
        undoable: true,
        resource: {
          type: "alert",
          name: "ta_approvals_rca_update_target",
          id: "3LrpP3S4OgYZjmWhBm5Isxoi8vI",
        },
      }),
    ]);
    const other = { ...rows[0], approval: { ...rows[0].approval!, id: "grant_other~00" } };
    expect(grantedLedger(messages, [other])).toEqual([]);
  });

  it("reads the chat's ledger once from just before the grant frame and adds the entry once", async () => {
    const { messages, rows, frame } = liveGrantedWrite();
    const session = { org: "default", messages, ledger: [] as any[] };
    const read = vi.spyOn(assistantService, "chatActivity").mockResolvedValue(rows);
    const ctx = { session: () => session } as unknown as HistoryCtx;
    await joinGrantedLedger("s1" as any, ctx);
    expect(read).toHaveBeenCalledWith("default", "s1", (frame.at - 60_000) * 1000);
    expect(session.ledger).toEqual([expect.objectContaining({ approvalId: frame.id })]);
    await joinGrantedLedger("s1" as any, ctx);
    expect(read).toHaveBeenCalledTimes(1);
    expect(session.ledger).toHaveLength(1);
  });
});

// A delete of two streams gathered into one card: the turn stored one request per target, the row holds the card.
describe("historyRecords: a gathered card past its deadline", () => {
  const target = (name: string) => ({ type: "stream", id: name, name: `${name} (logs)` });
  const part = (n: number, name: string) => ({
    type: "confirmation_required",
    tool: "o2_delete",
    kind: "delete",
    id: `call_${n}`,
    targets: [target(name)],
    args: { items: [{ resource_type: "stream", name: `${name} (logs)`, id: name }] },
    message: `Do you really want to delete the "${name} (logs)" stream?`,
  });
  const card = {
    ...part(0, "a"),
    id: "apr_g",
    targets: [target("a"), target("b")],
    args: { items: [] },
    message: "Do you really want to delete these 2 resources?",
    expires_at: 1_000,
  };
  const detail = parseChatDetail({
    session_id: "s1",
    pending_approval: true,
    turns: [
      {
        turn_id: "t1",
        user: { text: "delete my streams" },
        status: "completed",
        frames: [
          { type: "tool_call", tool: "delete", call_id: "call_0" },
          part(0, "a"),
          { type: "tool_call", tool: "delete", call_id: "call_1" },
          part(1, "b"),
          { type: "message_delta", content: "I proposed deleting both." },
          { type: "complete" },
        ],
      },
    ],
    approvals: [{ id: "apr_g", status: "pending", card, expires_at: 1_000_000 }],
  });

  it("shows the card once, as expired, never one unanswered row per target", () => {
    const messages = projectRecord(shownTurns(detail), "owner", {
      timezone: "UTC",
      scrubModels: false,
      approvals: detail.approvals,
      now: 2_000,
    });
    const cards = messages.flatMap((m) => m.contentBlocks ?? []).filter((b) => b.approval);
    expect(cards.map((b) => b.approval?.id)).toEqual(["apr_g"]);
    expect(cards[0].approval).toMatchObject({ recorded: { status: "expired" } });
    expect(cards[0].approval?.noDecision).toBeUndefined();
  });
});

// C-08: the server stamps a replayed delete request with its expiry, so a reload knows when it lapses.
describe("historyRecords: a replayed delete request with the server's expiry", () => {
  const cardOf = (expiresAt?: number) => {
    const detail = parseChatDetail({
      session_id: "s1",
      pending_approval: true,
      turns: [
        {
          turn_id: "t1",
          user: { text: "delete the alert" },
          status: "completed",
          frames: [
            { type: "tool_call", tool: "delete", call_id: "call_9" },
            {
              type: "confirmation_required",
              tool: "o2_delete",
              kind: "delete",
              id: "call_9",
              targets: [{ type: "alert", id: "a1", name: "A" }],
              args: { items: [{ resource_type: "alert", name: "A", id: "a1" }] },
              message: 'Do you really want to delete the "A" alert?',
              ...(expiresAt !== undefined && { expires_at: expiresAt }),
            },
            { type: "complete" },
          ],
        },
      ],
    });
    const messages = projectRecord(shownTurns(detail), "owner", {
      timezone: "UTC",
      scrubModels: false,
    });
    return messages.flatMap((m) => m.contentBlocks ?? []).find((b) => b.approval)?.approval;
  };

  it("keeps the frame's expiry on the card, in milliseconds", () => {
    expect(cardOf(1_800_000_600_000)).toMatchObject({ id: "call_9", expiresAt: 1_800_000_600_000 });
  });

  it("leaves a legacy request with no expiry unanswerable after a reload", () => {
    expect(cardOf(undefined)?.expiresAt).toBeUndefined();
  });
});

describe("historyRecords: an ended turn's pending row", () => {
  const now = 1_800_000_000_000;
  const detailOf = (expires_at: number) =>
    parseChatDetail({
      session_id: "s1",
      active_turn: false,
      pending_approval: true,
      turns: [{ turn_id: "t1", user: { text: "delete it" }, status: "completed", frames: [] }],
      approvals: [{ id: "apr_1", status: "pending", expires_at }],
    });

  it("reads an expiry of 0 as unknown, so the card still waits", () => {
    expect(cardEnding(detailOf(0), "t1", "apr_1", "delete", now)).toBeNull();
  });

  it("still expires a row past its own expiry", () => {
    expect(cardEnding(detailOf(now * 1000 - 1), "t1", "apr_1", "delete", now)).toBe("expired");
  });

  it("holds a card with no row only 30 s past its turn's end", () => {
    const ended = parseChatDetail({
      session_id: "s1",
      active_turn: false,
      pending_approval: false,
      last_turn_ended_at: now * 1000,
      turns: [{ turn_id: "t1", user: { text: "delete it" }, status: "completed", frames: [] }],
      approvals: [],
    });
    const hold = { expiresAt: now + 600_000, arrivedAt: now - 60_000 };
    expect(cardEnding(ended, "t1", "apr_1", "delete", now + 29_000, hold)).toBeNull();
    expect(cardEnding(ended, "t1", "apr_1", "delete", now + 30_000, hold)).toBe("withdrawn");
  });
});

describe("historyRecords: a single delete card keyed on the server's id (3873-1)", () => {
  const now = 1_800_000_000_000;
  const card = { id: "apr_x", callId: "c1" };
  const storedCard = { type: "confirmation_required", id: "apr_x", call_id: "c1" };
  const detailOf = (over: Record<string, unknown> = {}) =>
    parseChatDetail({
      session_id: "s1",
      active_turn: false,
      pending_approval: true,
      last_turn_ended_at: (now - 120_000) * 1000,
      turns: [{ turn_id: "t1", user: { text: "delete del-me" }, status: "completed", frames: [] }],
      approvals: [
        {
          id: "apr_x",
          status: "pending",
          expires_at: (now + 600_000) * 1000,
          user_extends_left: 2,
          card: storedCard,
        },
      ],
      ...over,
    });
  const hold = { expiresAt: now + 600_000, arrivedAt: now - 120_000 };

  it("stays live past the grace while its row waits, with the row's expiry", () => {
    expect(cardEnding(detailOf(), "t1", card, "delete", now, hold)).toBeNull();
    expect(serverCardOf(detailOf(), "t1", card, "delete", hold, now)).toEqual({
      ending: null,
      expires_at: now + 600_000,
      user_extends_left: 2,
    });
  });

  it("ends on a resolution frame that names the server's id", () => {
    const detail = detailOf({
      approvals: [],
      pending_approval: false,
      turns: [
        {
          turn_id: "t1",
          user: { text: "delete del-me" },
          status: "completed",
          frames: [{ type: "confirmation_resolved", id: "apr_x", approved: true, at: 1 }],
        },
      ],
    });
    expect(cardEnding(detail, "t1", card, "delete", now)).toBe("approved_elsewhere");
  });

  it("reads its call's result as an answer when no row or resolution is stored", () => {
    const detail = detailOf({
      approvals: [],
      active_turn: true,
      turns: [
        {
          turn_id: "t1",
          user: { text: "delete del-me" },
          status: "running",
          frames: [{ type: "tool_result", call_id: "c1", success: true }],
        },
      ],
    });
    expect(cardEnding(detail, "t1", card, "delete", now)).toBe("approved_elsewhere");
  });

  it("still finds the row for a card cached under its tool call", () => {
    expect(cardEnding(detailOf(), "t1", "c1", "delete", now, hold)).toBeNull();
    expect(serverCardOf(detailOf(), "t1", "c1", "delete", hold, now).expires_at).toBe(
      now + 600_000,
    );
    const denied = detailOf({
      approvals: [{ id: "apr_x", status: "denied", card: { ...storedCard } }],
    });
    expect(cardEnding(denied, "t1", "c1", "delete", now)).toBe("declined_elsewhere");
  });
});
