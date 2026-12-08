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

import { flushPromises } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nextTick, ref } from "vue";

import { queryClient } from "@/composables/query/queryClient";
import assistantService from "@/services/assistant";
import { computeUserOrgKey } from "@/utils/userOrgKey";

import { queryRunOf, runQueryApplier } from "./actions/appliers/query";
import * as storeModule from "./assistantStore";
import { legacyRelayArgs } from "./context/legacyPayloadToChips";
import { askOrigin, noteNavigation } from "./fullThreadRoute";
import { assistantStore, openAssistant, useAssistantCapability } from "./index";
import { openTabWithoutOpener } from "./uiHelpers";
import { pushRecall, readRecall } from "./prefs";
import { useAssistantRuns } from "./runs";
import { getAssistantRuntime, resetAssistantRuntimeForTests } from "./runtime";
import { RECONNECT_DELAYS_MS } from "./turnEngine";

vi.mock("@/aws-exports", () => ({ default: { isEnterprise: "true", isCloud: "false" } }));

vi.mock("@/services/assistant", () => ({
  default: {
    capabilities: vi.fn().mockResolvedValue(null),
    probeChatAccess: vi.fn().mockResolvedValue("no"),
    testCapabilities: vi.fn(),
    noteListTarget: vi.fn(() => false),
    appliedListVersion: vi.fn(() => 0),
    activeListValidFor: vi.fn(() => undefined),
    noteLiveFallback: vi.fn(),
  },
}));

const createStore = vi.spyOn(storeModule, "createAssistantStore");

const CONFIG = {
  aiEnabled: true,
  rbacEnabled: true,
  persistence: true,
  publicLinks: false,
  publicMaxExpiryDays: 30,
  rcaEnabled: false,
};

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetAssistantRuntimeForTests();
  queryClient.clear();
  sessionStorage.clear();
  localStorage.clear();
  vi.clearAllMocks();
});

const frame = (name: string) =>
  JSON.parse(readFileSync(join(__dirname, "__fixtures__", "frames", `${name}.json`), "utf8")).frame;

const context = (role: string, org = ref("org1")) => ({
  getOrg: () => ({ identifier: org.value, name: org.value }),
  getUser: () => ({ email: "dev@example.com", role }),
  getConfig: () => CONFIG,
  isOrgAdmin: () => undefined,
  router: {
    currentRoute: ref({ name: "logs", meta: {} }),
    push: vi.fn().mockResolvedValue(undefined),
  } as never,
});

describe("assistant runtime", () => {
  it("constructs nothing on import and builds once on first access", () => {
    expect(createStore).not.toHaveBeenCalled();
    expect(assistantStore.state.ready).toBe(false);
    expect(assistantStore.state.capability.gate).toBe("loading");
    void assistantStore.headerLight;
    expect(createStore).toHaveBeenCalledTimes(1);
  });

  it("builds one running-chats list and hands it to every reader", () => {
    const runtime = getAssistantRuntime();
    expect(useAssistantRuns()).toBe(runtime.runs);
    expect(runtime.runs.rows.value).toEqual([]);
  });

  it("resolves the gate from the wired getters and lets a door open", async () => {
    assistantStore.init(context("admin"));
    await flushPromises();
    await vi.waitFor(() => expect(assistantStore.state.ready).toBe(true));
    expect(useAssistantCapability().value).toMatchObject({
      gate: "available",
      canChat: "yes",
      source: "heuristic",
    });
    expect(assistantService.capabilities).toHaveBeenCalledWith("org1");
    expect(assistantService.probeChatAccess).not.toHaveBeenCalled();
    const result = await openAssistant({
      entryKind: "header_button",
      entryVerb: "ask",
      objectKind: "none",
      intent: "open",
    });
    expect(result).toMatchObject({ ok: true, container: "sidebar" });
    expect(assistantStore.state.shell.placement.kind).toBe("sidebar");
  });

  it("probes a viewer once after B-06 answers absent and locks on a 403", async () => {
    assistantStore.init(context("viewer"));
    await vi.waitFor(() => expect(assistantService.probeChatAccess).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(assistantStore.state.capability.gate).toBe("no_permission"));
    expect(assistantStore.state.capability.source).toBe("probe");
  });

  it("recomputes on an org switch with a new user+org key", async () => {
    const org = ref("org1");
    assistantStore.init(context("editor", org));
    await vi.waitFor(() => expect(assistantStore.state.ready).toBe(true));
    const first = assistantStore.state.userOrgKey;
    getAssistantRuntime().capability.noteForbidden();
    expect(assistantStore.state.capability.gate).toBe("no_permission");
    org.value = "org2";
    await vi.waitFor(() => expect(assistantStore.state.userOrgKey).not.toBe(first));
    await vi.waitFor(() => expect(assistantStore.state.capability.gate).toBe("available"));
  });

  it("keeps a chat on the identity's org while the store flips through default", async () => {
    const org = ref("acme");
    assistantStore.init(context("admin", org));
    await vi.waitFor(() => expect(assistantStore.state.ready).toBe(true));
    const acmeKey = assistantStore.state.userOrgKey;
    org.value = "default";
    const sid = assistantStore.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
      thread: "new",
    });
    expect(assistantStore.state.sessions[sid]).toMatchObject({ userOrgKey: acmeKey, org: "acme" });
    await vi.waitFor(() => expect(assistantStore.state.userOrgKey).not.toBe(acmeKey));
    expect(assistantStore.state.shell.activeSid).toBeNull();
    const next = assistantStore.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
      thread: "new",
    });
    expect(assistantStore.state.sessions[next].org).toBe("default");
  });

  it("stamps the telemetry envelope from the runtime", async () => {
    assistantStore.init(context("sre-oncall"));
    await vi.waitFor(() => expect(assistantStore.state.capability.gate).toBe("no_permission"));
    expect(assistantStore.state.ready).toBe(false);
    const getters = assistantStore.telemetryContext("abc123");
    expect(getters.getGate()).toBe(assistantStore.state.capability.gate);
    expect(getters.getRole()).toBe("custom");
    expect(getters.getOrg()).toBe("org1");
    expect(getters.getEdition()).toBe("ee");
    expect(getters.getRoute()).toBe("logs");
    expect(getters.getContainer()).toBe("home");
    expect(getters.uiVersion).toBe("abc123");
  });

  it("writes a debounced draft at once when the page is left", async () => {
    assistantStore.init(context("admin"));
    await vi.waitFor(() => expect(assistantStore.state.ready).toBe(true));
    const sid = assistantStore.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    assistantStore.setDraft(sid, { text: "half typed" });
    const key = `o2.assistant.draft:${assistantStore.state.userOrgKey}:${sid}`;
    expect(sessionStorage.getItem(key)).toBeNull();
    window.dispatchEvent(new Event("pagehide"));
    expect(sessionStorage.getItem(key)).toContain("half typed");
  });

  it.each([
    ["another page", [{ name: "incidentDetail", path: "/incidents/2" }]],
    ["the full view of another chat", [{ name: "home", path: "/", query: { thread: "other" } }]],
    [
      "another page and back",
      [
        { name: "incidentDetail", path: "/incidents/2" },
        { name: "incidentDetail", path: "/incidents/1" },
      ],
    ],
  ])(
    "drops an unsent Ask chip on leaving its page for %s, and refuses an Ask clicked before the leave",
    async (_, away) => {
      const route = ref<Record<string, unknown>>({ name: "incidentDetail", path: "/incidents/1" });
      // What the router's afterEach does on each navigation.
      const go = async (to: Record<string, unknown>) => {
        noteNavigation(to, route.value);
        route.value = to;
        await nextTick();
      };
      assistantStore.init({
        ...context("admin"),
        router: { currentRoute: route, push: vi.fn() } as never,
      });
      await vi.waitFor(() => expect(assistantStore.state.ready).toBe(true));
      const clicked = askOrigin(route.value);
      const ask = { query: "q", chipName: "Analysis · Run 3" };
      const result = await openAssistant(legacyRelayArgs(ask, false, clicked));
      const sid = result.ok ? result.sid : "";
      const row = legacyRelayArgs(JSON.stringify({ level: "error" }), false, clicked);
      assistantStore.addChip(sid, row.payload!.chips![0]);
      const kinds = () => assistantStore.state.sessions[sid].composer.chips.map((c) => c.kind);
      // The chat's own full view is the same chat carried along, not another page.
      await go({ name: "home", path: "/", query: { thread: sid } });
      expect(kinds()).toEqual(["report", "log_row"]);
      for (const to of away) await go(to);
      expect(kinds()).toEqual(["log_row"]);
      const late = {
        query: "q2",
        chipName: "Analysis · Run 2",
        agent: "sre",
        context: { incident_id: "1" },
      };
      const staged = await openAssistant(legacyRelayArgs(late, false, clicked));
      await nextTick();
      expect(staged).toEqual({ ok: false, reason: "page_left" });
      const sessions = Object.values(assistantStore.state.sessions);
      expect(sessions.flatMap((s) => s.composer.chips.map((c) => c.kind))).toEqual(["log_row"]);
      expect(sessions.map((s) => s.pinnedContext)).toEqual([undefined]);
      // Coming back and asking again at once stages it again, not the first click's answer.
      const askHere = () => openAssistant(legacyRelayArgs(ask, false, askOrigin(route.value)));
      const here = { name: "incidentDetail", path: "/incidents/1" };
      await go(here);
      await askHere();
      await go({ name: "alertList", path: "/alerts" });
      await go(here);
      const again = await askHere();
      const chips = assistantStore.state.sessions[again.ok ? again.sid : ""].composer.chips;
      expect(chips.map((c) => c.kind)).toContain("report");
    },
  );

  it("opens a tab the page cannot script back, and counts it as opened", () => {
    const opened = { opener: window as unknown };
    // window.open returns null whenever `noopener` is asked for, even though the tab opens.
    const open = vi.fn((_url: string, _target: string, features?: string) =>
      features?.includes("noopener") ? null : opened,
    );
    vi.stubGlobal("open", open);
    expect(openTabWithoutOpener("/web/logs")).toBe(true);
    expect(open).toHaveBeenCalledWith("/web/logs", "_blank");
    expect(opened.opener).toBeNull();
    open.mockReturnValueOnce(null);
    expect(openTabWithoutOpener("/web/logs")).toBe(false);
  });

  it("forgets a session's Run rows when the store drops the session", async () => {
    assistantStore.init(context("admin"));
    await vi.waitFor(() => expect(assistantStore.state.ready).toBe(true));
    const sid = assistantStore.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    const { store } = getAssistantRuntime();
    const env = {
      store: () => store,
      now: () => 1,
      search: async () => ({ hits: [{ a: 1 }], total: 1 }),
    };
    const query = { language: "sql" as const, text: "SELECT 1", org: "org1" };
    await runQueryApplier(sid, { kind: "run_query", query, blockId: "b1" }, env as never);
    expect(queryRunOf(sid, "b1")?.status).toBe("done");
    assistantStore.dropSession(sid);
    await flushPromises();
    expect(queryRunOf(sid, "b1")).toBeNull();
  });

  it("aborts a Run of the org the user just left", async () => {
    const org = ref("org1");
    assistantStore.init(context("admin", org));
    await vi.waitFor(() => expect(assistantStore.state.ready).toBe(true));
    const sid = assistantStore.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
    });
    const { store } = getAssistantRuntime();
    let aborted = false;
    const env = {
      store: () => store,
      now: () => 1,
      search: ({ signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          }),
        ),
    };
    const query = { language: "sql" as const, text: "SELECT 1", org: "org1" };
    const pending = runQueryApplier(sid, { kind: "run_query", query, blockId: "b1" }, env as never);
    org.value = "org2";
    await flushPromises();
    await pending;
    expect(aborted).toBe(true);
    expect(queryRunOf(sid, "b1")).toBeNull();
  });

  it("drops the recall of every org of the user on sign-out", async () => {
    assistantStore.init({ ...context("admin"), getOrganizations: () => ["org1", "org2"] });
    await vi.waitFor(() => expect(assistantStore.state.ready).toBe(true));
    const other = await computeUserOrgKey("dev@example.com", "org2");
    pushRecall(other, { text: "token=abc", chips: [], at: 1 });
    await assistantStore.onSignOut();
    expect(readRecall(other)).toEqual([]);
  });

  it("sends a turn end to end through the registered engine (WP-03 §5.9)", async () => {
    const frames = ["status", "title", "tool_call", "tool_result", "message_delta", "complete"].map(
      frame,
    );
    const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("");
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
      );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 0));
    assistantStore.init(context("admin"));
    await vi.waitFor(() => expect(assistantStore.state.ready).toBe(true));
    const sid = assistantStore.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
      thread: "new",
    });
    assistantStore.setDraft(sid, { text: "why?" });
    await expect(assistantStore.send(sid)).resolves.toEqual({ state: "done", saved: "server" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toMatch(/\/api\/org1\/ai\/chat_stream$/);
    expect(init.headers["x-o2-assistant-session-id"]).toBe(sid);
    expect(JSON.parse(init.body).messages).toEqual([{ role: "user", content: "why?" }]);
    const session = assistantStore.state.sessions[sid];
    expect(session.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(session.turnMeta.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(session.turnMeta.usage).toMatchObject({ tokensIn: 18342, tokensOut: 612 });
  });

  it("never routes on a navigation frame: the link waits for a click", async () => {
    const frames = ["status", "navigation_action", "message_delta", "complete"].map(frame);
    const body = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("");
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
        ),
    );
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 0));
    const ctx = context("admin");
    const router = ctx.router as unknown as Record<string, ReturnType<typeof vi.fn>>;
    router.resolve = vi.fn(() => ({ href: "/web/logs", meta: {}, query: {} }));
    assistantStore.init(ctx);
    await vi.waitFor(() => expect(assistantStore.state.ready).toBe(true));
    const sid = assistantStore.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
      thread: "new",
    });
    assistantStore.open({ kind: "sidebar" }, { sid, focus: "none" });
    assistantStore.setDraft(sid, { text: "show payments errors" });
    await expect(assistantStore.send(sid)).resolves.toMatchObject({ state: "done" });
    await flushPromises();
    expect(router.push).not.toHaveBeenCalled();
    const blocks = assistantStore.state.sessions[sid].messages[1].contentBlocks ?? [];
    expect(blocks.some((block) => block.type === "link")).toBe(true);
  });

  it("resumes a dropped stream of a saved chat from its last seq (HT-06)", async () => {
    const sse = (items: [number, unknown][]) =>
      new Response(items.map(([id, f]) => `id: ${id}\ndata: ${JSON.stringify(f)}\n\n`).join(""), {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        sse([
          [1, frame("status")],
          [2, frame("message_delta")],
        ]),
      )
      .mockResolvedValueOnce(
        sse([
          [2, frame("message_delta")],
          [3, frame("complete")],
        ]),
      );
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("requestAnimationFrame", (cb: () => void) => setTimeout(cb, 0));
    assistantStore.init(context("admin"));
    await vi.waitFor(() => expect(assistantStore.state.ready).toBe(true));
    vi.useFakeTimers();
    const sid = assistantStore.createSession({
      origin: { entryKind: "header_button", objectKind: "none", container: "sidebar" },
      thread: "new",
    });
    assistantStore.setDraft(sid, { text: "why?" });
    const sent = assistantStore.send(sid);
    await vi.waitFor(() =>
      expect(assistantStore.state.sessions[sid].turn.state).toBe("reconnecting"),
    );
    await vi.advanceTimersByTimeAsync(RECONNECT_DELAYS_MS[0]);
    await expect(sent).resolves.toMatchObject({ state: "done" });
    expect(String(fetchMock.mock.calls[1][0])).toMatch(/\/ai\/chats\/[^/]+\/turns\/[^/]+\/stream/);
    expect(fetchMock.mock.calls[1][1].headers["Last-Event-ID"]).toBe("2");
  });
});
