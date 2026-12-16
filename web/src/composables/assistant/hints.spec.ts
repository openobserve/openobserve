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

import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";

import type { AssistantHint } from "./assistantStore.types";
import {
  ORG_PING_PREFIX,
  USER_PING_PREFIX,
  computeUserHash,
  createHintChannel,
  toHint,
  type AssistantHintChannel,
} from "./hints";

const { track } = vi.hoisted(() => ({ track: vi.fn() }));

vi.mock("@/services/assistantAnalytics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/assistantAnalytics")>()),
  trackAssistant: track,
}));

const at = 1_760_000_000_000;

const started: AssistantHint = {
  v: 1,
  type: "turn_started",
  org: "org1",
  sid: "s1",
  turnId: "t1",
  origin: "chat",
  at,
};

const channels: AssistantHintChannel[] = [];

function channel(key: string): AssistantHintChannel {
  const made = createHintChannel(key);
  channels.push(made);
  return made;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

// Each field of every hint is an id, an enum, a flag or a time; text could carry a prompt.
type Primitive = string | number | boolean | null | undefined;
type FieldValues<T> = T extends unknown ? T[keyof T] : never;

afterEach(() => {
  channels.splice(0).forEach((made) => made.close());
  vi.unstubAllGlobals();
  track.mockClear();
  localStorage.clear();
});

describe("hint type", () => {
  it("carries only ids, enums, flags and timestamps", () => {
    expectTypeOf<FieldValues<AssistantHint>>().toExtend<Primitive>();
    expectTypeOf<Extract<AssistantHint, { type: "turn_started" }>["origin"]>().toEqualTypeOf<
      "chat" | "rca"
    >();
    expectTypeOf<AssistantHint["type"]>().not.toEqualTypeOf<"draft_changed">();
  });

  it("carries the multi-chat hints by id only", () => {
    const beat = { v: 1, type: "turn_heartbeat", org: "org1", sid: "s1", turnId: "t1", at };
    expect(toHint({ ...beat, title: "secret" })).toEqual(beat);
    expect(toHint({ ...beat, turnId: 3 })).toBeNull();
    const cleared = { v: 1, type: "runs_cleared", sid: "s1", at };
    expect(toHint({ ...cleared, title: "secret" })).toEqual(cleared);
    expect(toHint({ ...cleared, sid: 1 })).toBeNull();
  });

  it("rebuilds a received payload field by field and refuses anything else", () => {
    expect(toHint({ ...started, text: "my prompt" })).toEqual(started);
    expect(toHint({ ...started, org: { evil: true } })).toBeNull();
    expect(toHint({ ...started, v: 2 })).toBeNull();
    expect(toHint({ v: 1, type: "draft_changed", sid: "s1", at })).toBeNull();
    expect(toHint({ v: 1, type: "signed_out", at: "now" })).toBeNull();
    expect(
      toHint({ v: 1, type: "turn_ended", org: "o", sid: "s", turnId: "t", status: "x", at }),
    ).toBeNull();
    expect(toHint({ ...started, sid: "s".repeat(201) })).toBeNull();
    expect(toHint({ v: 1, type: "prefs_changed", key: "sidebar_width", at })).toEqual({
      v: 1,
      type: "prefs_changed",
      key: "sidebar_width",
      at,
    });
  });
});

describe("createHintChannel over BroadcastChannel", () => {
  it("delivers a hint to the other tab of the same user and org, and counts it", async () => {
    const a = channel("k1");
    const b = channel("k1");
    const seen = vi.fn();
    b.on("turn_started", seen);
    a.post(started);
    await settle();
    expect(seen).toHaveBeenCalledWith(started);
    expect(track).toHaveBeenCalledWith("ai_cross_tab_hint", { type: "turn_started" });
  });

  it("counts a heartbeat's repeats once per episode, and a new episode once the card resolves", async () => {
    const a = channel("k1");
    const b = channel("k1");
    const seen = vi.fn();
    b.on("approval_pending", seen);
    const pending = {
      v: 1 as const,
      type: "approval_pending" as const,
      sid: "s1",
      turnId: "t1",
      at,
    };
    a.post(pending);
    a.post(pending);
    a.post({ ...pending, sid: "s2" });
    await settle();
    expect(seen).toHaveBeenCalledTimes(3);
    const counted = () =>
      track.mock.calls.filter(
        ([name, props]) => name === "ai_cross_tab_hint" && props.type === "approval_pending",
      ).length;
    expect(counted()).toBe(2);
    a.post({ v: 1, type: "approval_resolved", sid: "s1", approved: true, at });
    a.post(pending);
    await settle();
    expect(counted()).toBe(3);
    // A holder that vanished never resolved its card; the chat's next card still counts.
    a.post({ ...pending, sid: "s2", turnId: "t9" });
    await settle();
    expect(counted()).toBe(4);
  });

  it("keeps a card's own expiry and drops a malformed one", () => {
    const pending = { v: 1, type: "approval_pending", sid: "s1", turnId: "t1", at };
    expect(toHint({ ...pending, expiresAt: at + 5 })).toEqual({ ...pending, expiresAt: at + 5 });
    expect(toHint({ ...pending, expiresAt: "soon" })).toEqual(pending);
  });

  it("takes a Stop asked from a tab waiting on a card, by session only", () => {
    expect(toHint({ v: 1, type: "approval_stop", sid: "s1", at })).toEqual({
      v: 1,
      type: "approval_stop",
      sid: "s1",
      at,
    });
    expect(toHint({ v: 1, type: "approval_stop", at })).toBeNull();
  });

  it("carries how an approve ended and a short reason, and still takes a hint without them", () => {
    const resolved = { v: 1, type: "approval_resolved", sid: "s1", approved: true, at };
    expect(toHint(resolved)).toEqual(resolved);
    expect(
      toHint({
        ...resolved,
        outcome: "approved",
        items: [{ key: "dash-id", status: "done", name: "Private name" }],
      }),
    ).toEqual({ ...resolved, outcome: "approved", items: [{ key: "dash-id", status: "done" }] });
    expect(toHint({ ...resolved, outcome: "failed", detail: "Alert not found" })).toEqual({
      ...resolved,
      outcome: "failed",
      detail: "Alert not found",
    });
    expect(toHint({ ...resolved, outcome: "exploded", detail: 7 })).toEqual(resolved);
    const long = toHint({ ...resolved, outcome: "failed", detail: "x".repeat(900) });
    expect(long && "detail" in long && long.detail?.length).toBe(200);
  });

  it("re-binds to the new user+org for receiving", async () => {
    const a = channel("k1");
    const b = channel("k1");
    const seen = vi.fn();
    b.on("share_changed", seen);
    b.rebind("k2");
    a.post({ v: 1, type: "share_changed", sid: "s1", at });
    await settle();
    expect(seen).not.toHaveBeenCalled();
    a.postFor("k2", { v: 1, type: "share_changed", sid: "s2", at });
    await settle();
    expect(seen).toHaveBeenCalledWith({ v: 1, type: "share_changed", sid: "s2", at });
  });

  it("carries signed_out and the turn mirrors on the user channel to every org's tabs", async () => {
    const a = channel("k1");
    const b = channel("k2");
    await a.bindUser("Ada@Example.com");
    await b.bindUser("ada@example.com");
    expect(a.userHash()).toBe(b.userHash());
    const out = vi.fn();
    const turns = vi.fn();
    b.on("signed_out", out);
    b.on("turn_started", turns);
    a.post({ v: 1, type: "signed_out", at });
    a.post(started);
    await settle();
    expect(out).toHaveBeenCalledTimes(1);
    expect(turns).toHaveBeenCalledWith(started);
  });

  it("carries live-sync coordination on the user channel only, uncounted, and live changes per org", async () => {
    const a = channel("k1");
    const sameOrg = channel("k1");
    const otherOrg = channel("k2");
    await Promise.all([a, sameOrg, otherOrg].map((c) => c.bindUser("ada@example.com")));
    const states = vi.fn();
    const orgStates = vi.fn();
    const changes = vi.fn();
    otherOrg.on("live_state", states);
    sameOrg.on("live_state", orgStates);
    otherOrg.on("live", changes);
    sameOrg.on("live", changes);
    const state = {
      v: 1,
      type: "live_state",
      org: "o1",
      mode: "live",
      reason: null,
      version: 3,
      at,
    } as const;
    a.post(state);
    a.postFor("k1", { v: 1, type: "live", org: "o1", version: 4, scope: "list", at });
    await settle();
    expect(states).toHaveBeenCalledWith(state);
    expect(orgStates).toHaveBeenCalledTimes(1);
    expect(changes).toHaveBeenCalledTimes(1);
    expect(track).not.toHaveBeenCalled();
  });
});

describe("live-sync hints", () => {
  it("rebuilds live hints field by field and refuses bad versions, scopes and reasons", () => {
    const live = { v: 1, type: "live", org: "o1", version: 7, sid: "s1", scope: "history", at };
    expect(toHint({ ...live, extra: "x" })).toEqual(live);
    expect(toHint({ ...live, version: -1 })).toBeNull();
    expect(toHint({ ...live, version: 1.5 })).toBeNull();
    expect(toHint({ ...live, scope: "everything" })).toBeNull();
    expect(toHint({ v: 1, type: "live_org", org: "o1", visible: "yes", at })).toBeNull();
    const state = { v: 1, type: "live_state", org: "o1", mode: "fallback", version: 2, at };
    expect(toHint({ ...state, reason: "h1" })).toEqual({ ...state, reason: "h1" });
    expect(toHint({ ...state, reason: "because" })).toBeNull();
    expect(toHint({ v: 1, type: "live_want", at })).toEqual({ v: 1, type: "live_want", at });
  });
});

describe("createHintChannel without BroadcastChannel", () => {
  it("writes a ping that is gone on the next tick and reads another tab's ping", async () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    const a = channel("k1");
    const seen = vi.fn();
    a.on("history_changed", seen);
    a.post({ v: 1, type: "history_changed", sid: "s1", op: "rename", at });
    const written = localStorage.getItem(`${ORG_PING_PREFIX}k1`);
    expect(JSON.parse(written ?? "{}")).toMatchObject({ type: "history_changed" });
    await settle();
    expect(localStorage.getItem(`${ORG_PING_PREFIX}k1`)).toBeNull();
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: `${ORG_PING_PREFIX}k1`,
        newValue: JSON.stringify({ v: 1, type: "history_changed", sid: "s9", op: "pin", at }),
      }),
    );
    expect(seen).toHaveBeenCalledWith({ v: 1, type: "history_changed", sid: "s9", op: "pin", at });
  });

  it("pings the user key for signed_out", async () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    const a = channel("k1");
    await a.bindUser("ada@example.com");
    const hash = await computeUserHash("ada@example.com");
    const set = vi.spyOn(Storage.prototype, "setItem");
    a.post({ v: 1, type: "signed_out", at });
    expect(set).toHaveBeenCalledWith(`${USER_PING_PREFIX}${hash}`, expect.any(String));
    expect(set).not.toHaveBeenCalledWith(`${ORG_PING_PREFIX}k1`, expect.any(String));
    set.mockRestore();
  });
});

describe("computeUserHash", () => {
  it("is 16 hex characters of the lowercased email's SHA-256", async () => {
    const hash = await computeUserHash(" ADA@example.com ");
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(hash).toBe(await computeUserHash("ada@example.com"));
  });
});
