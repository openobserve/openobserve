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

import { beforeEach, describe, expect, it, vi } from "vitest";

import assistant, {
  CAPABILITIES_NOT_ENTITLED,
  parseAiUsage,
  parseChatDetail,
  PROBE_TIMEOUT_MS,
} from "./assistant";
import http from "./http";

vi.mock("./http", () => ({ default: vi.fn() }));

const managed = { silentForbidden: true, silentAuthzUnavailable: true, assistantManaged: true };

const httpError = (status?: number) =>
  Object.assign(new Error("request failed"), status ? { response: { status } } : {});

describe("assistant service", () => {
  let api: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    api = {
      get: vi.fn().mockResolvedValue({ data: { can_chat: true } }),
      post: vi.fn().mockResolvedValue({ data: { ok: true, duration_ms: 12 } }),
      delete: vi.fn().mockResolvedValue({ data: {} }),
    };
    (http as any).mockReturnValue(api);
  });

  it("reads B-06 capabilities as an assistant-managed request", async () => {
    await expect(assistant.capabilities("org 1")).resolves.toEqual({ can_chat: true });
    expect(api.get).toHaveBeenCalledWith("/api/org%201/ai/capabilities", managed);
  });

  it("reads usage as a validated, assistant-managed request and null where it is not served", async () => {
    api.get.mockResolvedValue({
      data: { mode: "free", credits_used: 412, credits_limit: 1000, credits_remaining: 588 },
    });
    await expect(assistant.usage("org1")).resolves.toEqual({
      mode: "free",
      credits_used: 412,
      credits_limit: 1000,
    });
    expect(api.get).toHaveBeenCalledWith("/api/org1/ai/usage", managed);
    api.get.mockRejectedValue(httpError(404));
    await expect(assistant.usage("org1")).resolves.toBeNull();
  });

  it("rejects a usage body it cannot trust and keeps only a valid renewal date", () => {
    expect(parseAiUsage({ mode: "free", credits_used: "412", credits_limit: 1000 })).toBeNull();
    expect(parseAiUsage({ mode: "gratis", credits_used: 1, credits_limit: 2 })).toBeNull();
    expect(parseAiUsage(JSON.parse('{"__proto__":{"mode":"free"},"credits_used":1}'))).toBeNull();
    expect(parseAiUsage({ mode: "free", credits_used: 1e300, credits_limit: 2 })).toBeNull();
    expect(
      parseAiUsage({ mode: "free", credits_used: 1, credits_limit: 2, resets_at: "not a date" }),
    ).toEqual({ mode: "free", credits_used: 1, credits_limit: 2 });
    expect(
      parseAiUsage({
        mode: "free",
        credits_used: 1,
        credits_limit: 2,
        resets_at: "2026-11-01T00:00:00Z",
      }),
    ).toEqual({ mode: "free", credits_used: 1, credits_limit: 2, resetsAt: Date.UTC(2026, 10, 1) });
  });

  it("answers null when the backend predates B-06 (404)", async () => {
    api.get.mockRejectedValue(httpError(404));
    await expect(assistant.capabilities("org1")).resolves.toBeNull();
  });

  it("rethrows any other capabilities failure", async () => {
    const failure = httpError(500);
    api.get.mockRejectedValue(failure);
    await expect(assistant.capabilities("org1")).rejects.toBe(failure);
  });

  it("reads a 403 with code 40001 as a license without the assistant", async () => {
    api.get.mockRejectedValue(
      Object.assign(httpError(), {
        response: { status: 403, data: { code: 40001, error_detail: "ai_assistant" } },
      }),
    );
    const answer = await assistant.capabilities("org1");
    expect(answer).toEqual(CAPABILITIES_NOT_ENTITLED);
    expect(answer).toEqual({ gate: "not_entitled", can_chat: false });
    expect(answer).not.toBe(CAPABILITIES_NOT_ENTITLED);
  });

  it("rethrows a 403 without the license code, and one with another code", async () => {
    const plain = httpError(403);
    api.get.mockRejectedValueOnce(plain);
    await expect(assistant.capabilities("org1")).rejects.toBe(plain);
    const other = Object.assign(httpError(), {
      response: { status: 403, data: { code: 20003 } },
    });
    api.get.mockRejectedValueOnce(other);
    await expect(assistant.capabilities("org1")).rejects.toBe(other);
  });

  it("posts the capabilities test with the managed flags", async () => {
    await expect(assistant.testCapabilities("org1")).resolves.toEqual({
      ok: true,
      duration_ms: 12,
    });
    expect(api.post).toHaveBeenCalledWith("/api/org1/ai/capabilities/test", {}, managed);
  });

  it("probes with a fresh UUIDv7 cancel, an empty body and a 5 s timeout", async () => {
    await assistant.probeChatAccess("org1");
    await assistant.probeChatAccess("org1");
    const [first, second] = api.post.mock.calls;
    expect(first[0]).toMatch(
      /^\/api\/org1\/ai\/chats\/[0-9a-f-]{8}-[0-9a-f]{4}-7[0-9a-f-]+\/cancel$/,
    );
    expect(first[0]).not.toBe(second[0]);
    expect(first[1]).toEqual({});
    expect(first[2]).toEqual({ ...managed, timeout: PROBE_TIMEOUT_MS });
  });

  it("reads a 403 as no access", async () => {
    api.post.mockRejectedValue(httpError(403));
    await expect(assistant.probeChatAccess("org1")).resolves.toBe("no");
  });

  it.each([404, 400, 500, 502])(
    "reads %s as access (authorization let it through)",
    async (status) => {
      api.post.mockRejectedValue(httpError(status));
      await expect(assistant.probeChatAccess("org1")).resolves.toBe("yes");
    },
  );

  it("reads a 200 as access", async () => {
    await expect(assistant.probeChatAccess("org1")).resolves.toBe("yes");
  });

  it("stays unknown on a network error, a timeout or a 401", async () => {
    api.post.mockRejectedValueOnce(httpError());
    await expect(assistant.probeChatAccess("org1")).resolves.toBe("unknown");
    api.post.mockRejectedValueOnce(Object.assign(new Error("timeout"), { code: "ECONNABORTED" }));
    await expect(assistant.probeChatAccess("org1")).resolves.toBe("unknown");
    api.post.mockRejectedValueOnce(httpError(401));
    await expect(assistant.probeChatAccess("org1")).resolves.toBe("unknown");
  });

  it("stays unknown on a 503 from an unavailable authorization service", async () => {
    api.post.mockRejectedValueOnce(
      Object.assign(new Error("request failed"), {
        response: {
          status: 503,
          headers: { "x-o2-authz": "unavailable" },
          data: { error_code: "authz_unavailable" },
        },
      }),
    );
    await expect(assistant.probeChatAccess("org1")).resolves.toBe("unknown");
  });

  it("cancels a turn with keepalive and a JSON body carrying turn_id (constraint 15)", async () => {
    await assistant.cancelTurn("org 1", "sid/1", "turn-1");
    expect(api.post).toHaveBeenCalledWith(
      "/api/org%201/ai/chats/sid%2F1/cancel",
      { turn_id: "turn-1" },
      {
        ...managed,
        adapter: "fetch",
        fetchOptions: { keepalive: true },
        headers: { "x-o2-assistant-session-id": "sid/1" },
      },
    );
  });

  it("cancels without turn_id when the caller does not know the running turn", async () => {
    await assistant.cancelTurn("org1", "s", null);
    expect(api.post).toHaveBeenCalledWith("/api/org1/ai/chats/s/cancel", {}, expect.anything());
  });

  it("rejects when the cancel fails, so the caller can report it unconfirmed", async () => {
    api.post.mockRejectedValue(httpError(503));
    await expect(assistant.cancelTurn("org1", "s", "t")).rejects.toBeDefined();
  });

  it("posts a decision on the originating session, bounded in time, and returns the result", async () => {
    api.post.mockResolvedValue({ data: { deleted: 1, count: 1, total: 1, results: [] } });
    await expect(
      assistant.confirm("org1", "sid-1", { approved: true, scope: "once" }),
    ).resolves.toEqual({
      deleted: 1,
      count: 1,
      total: 1,
      results: [],
    });
    expect(api.post).toHaveBeenCalledWith(
      "/api/org1/ai/confirm/sid-1",
      { approved: true, scope: "once" },
      { ...managed, adapter: "fetch", fetchOptions: { keepalive: true }, timeout: 65_000 },
    );
  });
});

describe("listActiveChats", () => {
  it("asks for the active state and keeps the fields the list reads", async () => {
    const get = vi.fn(async () => ({
      data: {
        chats: [
          {
            session_id: "s1",
            title: "t",
            updated_at: 1,
            last_turn_status: "completed",
            last_turn_ended_at: 2,
            seen: false,
            active_turn_client_id: "c1",
          },
        ],
      },
    }));
    (http as any).mockReturnValue({ get });
    const page = await assistant.listActiveChats("org 1");
    expect(get).toHaveBeenCalledWith(
      "/api/org%201/ai/chats",
      expect.objectContaining({ params: expect.objectContaining({ state: "active" }) }),
    );
    expect(page.chats[0]).toMatchObject({
      last_turn_status: "completed",
      last_turn_ended_at: 2,
      seen: false,
      active_turn_client_id: "c1",
    });
  });
});

describe("list versions", () => {
  const tag = (version: number) => `W/"v${version}-o0123456789abcdef"`;
  const page = (version: number, chats: unknown[]) => ({
    status: 200,
    headers: { etag: tag(version) },
    data: { chats, valid_for_ms: 60_000 },
  });

  it("revalidates the active list while its answer is valid and returns the cached page on 304", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const get = vi
      .fn()
      .mockResolvedValueOnce(page(4, [{ session_id: "s1", active_turn: true }]))
      .mockResolvedValueOnce({ status: 304, headers: { etag: tag(4) }, data: "" })
      .mockResolvedValueOnce(page(5, []));
    (http as any).mockReturnValue({ get });
    const first = await assistant.listActiveChats("versions");
    expect(get.mock.calls[0][1].params.min_v).toBeUndefined();
    expect(get.mock.calls[0][1].headers).toBeUndefined();

    const again = await assistant.listActiveChats("versions");
    expect(get.mock.calls[1][1].params.min_v).toBe("4");
    expect(get.mock.calls[1][1].headers).toEqual({ "If-None-Match": tag(4) });
    expect(get.mock.calls[1][1].validateStatus(304)).toBe(true);
    expect(again).toBe(first);

    clock.mockReturnValue(61_001);
    const fresh = await assistant.listActiveChats("versions");
    expect(get.mock.calls[2][1].headers).toBeUndefined();
    expect(fresh.chats).toEqual([]);
  });

  it("asks for a version past its last read after a hint, and the history's first page once", async () => {
    const get = vi.fn(async (_url: string, config: { params: Record<string, string> }) => {
      if (config.params.pinned === "true") return { data: { chats: [] } };
      return config.params.min_v
        ? { status: 200, headers: { etag: `W/"v7"` }, data: { chats: [] } }
        : { status: 200, headers: {}, data: { chats: [] } };
    });
    (http as any).mockReturnValue({ get });
    const reads = () => get.mock.calls.filter(([, config]) => config.params.pinned !== "true");

    await assistant.listChats("hinted");
    expect(reads()[0][1].params.min_v).toBeUndefined();
    assistant.noteListChange("hinted", true);
    await assistant.listChats("hinted");
    expect(reads()[1][1].params.min_v).toBe("1");
    await assistant.listChats("hinted");
    expect(reads()[2][1].params.min_v).toBeUndefined();
    await assistant.listActiveChats("hinted");
    expect(reads()[3][1].params.min_v).toBe("7");
    assistant.noteListChange("hinted");
    await assistant.listActiveChats("hinted");
    expect(reads()[4][1].params.min_v).toBe("8");
  });

  it("asks for a version the server announced until a read returns it, and names why it polls", async () => {
    const get = vi.fn(async (_url: string, _config: { params: Record<string, string> }) =>
      page(3, []),
    );
    (http as any).mockReturnValue({ get });
    await assistant.listActiveChats("announced");
    expect(assistant.appliedListVersion("announced")).toBe(3);
    expect(assistant.noteListTarget("announced", 2)).toBe(false);
    expect(assistant.noteListTarget("announced", 9)).toBe(true);

    assistant.noteLiveFallback("announced", "no_hello");
    await assistant.listActiveChats("announced");
    expect(get.mock.calls[1][1].params).toMatchObject({ min_v: "9", lr: "no_hello" });

    assistant.noteLiveFallback("announced", null);
    get.mockResolvedValueOnce(page(12, []));
    await assistant.listActiveChats("announced");
    expect(get.mock.calls[2][1].params.min_v).toBe("9");
    expect(get.mock.calls[2][1].params.lr).toBeUndefined();
    await assistant.listActiveChats("announced");
    expect(get.mock.calls[3][1].params.min_v).toBe("12");
  });

  const paged = (version: number, validForMs: number, next?: string) => ({
    status: 200,
    headers: { etag: tag(version) },
    data: {
      chats: [{ session_id: `s${version}-${validForMs}`, active_turn: true }],
      valid_for_ms: validForMs,
      ...(next && { next_cursor: next }),
    },
  });

  it("stops revalidating once the shortest-lived page of the active list lapses", async () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const get = vi
      .fn()
      .mockResolvedValueOnce(paged(4, 3_600_000, "c2"))
      .mockResolvedValueOnce(paged(4, 30_000))
      .mockResolvedValue(paged(5, 60_000));
    (http as any).mockReturnValue({ get });
    await assistant.listActiveChats("paged");
    expect(assistant.activeListValidFor("paged")).toBe(30_000);
    clock.mockReturnValue(31_001);
    await assistant.listActiveChats("paged");
    expect(get.mock.calls[2][1].headers).toBeUndefined();
    clock.mockRestore();
  });

  it("never revalidates an active list whose pages carry different versions", async () => {
    vi.spyOn(performance, "now").mockReturnValue(1_000);
    const get = vi
      .fn()
      .mockResolvedValueOnce(paged(4, 60_000, "c2"))
      .mockResolvedValueOnce(paged(5, 60_000))
      .mockResolvedValue(paged(5, 60_000));
    (http as any).mockReturnValue({ get });
    await assistant.listActiveChats("mixed");
    await assistant.listActiveChats("mixed");
    expect(get.mock.calls[2][1].headers).toBeUndefined();
    expect(get.mock.calls[2][1].params.min_v).toBe("5");
  });

  it("keeps a hint that arrives during a hinted read, and floors the pinned read too", async () => {
    let hintMidRead = true;
    const get = vi.fn(async (_url: string, config: { params: Record<string, string> }) => {
      if (config.params.pinned === "true") return { data: { chats: [] } };
      if (config.params.min_v && hintMidRead) {
        hintMidRead = false;
        assistant.noteListChange("overlap", true);
      }
      return { status: 200, headers: { etag: `W/"v3"` }, data: { chats: [] } };
    });
    (http as any).mockReturnValue({ get });
    const calls = (pinned: boolean) =>
      get.mock.calls.filter(([, config]) => (config.params.pinned === "true") === pinned);

    await assistant.listChats("overlap");
    assistant.noteListChange("overlap", true);
    await assistant.listChats("overlap");
    expect(calls(false)[1][1].params.min_v).toBe("4");
    expect(calls(true)[1][1].params.min_v).toBe("4");
    await assistant.listChats("overlap");
    expect(calls(false)[2][1].params.min_v).toBe("4");
    expect(calls(true)[2][1].params.min_v).toBe("4");
  });
});

describe("listChats pinned", () => {
  it("adds every pinned chat older than the first page, once, from one read (TA4-02)", async () => {
    const get = vi.fn(async (_url: string, config: { params: Record<string, string> }) =>
      config.params.pinned === "true"
        ? {
            data: {
              chats: [
                { session_id: "s1", pinned: true },
                { session_id: "old", pinned: true },
              ],
            },
          }
        : { data: { chats: [{ session_id: "s1", pinned: true }, { session_id: "s2" }] } },
    );
    (http as any).mockReturnValue({ get });
    const page = await assistant.listChats("o");
    expect(page.chats.map((chat) => chat.session_id)).toEqual(["s1", "s2", "old"]);
    expect(get).toHaveBeenCalledTimes(2);
    expect(get.mock.calls[1][1].params).toMatchObject({ pinned: "true", limit: "200" });
    const later = await assistant.listChats("o", { cursor: "c1" });
    expect(later.chats.map((chat) => chat.session_id)).toEqual(["s1", "s2"]);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("reads at most 10 pinned pages, following each cursor the server sets", async () => {
    const get = vi.fn(async (_url: string, config: { params: Record<string, string> }) => {
      if (config.params.pinned !== "true") return { data: { chats: [] } };
      const n = Number(config.params.cursor ?? 0);
      return {
        data: { chats: [{ session_id: `p${n}`, pinned: true }], next_cursor: String(n + 1) },
      };
    });
    (http as any).mockReturnValue({ get });
    const page = await assistant.listChats("capped");
    expect(page.chats).toHaveLength(10);
    expect(get).toHaveBeenCalledTimes(11);
  });

  it("follows the pinned pages while the server sets a cursor", async () => {
    const full = Array.from({ length: 200 }, (_, n) => ({ session_id: `p${n}`, pinned: true }));
    const get = vi.fn(async (_url: string, config: { params: Record<string, string> }) => {
      if (config.params.pinned !== "true") return { data: { chats: [] } };
      return config.params.cursor
        ? { data: { chats: [{ session_id: "last", pinned: true }] } }
        : { data: { chats: full, next_cursor: "p1" } };
    });
    (http as any).mockReturnValue({ get });
    const page = await assistant.listChats("full");
    expect(page.chats).toHaveLength(201);
    expect(page.chats.at(-1)?.session_id).toBe("last");
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("keeps the page when the pinned read fails, and the pinned rows of a server that ignores `pinned`", async () => {
    vi.useFakeTimers();
    try {
      const page = { data: { chats: [{ session_id: "s1" }, { session_id: "p", pinned: true }] } };
      const failing = vi.fn(async (_url: string, config: { params: Record<string, string> }) => {
        if (config.params.pinned === "true") throw new Error("down");
        return page;
      });
      (http as any).mockReturnValue({ get: failing });
      expect((await assistant.listChats("o1")).chats.map((c) => c.session_id)).toEqual(["s1", "p"]);
      const ignoring = vi.fn(async () => page);
      (http as any).mockReturnValue({ get: ignoring });
      expect((await assistant.listChats("o2")).chats.map((c) => c.session_id)).toEqual(["s1", "p"]);
      expect(ignoring).toHaveBeenCalledTimes(2);
      await assistant.listChats("o2");
      expect(ignoring).toHaveBeenCalledTimes(3);
      // An upgraded node is asked again a while later.
      vi.advanceTimersByTime(5 * 60_000 + 1);
      await assistant.listChats("o2");
      expect(ignoring).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("listActiveChats pages", () => {
  const live = (session_id: string) => ({ session_id, active_turn: true });

  it("follows every cursor, through an empty page, to a chat past the first page", async () => {
    const get = vi
      .fn()
      .mockResolvedValueOnce({ data: { chats: [live("s1")], next_cursor: "c1" } })
      .mockResolvedValueOnce({ data: { chats: [], next_cursor: "c2" } })
      .mockResolvedValueOnce({ data: { chats: [live("s3")] } });
    (http as any).mockReturnValue({ get });
    const page = await assistant.listActiveChats("o");
    expect(page.chats.map((chat) => chat.session_id)).toEqual(["s1", "s3"]);
    expect(get.mock.calls.map(([, config]) => config.params.cursor)).toEqual([
      undefined,
      "c1",
      "c2",
    ]);
  });

  it("stops after the plain first page of a server that ignores `state`", async () => {
    const get = vi.fn(async () => ({
      data: { chats: [{ session_id: "s1" }], next_cursor: "c1" },
    }));
    (http as any).mockReturnValue({ get });
    await assistant.listActiveChats("o");
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("reaches a live chat behind more than 2000 recently touched rows", async () => {
    const pages = 25;
    const get = vi.fn(async (_url: string, config: { params: { cursor?: string } }) => {
      const page = Number(config.params.cursor ?? 0) + 1;
      return page === pages
        ? { data: { chats: [live("late")] } }
        : { data: { chats: [], next_cursor: String(page) } };
    });
    (http as any).mockReturnValue({ get });
    const page = await assistant.listActiveChats("o");
    expect(page.chats.map((chat) => chat.session_id)).toEqual(["late"]);
    expect(get).toHaveBeenCalledTimes(pages);
  });

  it("stops at a cursor it has already followed", async () => {
    const get = vi.fn(async () => ({ data: { chats: [], next_cursor: "c" } }));
    (http as any).mockReturnValue({ get });
    await assistant.listActiveChats("o");
    expect(get).toHaveBeenCalledTimes(2);
  });
});

describe("undo", () => {
  it("posts the activity row's id to the route the server has", async () => {
    const post = vi.fn(async () => ({ data: { id: "u1" } }));
    (http as any).mockReturnValue({ post });
    await expect(assistant.undo("o", "a b")).resolves.toEqual({ id: "u1" });
    expect(post.mock.calls[0][0]).toBe("/api/o/ai/activity/a%20b/undo");
  });
});

describe("answerFeedback", () => {
  it("posts the vote with the chat's session header and answers whether it was stored", async () => {
    const post = vi.fn(async () => ({ data: { stored: true, ok: true } }));
    (http as any).mockReturnValue({ post });
    const body = {
      rating: "down" as const,
      feedback_type: "thumbs_down" as const,
      comment: "wrong_data",
      turn_id: "t-1",
      session_id: "s-1",
    };
    await expect(assistant.answerFeedback("org 1", body)).resolves.toEqual({
      stored: true,
      ok: true,
    });
    expect(post).toHaveBeenCalledWith("/api/org%201/ai/feedback", body, {
      ...managed,
      headers: { "x-o2-assistant-session-id": "s-1" },
    });
  });
});

describe("parseChatDetail feedback", () => {
  const turns = (feedback: unknown) =>
    parseChatDetail({ session_id: "s1", turns: [{ turn_id: "t1", frames: [], feedback }] }).turns;

  it("keeps the reader's vote on a stored turn and drops one it cannot read", () => {
    expect(turns({ rating: "down", comment: "too_slow", by: "a@b", at: 5 })?.[0].feedback).toEqual({
      rating: "down",
      comment: "too_slow",
    });
    expect(turns({ rating: "meh" })?.[0].feedback).toBeUndefined();
    expect(turns(undefined)?.[0].feedback).toBeUndefined();
  });
});

describe("parseChatDetail approvals", () => {
  const detail = (approvals: unknown) => parseChatDetail({ session_id: "s1", approvals });

  it("carries the server's expiry and user budget, and drops a malformed one", () => {
    const parsed = detail([
      { id: "a", status: "pending", expires_at: 5, user_extends_left: 9 },
      { id: "b", status: "pending", expires_at: "soon", user_extends_left: null },
    ]);
    expect(parsed.approvals).toEqual([
      { id: "a", status: "pending", expires_at: 5, user_extends_left: 9 },
      { id: "b", status: "pending" },
    ]);
  });

  it("reads each approval row's id, status and decision time", () => {
    const parsed = detail([
      {
        id: "apr_1",
        status: "approved",
        scope: "once",
        card: { type: "confirmation_required" },
        resolved: { type: "confirmation_resolved", approved: true, at: 1_700_000_000_000, by: "u" },
        expires_at: 1,
      },
      { id: "apr_2", status: "expired", resolved: null },
      { id: "apr_3", status: "denied", resolved: { at: 0 } },
    ]);
    expect(parsed.approvals).toEqual([
      { id: "apr_1", status: "approved", at: 1_700_000_000_000, expires_at: 1 },
      { id: "apr_2", status: "expired" },
      { id: "apr_3", status: "denied" },
    ]);
  });

  it("reads a row the chat withdrew or that ran out of time as such, never as declined", () => {
    const parsed = detail([
      { id: "apr_w", status: "denied", resolved: { approved: false, withdrawn: true, at: 5 } },
      { id: "apr_e", status: "denied", resolved: { approved: false, expired: true } },
      { id: "apr_d", status: "denied", resolved: { approved: false, withdrawn: "yes" } },
      { id: "apr_a", status: "approved", resolved: { approved: true, withdrawn: true, at: 7 } },
    ]);
    expect(parsed.approvals).toEqual([
      { id: "apr_w", status: "withdrawn", at: 5 },
      { id: "apr_e", status: "expired" },
      { id: "apr_d", status: "denied" },
      { id: "apr_a", status: "approved", at: 7 },
    ]);
  });

  it("skips a malformed row, bounds the list and leaves the field off when absent", () => {
    expect(detail([{ id: "apr_1", status: "maybe" }, { status: "denied" }]).approvals).toEqual([]);
    const many = Array.from({ length: 900 }, (_, i) => ({ id: `apr_${i}`, status: "pending" }));
    expect(detail(many).approvals).toHaveLength(500);
    expect(parseChatDetail({ session_id: "s1" })).not.toHaveProperty("approvals");
  });
});

describe("parseChatDetail branched_from (C1)", () => {
  it("keeps a branch's source, nulls it on any other chat and on a malformed value", () => {
    const source = { session_id: "src-1", turn_id: "t2", title: "Checkout failures" };
    expect(parseChatDetail({ session_id: "s1", branched_from: source }).branched_from).toEqual(
      source,
    );
    expect(parseChatDetail({ session_id: "s1", branched_from: null }).branched_from).toBeNull();
    expect(parseChatDetail({ session_id: "s1", branched_from: { turn_id: 3 } }).branched_from).toBe(
      null,
    );
    expect(
      parseChatDetail({ session_id: "s1", branched_from: { ...source, title: "x".repeat(300) } })
        .branched_from?.title,
    ).toHaveLength(200);
  });
});
