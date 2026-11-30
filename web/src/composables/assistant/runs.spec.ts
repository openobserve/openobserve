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

import { QueryClient, QueryObserver } from "@tanstack/vue-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick, ref } from "vue";

import { fakeAssistant, hintBus } from "@/components/ai-assistant/__tests__/fakeAssistant";
import assistantService, { type ChatSummaryWire, type ChatsPage } from "@/services/assistant";
import { assistantActiveChatsQuery } from "@/services/assistant.queries";
import { assistantKeys } from "@/services/assistant.querykeys";
import { raw } from "@/types/i18n";

import type { AssistantSession, TurnState } from "./assistantStore.types";
import type { RemoteTurn } from "./lifecycle";
import {
  RUNS_CLEARED_PREFIX,
  UNSEEN_RUN_MS,
  activeReadPolls,
  createRuns,
  followsActiveChats,
  otherOrgRuns,
  readRunsCleared,
  runAgentKey,
  runsCounts,
  runsList,
  shownSids,
  useAssistantRuns,
  writeRunsCleared,
  type RunsDeps,
  type RunsInput,
} from "./runs";

const NOW = 10_000_000;
const KEY = "user:org1";

function session(sid: string, over: Record<string, unknown> = {}): AssistantSession {
  return {
    sid,
    org: "org1",
    userOrgKey: KEY,
    title: raw(`Chat ${sid}`),
    turn: { state: "idle" },
    turnMeta: { turnId: "t-" + sid, startedAt: NOW - 5_000, ownedByThisTab: true },
    unread: false,
    pendingApproval: null,
    record: { ephemeral: false },
    ...over,
  } as unknown as AssistantSession;
}

const answering = (sid: string, over: Record<string, unknown> = {}) =>
  session(sid, { turn: { state: "responding.writing" }, ...over });

async function settle() {
  for (let tick = 0; tick < 4; tick += 1) await nextTick();
}

function chat(sid: string, over: Partial<ChatSummaryWire> = {}): ChatSummaryWire {
  return { session_id: sid, title: `Server ${sid}`, updated_at: NOW * 1000, ...over } as never;
}

function input(over: Partial<RunsInput> = {}): RunsInput {
  return {
    sessions: [],
    chats: [],
    remote: [],
    cleared: {},
    org: "org1",
    userOrgKey: KEY,
    clientId: "me",
    now: NOW,
    ...over,
  };
}

describe("runsList", () => {
  it("orders needs you, answering, failed, ready, and newest first inside a group", () => {
    const rows = runsList(
      input({
        sessions: [
          session("ready", {
            unread: true,
            turn: { state: "done" },
            turnMeta: { endedAt: NOW - 1, startedAt: NOW - 9, ownedByThisTab: true },
          }),
          session("failed", {
            unread: true,
            turn: { state: "failed", error: {} } as TurnState,
            turnMeta: { endedAt: NOW - 1, ownedByThisTab: true },
          }),
          answering("old", {
            turnMeta: { startedAt: NOW - 100, ownedByThisTab: true, turnId: "a" },
          }),
          answering("new", {
            turnMeta: { startedAt: NOW - 10, ownedByThisTab: true, turnId: "b" },
          }),
          session("waits", {
            pendingApproval: { id: "c1", expiresAt: NOW + 1_000, userExtendsLeft: 4 },
          }),
        ],
      }),
    );
    expect(rows.map((row) => row.sid)).toEqual(["waits", "new", "old", "failed", "ready"]);
    expect(rows[0]).toMatchObject({
      status: "needsApproval",
      request: "c1",
      expiresAt: NOW + 1_000,
      extendsLeft: 4,
    });
  });

  it("lists one consent request once, however many chats wait on it", () => {
    const rows = runsList(
      input({
        sessions: [
          session("a", { turn: { state: "awaiting_consent" } }),
          session("b", { turn: { state: "awaiting_consent" } }),
          session("c", { turn: { state: "awaiting_consent" } }),
        ],
      }),
    );
    expect(rows.map((row) => row.sid)).toEqual(["a"]);
  });

  it("keeps out ephemeral chats and another account's sessions", () => {
    const rows = runsList(
      input({
        sessions: [
          answering("helper", { record: { ephemeral: true } }),
          answering("theirs", { userOrgKey: "user:org2" }),
        ],
      }),
    );
    expect(rows).toEqual([]);
  });

  it("claims another tab only on evidence: a fresh beat or another client id (PO B3)", () => {
    const follower = { turnMeta: { ownedByThisTab: false, startedAt: NOW - 1, turnId: "t" } };
    const noEvidence = runsList(input({ sessions: [answering("s", follower)] }));
    expect(noEvidence[0].status).toBe("reconnecting");
    const beat: RemoteTurn = { sid: "s", org: "org1", state: "working", beatAt: NOW - 4_999 };
    const live = runsList(input({ sessions: [answering("s", follower)], remote: [beat] }));
    expect(live[0].status).toBe("elsewhere");
    const old: RemoteTurn = { ...beat, beatAt: NOW - 5_000 };
    const stale = runsList(input({ sessions: [answering("s", follower)], remote: [old] }));
    expect(stale[0].status).toBe("reconnecting");
    const owned = runsList(
      input({
        sessions: [answering("s", follower)],
        chats: [chat("s", { active_turn: true, active_turn_client_id: "other" })],
      }),
    );
    expect(owned[0].status).toBe("elsewhere");
  });

  it("never claims a turn the server says this very client owns", () => {
    const rows = runsList(
      input({ chats: [chat("s", { active_turn: true, active_turn_client_id: "me" })] }),
    );
    expect(rows[0].status).toBe("reconnecting");
  });

  it("keeps an approval lapsed in the browser cache out of Needs You after a reload (C-08)", () => {
    const chats = [chat("waits", { pending_approval: true })];
    const cachedLapsedAt = (sid: string) => (sid === "waits" ? NOW : null);
    expect(runsList(input({ chats })).map((row) => row.group)).toEqual(["needs_you"]);
    expect(runsList(input({ chats, cachedLapsedAt }))).toEqual([]);
  });

  it("builds rows from the server for chats this tab never opened", () => {
    const rows = runsList(
      input({
        chats: [
          chat("waits", { pending_approval: true }),
          chat("runs", { active_turn: true, active_turn_id: "t9", agent_type: "sre" }),
        ],
      }),
    );
    expect(rows.map((row) => [row.sid, row.status])).toEqual([
      ["waits", "needsApproval"],
      ["runs", "reconnecting"],
    ]);
    expect(rows[1]).toMatchObject({ turnId: "t9", agent: "sre" });
  });

  it("claims a finished chat only when the server says it is unseen", () => {
    const finished = { last_turn_status: "completed", last_turn_ended_at: NOW * 1000 };
    const unknown = runsList(input({ chats: [chat("s", finished)] }));
    expect(unknown).toEqual([]);
    const unseen = runsList(input({ chats: [chat("s", { ...finished, seen: false })] }));
    expect(unseen[0]).toMatchObject({ status: "ready", group: "ready", stale: false });
    const failed = runsList(
      input({
        chats: [chat("s", { ...finished, seen: false, last_turn_status: "interrupted" })],
      }),
    );
    expect(failed[0]).toMatchObject({ status: "failed", group: "failed" });
    const open = runsList(
      input({ chats: [chat("s", { ...finished, seen: false })], sessions: [session("s")] }),
    );
    expect(open).toEqual([]);
  });

  it("marks a finished row stale after 30 minutes", () => {
    const at = NOW - UNSEEN_RUN_MS;
    const rows = runsList(
      input({
        chats: [
          chat("s", {
            seen: false,
            last_turn_status: "completed",
            last_turn_ended_at: at * 1000,
          }),
        ],
      }),
    );
    expect(rows[0].stale).toBe(true);
  });

  it("drops a cleared finished row, and lists it again once the chat finishes later", () => {
    const finished = (endedAt: number) =>
      session("s", {
        unread: true,
        turn: { state: "done" },
        turnMeta: { endedAt, ownedByThisTab: true },
      });
    expect(runsList(input({ sessions: [finished(NOW)], cleared: { s: NOW } }))).toEqual([]);
    const again = runsList(input({ sessions: [finished(NOW + 1)], cleared: { s: NOW } }));
    expect(again.map((row) => row.sid)).toEqual(["s"]);
  });

  it("hides helper chats the server lists", () => {
    const rows = runsList(
      input({ chats: [chat("s", { active_turn: true, agent_type: "generate_query" })] }),
    );
    expect(rows).toEqual([]);
  });
});

describe("otherOrgRuns", () => {
  it("lists another org's running sessions and remote turns, never this org's", () => {
    const rows = otherOrgRuns(
      input({
        sessions: [
          answering("mine"),
          answering("kept", { userOrgKey: "user:org2", org: "org2" }),
          session("idle", { userOrgKey: "user:org2", org: "org2" }),
        ],
        remote: [
          { sid: "r", org: "org3", state: "needs_you", beatAt: null },
          { sid: "here", org: "org1", state: "working", beatAt: null },
        ],
      }),
    );
    expect(rows.map((row) => [row.sid, row.org, row.status, row.otherOrg])).toEqual([
      ["kept", "org2", "working", true],
      ["r", "org3", "needsApproval", true],
    ]);
  });
});

describe("small helpers", () => {
  it("counts per signal", () => {
    const rows = runsList(
      input({
        sessions: [answering("a"), answering("b"), session("c", { pendingApproval: { id: "1" } })],
      }),
    );
    expect(runsCounts(rows)).toEqual({ needs: 1, answering: 2, failed: 0, ready: 0 });
  });

  it("counts a floating window that is open as visible, and a tray bar or a hidden shell as not", () => {
    const shell = (kind: string, windows: unknown = []) =>
      ({ shell: { placement: { kind }, activeSid: "a", windows } }) as never;
    expect(shownSids(shell("sidebar"))).toEqual(["a"]);
    expect(shownSids(shell("hidden"))).toEqual([]);
    expect(
      shownSids(
        shell("hidden", [
          { sid: "w", state: "open" },
          { sid: "t", state: "tray" },
        ]),
      ),
    ).toEqual(["w"]);
  });

  it("shows sre-rca as Investigator and never names an unknown agent", () => {
    expect(runAgentKey("sre-rca")).toBe("investigator");
    expect(runAgentKey("sre")).toBe("investigator");
    expect(runAgentKey("generate-query")).toBe("queryBuilder");
    expect(runAgentKey("o2-ai")).toBe("general");
    expect(runAgentKey(null)).toBe("general");
  });

  it("merges two tabs' clears and survives blocked storage", () => {
    localStorage.clear();
    writeRunsCleared(KEY, ["a"], 1);
    writeRunsCleared(KEY, ["b"], 2);
    expect(readRunsCleared(KEY)).toEqual({ a: 1, b: 2 });
    localStorage.setItem(`${RUNS_CLEARED_PREFIX}${KEY}`, "not json");
    expect(readRunsCleared(KEY)).toEqual({});
    expect(readRunsCleared(null)).toEqual({});
  });

  it("gives a usable empty list before the runtime exists", async () => {
    const runs = useAssistantRuns();
    expect(runs.rows.value).toEqual([]);
    expect(runs.cap.value).toBe(3);
    expect(runs.light()).toBeNull();
    await expect(runs.requestOpen()).resolves.toBeUndefined();
  });
});

describe("createRuns", () => {
  let dispose: () => void = () => undefined;

  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    dispose();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function setup(over: Partial<RunsDeps> = {}) {
    const fake = fakeAssistant();
    const hints = hintBus();
    const store = fake.store;
    let feed: (chats: ChatSummaryWire[]) => void = () => undefined;
    const remote = ref<RemoteTurn[]>([]);
    const deps = {
      store: () => store,
      hints,
      remote: () => remote.value,
      now: () => Date.now(),
      org: () => "default",
      clientId: () => "me",
      serverMode: () => true,
      watchActive: vi.fn((_org: string, onChats: (chats: ChatSummaryWire[]) => void) => {
        feed = onChats;
        return () => undefined;
      }),
      invalidateActive: vi.fn(),
      reveal: vi.fn(async () => undefined),
      focusCard: vi.fn(() => true),
      stopElsewhere: vi.fn(async () => undefined),
      approvalElsewhere: vi.fn(() => false),
      cachedLapsedAt: () => null,
      viewed: () => new Set(shownSids(store.state)),
      pageVisible: () => true,
      onSeen: vi.fn(),
      ...over,
    };
    const runs = createRuns(deps as RunsDeps);
    dispose = () => runs.dispose();
    const sid = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
      thread: "new",
    });
    return {
      store,
      hints,
      deps,
      runs,
      sid,
      remote,
      feed: (chats: ChatSummaryWire[]) => feed(chats),
    };
  }

  it("counts a chat waiting on an approval as running, and each decision once", async () => {
    const { store, runs, sid, feed } = setup();
    store.state.sessions[sid].pendingApproval = { id: "c1" } as never;
    feed([chat("other", { active_turn: true }), chat("far", { pending_approval: true })]);
    await nextTick();
    expect(runs.active.value).toBe(3);
    expect(runs.needsCount.value).toBe(2);
  });

  it("leaves out of the count a chat waiting on paid usage, which was never admitted", async () => {
    const { store, runs, sid } = setup();
    store.state.sessions[sid].turn = { state: "awaiting_consent" };
    await nextTick();
    expect(runs.active.value).toBe(0);
    expect(runs.needsCount.value).toBe(1);
  });

  it("lists as a decision only what no visible container shows", async () => {
    const { store, runs, sid } = setup();
    store.state.sessions[sid].pendingApproval = { id: "c1" } as never;
    await nextTick();
    expect(runs.decisions.value.map((row) => row.sid)).toEqual([sid]);
    store.state.shell.activeSid = sid;
    store.state.shell.placement = { kind: "sidebar" } as never;
    await nextTick();
    expect(runs.decisions.value).toEqual([]);
  });

  it("leads the decisions with the request ending first", async () => {
    const { store, runs, sid } = setup();
    const other = store.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
      detached: true,
    });
    store.state.sessions[sid].pendingApproval = { id: "c1", expiresAt: NOW + 90_000 } as never;
    store.state.sessions[other].pendingApproval = { id: "c2", expiresAt: NOW + 30_000 } as never;
    await nextTick();
    expect(runs.decisions.value.map((row) => row.sid)).toEqual([other, sid]);
  });

  it("stops following the active read when the org changes, and never in browser mode", async () => {
    const org = ref("default");
    const stop = vi.fn();
    const watchActive = vi.fn(() => stop);
    setup({ org: () => org.value, watchActive });
    expect(watchActive).toHaveBeenCalledTimes(1);
    org.value = "other";
    await nextTick();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(watchActive).toHaveBeenCalledTimes(2);
    dispose();
    const browserOnly = vi.fn(() => stop);
    setup({ serverMode: () => false, watchActive: browserOnly });
    expect(browserOnly).not.toHaveBeenCalled();
  });

  it("clears an opened row across tabs: the row leaves, and the hint carries only the id", async () => {
    const { hints, runs, feed, store } = setup();
    feed([chat("s", { seen: false, last_turn_status: "completed" })]);
    await nextTick();
    expect(runs.rows.value).toHaveLength(1);
    await runs.open(runs.rows.value[0]);
    await nextTick();
    expect(runs.rows.value).toEqual([]);
    expect(hints.post).toHaveBeenCalledWith({ v: 1, type: "runs_cleared", sid: "s", at: NOW });
    expect(readRunsCleared(store.state.userOrgKey)).toEqual({ s: NOW });
  });

  it("marks a chat seen on the server once a container shows it, so it never returns as ready", async () => {
    const seen = vi.spyOn(assistantService, "markChatSeen").mockResolvedValue(undefined);
    const { store, runs, feed, sid } = setup();
    feed([chat(sid, { seen: false, last_turn_status: "completed" })]);
    store.state.shell.activeSid = sid;
    store.state.shell.placement = { kind: "full" } as never;
    await nextTick();
    expect(seen).toHaveBeenCalledTimes(1);
    expect(seen).toHaveBeenCalledWith("default", sid);
    store.dropSession(sid, "cleared");
    await nextTick();
    expect(runs.rows.value).toEqual([]);
  });

  it("leaves a running or unshown chat unseen", async () => {
    const seen = vi.spyOn(assistantService, "markChatSeen").mockResolvedValue(undefined);
    const { store, feed, sid } = setup();
    feed([
      chat(sid, { seen: false, active_turn: true }),
      chat("far", { seen: false, last_turn_status: "completed" }),
    ]);
    store.state.shell.activeSid = sid;
    store.state.shell.placement = { kind: "sidebar" } as never;
    await nextTick();
    expect(seen).not.toHaveBeenCalled();
  });

  it("marks a finished turn seen once however often the list still says unseen, and again for the next turn", async () => {
    const seen = vi.spyOn(assistantService, "markChatSeen").mockResolvedValue(undefined);
    const { store, feed, sid } = setup();
    const done = { seen: false, last_turn_status: "completed", last_turn_ended_at: 1 };
    store.state.shell.activeSid = sid;
    store.state.shell.placement = { kind: "full" } as never;
    feed([chat(sid, done)]);
    await settle();
    for (let poll = 0; poll < 4; poll += 1) {
      feed([chat(sid, done)]);
      await settle();
    }
    expect(seen).toHaveBeenCalledTimes(1);
    feed([chat(sid, { ...done, last_turn_ended_at: 2 })]);
    await settle();
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it("does not retry a failed mark on the next polls of the same turn", async () => {
    const seen = vi.spyOn(assistantService, "markChatSeen").mockRejectedValue(new Error("500"));
    const { store, feed, sid, deps } = setup();
    const done = { seen: false, last_turn_status: "completed", last_turn_ended_at: 1 };
    store.state.shell.activeSid = sid;
    store.state.shell.placement = { kind: "full" } as never;
    feed([chat(sid, done)]);
    await settle();
    feed([chat(sid, done)]);
    await settle();
    expect(seen).toHaveBeenCalledTimes(1);
    expect(deps.onSeen).not.toHaveBeenCalled();
  });

  it("marks only a chat whose transcript is on screen in a visible page", async () => {
    const seen = vi.spyOn(assistantService, "markChatSeen").mockResolvedValue(undefined);
    const viewed = ref(new Set<string>());
    const visible = ref(false);
    const { store, feed, sid } = setup({
      viewed: () => viewed.value,
      pageVisible: () => visible.value,
    });
    store.state.shell.activeSid = sid;
    store.state.shell.placement = { kind: "sidebar" } as never;
    feed([chat(sid, { seen: false, last_turn_status: "completed" })]);
    await settle();
    viewed.value = new Set([sid]);
    await settle();
    expect(seen).not.toHaveBeenCalled();
    visible.value = true;
    await settle();
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("keeps a recorded mark over a poll that started before it, and updates the cached reads", async () => {
    vi.spyOn(assistantService, "markChatSeen").mockResolvedValue(undefined);
    const { store, runs, hints, feed, sid, deps } = setup();
    const done = { seen: false, last_turn_status: "completed", last_turn_ended_at: 1 };
    store.state.shell.activeSid = sid;
    store.state.shell.placement = { kind: "full" } as never;
    feed([chat(sid, done)]);
    await settle();
    expect(deps.onSeen).toHaveBeenCalledWith("default", sid);
    store.state.shell.placement = { kind: "hidden" } as never;
    store.dropSession(sid, "cleared");
    localStorage.clear();
    hints.fire({ type: "runs_cleared", sid });
    feed([chat(sid, done)]);
    await settle();
    expect(runs.rows.value).toEqual([]);
  });

  it("re-reads the cleared set when another tab clears", async () => {
    const { hints, runs, feed, store } = setup();
    feed([chat("s", { seen: false, last_turn_status: "completed" })]);
    await nextTick();
    writeRunsCleared(store.state.userOrgKey, ["s"], NOW);
    hints.fire({ type: "runs_cleared", sid: "s" });
    await nextTick();
    expect(runs.rows.value).toEqual([]);
  });

  it("stops by the route that fits who runs the turn", async () => {
    const cancel = vi.spyOn(assistantService, "cancelTurn").mockResolvedValue(undefined as never);
    const { store, runs, deps, feed, sid } = setup();
    const own = vi.spyOn(store, "stop").mockResolvedValue(undefined as never);
    store.state.sessions[sid].turn = { state: "responding.writing" };
    store.state.sessions[sid].turnMeta.ownedByThisTab = true;
    await nextTick();
    await runs.stop(runs.rows.value[0]);
    expect(own).toHaveBeenCalledWith(sid);
    feed([chat("far", { active_turn: true, active_turn_id: "t9" })]);
    await nextTick();
    const far = runs.rows.value.find((row) => row.sid === "far")!;
    await runs.stop(far);
    expect(cancel).toHaveBeenCalledWith("default", "far", "t9");
    expect(deps.invalidateActive).toHaveBeenCalledWith("default");
  });

  it("asks another tab to decline its card before the turn is cancelled", async () => {
    const stopElsewhere = vi.fn(async () => undefined);
    const { runs, feed } = setup({ stopElsewhere, approvalElsewhere: () => true });
    feed([chat("far", { active_turn: true, active_turn_id: "t9" })]);
    await nextTick();
    await runs.stop(runs.rows.value[0]);
    expect(stopElsewhere).toHaveBeenCalledWith("far");
  });

  it("opens a row, reveals the container, and lands on the card for Review", async () => {
    const { store, runs, deps, sid } = setup();
    const open = vi.spyOn(store, "openSession").mockResolvedValue(sid);
    store.state.sessions[sid].pendingApproval = { id: "c1" } as never;
    await nextTick();
    const opening = runs.open(runs.rows.value[0], { focus: "card" });
    await vi.advanceTimersByTimeAsync(10);
    await opening;
    expect(open).toHaveBeenCalledWith({ sid }, { focus: false });
    expect(deps.reveal).toHaveBeenCalledTimes(1);
    expect(deps.focusCard).toHaveBeenCalled();
  });

  it("holds a request for the list until a Runs button takes it", async () => {
    const { runs, deps } = setup();
    await runs.requestOpen();
    expect(deps.reveal).toHaveBeenCalledTimes(1);
    expect(runs.openRequested.value).toBe(true);
    runs.takeOpenRequest();
    expect(runs.openRequested.value).toBe(false);
  });

  it("takes the real cap from a refused send", async () => {
    const { store, runs, sid } = setup();
    expect(runs.cap.value).toBe(3);
    store.state.shell.activeSid = sid;
    store.state.sessions[sid].turn = {
      state: "refused",
      error: { code: "run_limit_member", limit: 7 },
    } as never;
    await nextTick();
    expect(runs.cap.value).toBe(7);
  });

  it("lights the header from chats no tab of this browser runs", async () => {
    const { runs, feed } = setup();
    feed([chat("far", { active_turn: true })]);
    await nextTick();
    expect(runs.light()).toEqual({ state: "working", sid: "far" });
    feed([chat("far", { active_turn: true }), chat("wait", { pending_approval: true })]);
    expect(runs.light()).toEqual({ state: "needs_you", sid: "wait" });
  });

  it("keeps a waiting chat lit after this tab reads it in idle, as the list keeps it under Needs you", async () => {
    const { runs, feed, store } = setup();
    feed([chat("far", { active_turn: true }), chat("wait", { pending_approval: true })]);
    await nextTick();
    store.adoptSession("wait", {
      origin: { entryKind: "thread_open", objectKind: "none", container: "sidebar" },
      title: null,
      titleSource: "generated",
      chatId: null,
      messages: [],
      record: { serverBacked: true },
    } as never);
    expect(store.state.sessions.wait.turnMeta.ownedByThisTab).toBe(true);
    expect(runs.rows.value.find((row) => row.sid === "wait")?.group).toBe("needs_you");
    expect(runs.light()).toEqual({ state: "needs_you", sid: "wait" });
  });
});

describe("activeReadPolls", () => {
  const idle = { open: false, sessions: [], remote: [], chats: [] };

  it("repeats only while something shows the list or a chat is live", () => {
    expect(activeReadPolls(idle)).toBe(false);
    expect(activeReadPolls({ ...idle, open: true })).toBe(true);
    expect(activeReadPolls({ ...idle, sessions: [answering("a")] })).toBe(true);
    expect(
      activeReadPolls({ ...idle, sessions: [session("w", { pendingApproval: { id: "c" } })] }),
    ).toBe(true);
    expect(activeReadPolls({ ...idle, remote: [{ sid: "r" } as RemoteTurn] })).toBe(true);
    expect(activeReadPolls({ ...idle, chats: [chat("s", { active_turn: true })] })).toBe(true);
    expect(activeReadPolls({ ...idle, chats: [chat("s", { pending_approval: true })] })).toBe(true);
  });

  it("lets an idle chat or an unseen finished one stop the polling", () => {
    expect(activeReadPolls({ ...idle, sessions: [session("i")] })).toBe(false);
    expect(activeReadPolls({ ...idle, chats: [chat("u", { seen: false })] })).toBe(false);
  });
});

describe("followsActiveChats", () => {
  it("reads the server list only where chats persist and the assistant is available", () => {
    expect(followsActiveChats({ persistence: true, gate: "available" })).toBe(true);
    expect(followsActiveChats({ persistence: false, gate: "available" })).toBe(false);
    for (const gate of ["loading", "not_entitled", "disabled", "unhealthy", "no_permission"])
      expect(followsActiveChats({ persistence: true, gate })).toBe(false);
  });
});

describe("createRuns active read requests", () => {
  const POLL_MS = 15_000;
  let client: QueryClient;
  let dispose: () => void = () => undefined;
  let served: ChatSummaryWire[] = [];

  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    client = new QueryClient();
    served = [];
    vi.spyOn(assistantService, "listActiveChats").mockImplementation(async () => ({
      chats: served,
    }));
  });

  afterEach(() => {
    dispose();
    client.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function setup() {
    const fake = fakeAssistant();
    const store = fake.store;
    store.state.shell.placement = { kind: "hidden" } as never;
    const deps = {
      store: () => store,
      hints: hintBus(),
      remote: () => [],
      now: () => Date.now(),
      org: () => "default",
      clientId: () => "me",
      serverMode: () => true,
      watchActive: (
        org: string,
        onChats: (chats: ChatSummaryWire[]) => void,
        poll: boolean,
        fresh?: boolean,
      ) => {
        const options = assistantActiveChatsQuery(org, poll);
        const read = fresh ? { ...options, refetchOnMount: "always" as const } : options;
        const observer = new QueryObserver(client, read as never);
        return observer.subscribe((result) => {
          if (result.data) onChats((result.data as ChatsPage).chats);
        });
      },
      invalidateActive: (org: string) =>
        void client.invalidateQueries({ queryKey: assistantKeys.activeChats(org) }),
      reveal: vi.fn(async () => undefined),
      focusCard: vi.fn(() => true),
      stopElsewhere: vi.fn(async () => undefined),
      approvalElsewhere: vi.fn(() => false),
      cachedLapsedAt: () => null,
      viewed: () => new Set(shownSids(store.state)),
      pageVisible: () => true,
      onSeen: vi.fn(),
    };
    const runs = createRuns(deps as RunsDeps);
    dispose = () => runs.dispose();
    return { store, runs };
  }

  const calls = () => vi.mocked(assistantService.listActiveChats).mock.calls.length;

  it("reads once in five idle minutes with the panel closed and nothing in progress", async () => {
    setup();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls()).toBeLessThanOrEqual(1);
  });

  it("keeps a running chat moving: it polls while the server lists one, and stops after", async () => {
    served = [chat("far", { active_turn: true })];
    const { runs } = setup();
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(runs.rows.value.map((row) => row.sid)).toContain("far");
    await vi.advanceTimersByTimeAsync(4 * POLL_MS);
    const whileRunning = calls();
    expect(whileRunning).toBeGreaterThanOrEqual(4);
    served = [];
    await vi.advanceTimersByTimeAsync(POLL_MS);
    await settle();
    expect(runs.rows.value.map((row) => row.sid)).not.toContain("far");
    const settled = calls();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls()).toBe(settled);
  });

  it("shows a turn started elsewhere as soon as the panel opens, and polls while it is open", async () => {
    const { store, runs } = setup();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    const idleCalls = calls();
    served = [chat("elsewhere", { active_turn: true, active_turn_client_id: "tab2" })];
    store.state.shell.placement = { kind: "sidebar" } as never;
    await settle();
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(calls()).toBe(idleCalls + 1);
    expect(runs.rows.value.map((row) => row.sid)).toContain("elsewhere");
    served = [];
    await vi.advanceTimersByTimeAsync(3 * POLL_MS);
    expect(calls()).toBeGreaterThanOrEqual(idleCalls + 4);
  });

  it("re-reads when the threads bar opens and polls until it is released", async () => {
    const { runs } = setup();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    const idleCalls = calls();
    const release = runs.follow();
    await settle();
    await vi.advanceTimersByTimeAsync(2 * POLL_MS);
    expect(calls()).toBeGreaterThanOrEqual(idleCalls + 3);
    release();
    await settle();
    const released = calls();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(calls()).toBe(released);
  });
});
