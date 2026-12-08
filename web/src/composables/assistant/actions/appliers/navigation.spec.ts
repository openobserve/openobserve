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

import { describe, expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";

import appStore from "@/stores";
import { armHomeReturn, decodeHomeReturn } from "@/composables/goto/homeReturn";
import { listPageOf } from "@/utils/assistant/walkthroughRoutes";
import { b64DecodeUnicode } from "@/utils/formatters";
import { decodeAssistantSet } from "../../chatHelpers";
import { timeWindowOf } from "../../context/contextChips";
import { pageContext } from "../../context/pageContext";
import { makeEnv } from "../__tests__/actionEnv";
import { buildNavigationRoute } from "../../navigationRoutes";
import { explorerApplier, navigationApplier } from "./navigation";

const lastQuery = (push: { mock: { calls: unknown[][] } }) =>
  (push.mock.calls[0][0] as { query: Record<string, string> }).query;

describe("navigation applier", () => {
  it("pushes only the allowlisted route, with the session's org set last", async () => {
    const { env, sid, router } = makeEnv();
    const result = await navigationApplier(
      sid,
      {
        kind: "navigate",
        target: { name: "viewDashboard", query: { dashboard: "d1", org_identifier: "evil" } },
        label: "x" as any,
      },
      env,
    );
    expect(result).toEqual({ ok: true, detail: { newTab: false } });
    expect(router.push).toHaveBeenCalledWith({
      name: "viewDashboard",
      params: {},
      query: { dashboard: "d1", org_identifier: "org1" },
    });
  });

  it.each([
    "StreamList",
    "ListAlerts",
    "ListDashboards",
    "ListIncidents",
    "ListPipelines",
    "listFunctions",
  ])("opens the list page a walkthrough %s step links to", async (tool) => {
    const { env, sid, router } = makeEnv();
    const page = listPageOf(tool, "org1");
    expect(page).not.toBeNull();
    const result = await navigationApplier(
      sid,
      { kind: "navigate", target: page!.route, label: "x" as any },
      env,
    );
    expect(result).toEqual({ ok: true, detail: { newTab: false } });
    expect(router.push).toHaveBeenCalledWith(expect.objectContaining({ name: page!.route.name }));
  });

  it("refuses a route off the allowlist before the router sees it", async () => {
    const { env, sid, router } = makeEnv();
    const result = await navigationApplier(
      sid,
      { kind: "navigate", target: { name: "logout" }, label: "x" as any },
      env,
    );
    expect(result).toEqual({ ok: false, reason: "failed" });
    expect(router.push).not.toHaveBeenCalled();
  });

  it("re-mints the nonce of an explorer target at the click", async () => {
    const { env, sid, router } = makeEnv();
    await navigationApplier(
      sid,
      {
        kind: "navigate",
        target: { name: "logs", query: { type: "ai_chat_query", t: "" } },
        label: "x" as any,
      },
      env,
    );
    expect(router.push.mock.calls[0][0]).toMatchObject({ query: { t: "2000000" } });
  });

  it("mints a nonce for a service link, so an open Traces page re-applies it", async () => {
    const { env, sid, router } = makeEnv();
    await navigationApplier(
      sid,
      {
        kind: "navigate",
        target: { name: "traces", query: { tab: "services-catalog", service: "checkout" } },
        label: "x" as any,
      },
      env,
    );
    expect(router.push.mock.calls[0][0]).toMatchObject({
      name: "traces",
      query: { tab: "services-catalog", service: "checkout", t: "2000000" },
    });
  });

  it("reports a declined leave guard so the card records blocked_unsaved", async () => {
    const { env, sid } = makeEnv();
    const guarded = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/logs", name: "logs", component: { render: () => null } }],
    });
    guarded.beforeEach(() => false);
    env.router = () => guarded;
    const result = await navigationApplier(
      sid,
      { kind: "navigate", target: { name: "logs" }, label: "x" as any },
      env,
    );
    expect(result).toEqual({ ok: false, reason: "guard_declined" });
    expect(env.store().state.sessions[sid].composer.timeOverride).toBeNull();
  });

  it("keeps the chat's window when its own link moves the page to the link's range", async () => {
    const { env, sid, store } = makeEnv();
    const now = 1_794_395_430_000;
    pageContext.value = {
      currentPage: "logs",
      timeRange: {
        type: "relative",
        relativeTimePeriod: "15m",
        startTime: (now - 900_000) * 1000,
        endTime: now * 1000,
      },
    };
    await navigationApplier(
      sid,
      {
        kind: "navigate",
        target: { name: "traceDetails", query: { trace_id: "3b44ad2e78a81d70dfc27f77457be8b8" } },
        label: "x" as any,
      },
      env,
    );
    const linked = {
      currentPage: "traceDetails",
      timeRange: {
        type: "relative",
        relativeTimePeriod: "1m",
        startTime: (now - 60_000) * 1000,
        endTime: now * 1000,
      },
    };
    const override = store.state.sessions[sid].composer.timeOverride;
    expect(timeWindowOf(linked, override, now)).toMatchObject({ period: "15m", source: "custom" });
    pageContext.value = null;
  });

  it("leaves a window the user picked as it is", async () => {
    const { env, sid, store } = makeEnv();
    store.setTimeOverride(sid, { from: 1, to: 2 });
    await navigationApplier(
      sid,
      {
        kind: "navigate",
        target: { name: "logs", query: { type: "ai_chat_query" } },
        label: "x" as any,
      },
      env,
    );
    expect(store.state.sessions[sid].composer.timeOverride).toEqual({ from: 1, to: 2 });
  });

  it("opens a new tab from a docked container, never a push", async () => {
    const { env, sid, router, store } = makeEnv();
    store.state.shell.placement = { kind: "docked", hostId: "alert_query" };
    const result = await navigationApplier(
      sid,
      { kind: "navigate", target: { name: "logs" }, label: "x" as any },
      env,
    );
    expect(result).toEqual({ ok: true, detail: { newTab: true } });
    expect(router.push).not.toHaveBeenCalled();
    expect(env.openTab).toHaveBeenCalledWith("/web/logs");
  });

  it("opens a new tab when a mounted host has unsaved changes", async () => {
    const { env, sid, router } = makeEnv();
    (env.hosts as { mounted: unknown }).mounted = { value: ["alert_query"] };
    vi.mocked(env.hosts.get).mockReturnValue({ isDirty: () => true } as never);
    const result = await navigationApplier(
      sid,
      { kind: "navigate", target: { name: "logs" }, label: "x" as any },
      env,
    );
    expect(result).toEqual({ ok: true, detail: { newTab: true } });
    expect(router.push).not.toHaveBeenCalled();
  });

  it.each([
    ["home", { home_tab: "ai", org_identifier: "org1" }],
    ["ingestion", { org_identifier: "org1" }],
  ])("opens %s, which link cards may now name", async (name, query) => {
    const { env, sid, router } = makeEnv();
    const result = await navigationApplier(
      sid,
      { kind: "navigate", target: { name, query: {} }, label: "x" as any },
      env,
    );
    expect(result).toEqual({ ok: true, detail: { newTab: false } });
    expect(router.push).toHaveBeenCalledWith({ name, params: {}, query });
  });

  it("adds home_return only for a session an Investigate armed, before org_identifier", async () => {
    const plain = makeEnv();
    await navigationApplier(
      plain.sid,
      { kind: "navigate", target: { name: "alertList", query: {} }, label: "x" as any },
      plain.env,
    );
    expect(lastQuery(plain.router.push)).not.toHaveProperty("home_return");
    const armed = makeEnv();
    armHomeReturn(armed.sid, { row: "service:checkout-api", period: "1h" });
    await navigationApplier(
      armed.sid,
      {
        kind: "navigate",
        target: { name: "alertList", query: { folder: "p" } },
        label: "x" as any,
      },
      armed.env,
    );
    const query = lastQuery(armed.router.push);
    expect(decodeHomeReturn(query.home_return)).toEqual({
      row: "service:checkout-api",
      period: "1h",
    });
    expect(Object.keys(query)).toEqual(["folder", "home_return", "org_identifier"]);
  });

  it("puts home_return on the new-tab href too", async () => {
    const { env, sid, router, store } = makeEnv();
    armHomeReturn(sid, { row: "incident:i1" });
    store.state.shell.placement = { kind: "docked", hostId: "alert_query" };
    await navigationApplier(
      sid,
      { kind: "navigate", target: { name: "incidentList", query: {} }, label: "x" as any },
      env,
    );
    const resolved = router.resolve.mock.lastCall![0] as unknown as {
      query: Record<string, string>;
    };
    expect(decodeHomeReturn(resolved.query.home_return)).toEqual({ row: "incident:i1" });
    expect(Object.keys(resolved.query).at(-1)).toBe("org_identifier");
    expect(env.openTab).toHaveBeenCalled();
  });

  it("opens Back to Home on the armed row and range, in Home's own keys", async () => {
    const { env, sid, router } = makeEnv();
    armHomeReturn(sid, { row: "service:checkout-api", from: 100, to: 200 });
    await navigationApplier(
      sid,
      { kind: "navigate", target: { name: "home", query: {} }, label: "x" as any },
      env,
    );
    expect(lastQuery(router.push)).toEqual({
      home_tab: "ai",
      row: "service:checkout-api",
      from: "100",
      to: "200",
      org_identifier: "org1",
    });
  });

  it("stamps assistant_set on a Traces target with the fields the link set", async () => {
    const { env, sid, router } = makeEnv();
    await navigationApplier(
      sid,
      {
        kind: "navigate",
        target: {
          name: "traces",
          query: {
            org_identifier: "evil",
            type: "ai_chat_query",
            t: "",
            stream: "default",
            query: "cT0x",
            from: "1",
            to: "2",
          },
        },
        label: "x" as any,
      },
      env,
    );
    const query = lastQuery(router.push);
    expect([...decodeAssistantSet(query.assistant_set)]).toEqual(["query", "stream", "time"]);
    expect(Object.keys(query).at(-1)).toBe("org_identifier");
    expect(query.org_identifier).toBe("org1");
  });

  it("names only the fields present, and never stamps another route", async () => {
    const traces = makeEnv();
    await navigationApplier(
      traces.sid,
      {
        kind: "navigate",
        target: { name: "traces", query: { tab: "services-catalog", stream: "default" } },
        label: "x" as any,
      },
      traces.env,
    );
    expect(lastQuery(traces.router.push).assistant_set).toBe("stream");
    const periodOnly = makeEnv();
    await navigationApplier(
      periodOnly.sid,
      { kind: "navigate", target: { name: "traces", query: { period: "15m" } }, label: "x" as any },
      periodOnly.env,
    );
    expect(lastQuery(periodOnly.router.push).assistant_set).toBe("time");
    const bare = makeEnv();
    await navigationApplier(
      bare.sid,
      {
        kind: "navigate",
        target: { name: "traces", query: { tab: "service-graph" } },
        label: "x" as any,
      },
      bare.env,
    );
    expect(lastQuery(bare.router.push)).not.toHaveProperty("assistant_set");
    const logs = makeEnv();
    await navigationApplier(
      logs.sid,
      {
        kind: "navigate",
        target: { name: "logs", query: { stream: "default", period: "15m" } },
        label: "x" as any,
      },
      logs.env,
    );
    expect(lastQuery(logs.router.push)).not.toHaveProperty("assistant_set");
  });

  it("never pushes on a frame's arrival: only this click navigates", () => {
    const { router } = makeEnv();
    expect(router.push).not.toHaveBeenCalled();
  });

  describe("license lock", () => {
    const withFeatures = (features: Record<string, string>) => {
      const ctx = makeEnv();
      appStore.state.zoConfig = { ...appStore.state.zoConfig, features };
      // The real routes carry the page's license key in `meta`, as the app router tags them.
      ctx.router.resolve.mockImplementation(((to: { name: string; query?: any }) => ({
        href: `/web/${to.name}`,
        query: to.query,
        meta:
          to.name === "logs"
            ? { licenseFeatureFromStreamType: true }
            : { licenseFeature: to.name === "metrics" ? "metrics" : "dashboards" },
      })) as any);
      return ctx;
    };
    const dashboardOpen = {
      kind: "navigate" as const,
      target: { name: "viewDashboard", query: { dashboard: "d1" } },
      label: "x" as any,
    };

    it("refuses a click on a page the license leaves out, in this tab or a new one", async () => {
      const { env, sid, router } = withFeatures({ dashboards: "locked" });
      expect(await navigationApplier(sid, dashboardOpen, env)).toEqual({
        ok: false,
        reason: "gated",
      });
      expect(await navigationApplier(sid, { ...dashboardOpen, newTab: true }, env)).toEqual({
        ok: false,
        reason: "gated",
      });
      expect(router.push).not.toHaveBeenCalled();
      expect(env.openTab).not.toHaveBeenCalled();
    });

    it("opens a page the license includes", async () => {
      const { env, sid, router } = withFeatures({ dashboards: "enabled" });
      expect(await navigationApplier(sid, dashboardOpen, env)).toMatchObject({ ok: true });
      expect(router.push).toHaveBeenCalled();
    });

    it("refuses a click on a page whose second license key is locked", async () => {
      const { env, sid, router } = withFeatures({ ai_assistant: "locked" });
      router.resolve.mockImplementation(((to: { name: string }) => ({
        href: `/web/${to.name}`,
        meta: { licenseFeature: "ai_toolsets", alsoLicenseFeature: "ai_assistant" },
      })) as any);
      expect(await navigationApplier(sid, dashboardOpen, env)).toEqual({
        ok: false,
        reason: "gated",
      });
      expect(router.push).not.toHaveBeenCalled();
    });

    it("never opens a locked explorer, by the stream type it opens", async () => {
      const { env, sid, router } = withFeatures({ metrics: "locked" });
      const link = (streamType: string) =>
        buildNavigationRoute(
          { resource_type: streamType, action: "load_query", target: { stream: "s" } },
          "org1",
        )!;
      const open = (streamType: string) =>
        navigationApplier(
          sid,
          { kind: "navigate", target: link(streamType).route, newTab: false, label: "x" as any },
          env,
        );
      expect(await open("metrics")).toEqual({ ok: false, reason: "gated" });
      expect(router.push).not.toHaveBeenCalled();
      expect(await open("logs")).toMatchObject({ ok: true });
      expect(router.push).toHaveBeenCalledTimes(1);
    });
  });
});

describe("explorer applier", () => {
  // Session ids are deterministic and home_return arming is module state, so use ids no earlier test armed.
  const freshEnv = () => {
    let n = 0;
    return makeEnv({
      deps: { uuid: () => `0190f3a0-0000-7000-8000-e${String((n += 1)).padStart(11, "0")}` },
    });
  };
  const query = {
    language: "sql" as const,
    text: 'SELECT * FROM "default"',
    stream: "default",
    from: 1_760_000_000_000,
    to: 1_760_000_900_000,
    org: "other",
  };

  it("opens Logs with the exact SQL, stream and absolute range, applied and never run", async () => {
    const { env, sid, router } = freshEnv();
    await expect(
      explorerApplier(sid, { kind: "open_in_explorer", query, explorer: "logs" }, env),
    ).resolves.toEqual({
      ok: true,
      detail: { newTab: false },
    });
    const pushed = router.push.mock.calls[0][0] as { name: string; query: Record<string, string> };
    expect(pushed.name).toBe("logs");
    expect(pushed.query).toMatchObject({
      org_identifier: "org1",
      stream: "default",
      from: "1760000000000000",
      to: "1760000900000000",
      type: "ai_chat_query",
      t: "2000000",
    });
    expect(b64DecodeUnicode(pushed.query.query)).toBe(query.text);
    expect(pushed.query).not.toHaveProperty("run");
  });

  it("opens Logs from the full-page thread with that thread floating over it", async () => {
    const { env, sid, store, router } = freshEnv();
    store.open({ kind: "full" }, { sid, focus: "none" });
    router.push.mockImplementation(async () => store.close("route"));
    await explorerApplier(sid, { kind: "open_in_explorer", query, explorer: "logs" }, env);
    expect(store.windowOf(sid)?.state).toBe("open");
  });

  it("opens a new tab from a dashboard, so the dashboard stays open", async () => {
    const { env, sid, router } = freshEnv();
    Object.assign(router, { currentRoute: { value: { name: "viewDashboard" } } });
    await expect(
      explorerApplier(sid, { kind: "open_in_explorer", query, explorer: "metrics" }, env),
    ).resolves.toEqual({ ok: true, detail: { newTab: true } });
    expect(router.push).not.toHaveBeenCalled();
    expect(env.openTab).toHaveBeenCalledWith("/web/metrics");
  });

  it("pushes in place from a page other than a dashboard", async () => {
    const { env, sid, router } = freshEnv();
    Object.assign(router, { currentRoute: { value: { name: "logs" } } });
    await explorerApplier(sid, { kind: "open_in_explorer", query, explorer: "metrics" }, env);
    expect(router.push).toHaveBeenCalled();
    expect(env.openTab).not.toHaveBeenCalled();
  });

  it("opens a new tab with noopener from a docked container", async () => {
    const { env, sid, store, router } = freshEnv();
    store.state.shell.placement = { kind: "docked", hostId: "alert_query" };
    await explorerApplier(sid, { kind: "open_in_explorer", query, explorer: "metrics" }, env);
    expect(router.push).not.toHaveBeenCalled();
    expect(env.openTab).toHaveBeenCalledWith("/web/metrics");
  });
});
