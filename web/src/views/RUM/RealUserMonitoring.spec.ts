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
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { createRouter, createWebHistory, RouterView, type Router } from "vue-router";
import { createStore } from "vuex";
import { defineComponent, h, ref } from "vue";
import { provideFeatureLock } from "@/composables/useFeatureLock";

const streams: Record<string, { name: string; schema: { name: string }[] } | undefined> = {};
let streamGate: Promise<void> = Promise.resolve();
vi.mock("@/composables/useStreams", () => ({
  default: () => ({
    getStream: vi.fn(async (name: string) => {
      await streamGate;
      const s = streams[name];
      if (!s) throw new Error("not found");
      return s;
    }),
  }),
}));

// The async loader unwraps default only from an ES module; mounted components get no template compiler.
vi.mock("@/enterprise/components/ServiceVersions/RumVersionStrip.vue", async () => {
  const { h } = await import("vue");
  return {
    __esModule: true,
    default: {
      props: ["app", "noVersionHint"],
      setup: (props: { noVersionHint?: boolean }) => () =>
        h("div", { "data-test": "svcver-rum-strip", "data-hint": String(props.noVersionHint) }),
    },
  };
});

import config from "@/aws-exports";
import RealUserMonitoring from "./RealUserMonitoring.vue";

const Stub = { template: "<div />" };

const makeRouter = () =>
  createRouter({
    history: createWebHistory(),
    routes: [
      {
        path: "/rum",
        name: "RUM",
        component: RealUserMonitoring,
        children: [
          { path: "sessions", name: "Sessions", component: Stub },
          { path: "sessions/view/:id", name: "SessionViewer", component: Stub },
          { path: "errors", name: "ErrorTracking", component: Stub },
          { path: "source-maps", name: "SourceMaps", component: Stub },
          {
            path: "performance",
            name: "RumPerformance",
            component: Stub,
            children: [
              { path: "overview", name: "rumPerformanceSummary", component: Stub },
              { path: "web-vitals", name: "rumPerformanceWebVitals", component: Stub },
              { path: "errors", name: "rumPerformanceErrors", component: Stub },
              { path: "apis", name: "rumPerformanceApis", component: Stub },
            ],
          },
        ],
      },
      { path: "/product-analytics/paths", name: "productAnalyticsPaths", component: Stub },
    ],
  });

const store = createStore({
  state: {
    selectedOrganization: { identifier: "org1" },
    zoConfig: {},
    timezone: "UTC",
  },
});

describe("RealUserMonitoring tabs", () => {
  let router: Router;
  let wrapper: VueWrapper | null = null;

  const mountAt = async (path: string) => {
    router = makeRouter();
    await router.push(path);
    wrapper = mount({ template: "<router-view />" }, { global: { plugins: [router, store] } });
    await flushPromises();
    await flushPromises();
  };

  beforeEach(() => {
    streamGate = Promise.resolve();
    streams._rumdata = { name: "_rumdata", schema: [{ name: "application_id" }] };
    streams._sessionreplay = { name: "_sessionreplay", schema: [{ name: "session_id" }] };
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it("lets the version strip show the no-version hint on Performance only", async () => {
    const edition = config.isEnterprise;
    config.isEnterprise = "true";
    try {
      await mountAt("/rum/performance/overview");
      await vi.waitFor(() =>
        expect(wrapper!.find('[data-test="svcver-rum-strip"]').exists()).toBe(true),
      );
      expect(wrapper!.get('[data-test="svcver-rum-strip"]').attributes("data-hint")).toBe("true");
      await router.push("/rum/errors");
      await flushPromises();
      expect(wrapper!.get('[data-test="svcver-rum-strip"]').attributes("data-hint")).toBe("false");
    } finally {
      config.isEnterprise = edition;
    }
  });

  it("no longer carries a Product Analytics tab: it has its own menu", async () => {
    await mountAt("/rum/sessions");
    const tabs = wrapper!.findAll('[role="tab"]').map((t) => t.text());
    expect(tabs).toEqual(["Performance", "Sessions", "Error Tracking", "Source Maps"]);
    expect(wrapper!.find('[data-test="rum-tab-product-analytics"]').exists()).toBe(false);
  });

  it("keeps the section tabs live on a license-locked page", async () => {
    router = makeRouter();
    await router.push("/rum/sessions");
    const LockedShell = defineComponent({
      setup() {
        provideFeatureLock(ref("rum"));
        return () => h(RouterView);
      },
    });
    wrapper = mount(LockedShell, { global: { plugins: [router, store] } });
    await flushPromises();
    const tabs = wrapper.findAll('[role="tab"]');
    expect(tabs.length).toBeGreaterThan(0);
    expect(tabs.filter((t) => t.attributes("aria-disabled") === "true")).toHaveLength(0);
  });

  it("a copied compare-drawer link keeps its keys through the Performance redirect", async () => {
    await mountAt(
      "/rum/performance/overview?org_identifier=org1&cmp=0.0.2..0.0.1&cmpSvc=storefront&cmpWhere=env%3Aprod&cmpDeploy=k1",
    );
    expect(router.currentRoute.value.name).toBe("rumPerformanceSummary");
    expect(router.currentRoute.value.query).toMatchObject({
      cmp: "0.0.2..0.0.1",
      cmpSvc: "storefront",
      cmpWhere: "env:prod",
      cmpDeploy: "k1",
    });
  });

  it("titles the no-RUM empty state with the page's only h1", async () => {
    streams._rumdata = undefined;
    streams._sessionreplay = undefined;
    await mountAt("/rum/sessions");
    const h1s = wrapper!.findAll("h1");
    expect(h1s).toHaveLength(1);
    expect(h1s[0].text()).toBe("Monitor your users with Real User Monitoring");
  });

  it("keeps Performance as the default landing tab", async () => {
    await mountAt("/rum");
    expect(router.currentRoute.value.name).toBe("rumPerformanceSummary");
  });

  it("a user who leaves RUM while its stream checks are in flight is not pulled back to Performance", async () => {
    let release: () => void = () => undefined;
    streamGate = new Promise((r) => (release = r));
    router = makeRouter();
    await router.push("/rum");
    wrapper = mount({ template: "<router-view />" }, { global: { plugins: [router, store] } });
    await flushPromises();
    await router.push("/product-analytics/paths");
    release();
    for (let i = 0; i < 4; i++) await flushPromises();
    expect(router.currentRoute.value.name).toBe("productAnalyticsPaths");
  });

  it("a Retention hand-off that cold-mounts RUM keeps its absolute range and filter", async () => {
    await mountAt("/rum/sessions?org_identifier=org1&query=YWJj&from=1000&to=2000");
    expect(router.currentRoute.value.name).toBe("Sessions");
    expect(router.currentRoute.value.query).toEqual({
      org_identifier: "org1",
      query: "YWJj",
      from: "1000",
      to: "2000",
    });
  });

  it("a Retention hand-off that cold-mounts RUM keeps its relative period", async () => {
    await mountAt("/rum/sessions?org_identifier=org1&query=YWJj&period=30d");
    expect(router.currentRoute.value.query).toEqual({
      org_identifier: "org1",
      query: "YWJj",
      period: "30d",
    });
  });

  it("mounts a fresh viewer when navigating directly between session links", async () => {
    await mountAt("/rum/sessions/view/A");
    const firstViewer = wrapper!.getComponent(Stub).vm;
    await router.push("/rum/sessions/view/B");
    await flushPromises();
    expect(router.currentRoute.value.params.id).toBe("B");
    expect(wrapper!.getComponent(Stub).vm).not.toBe(firstViewer);
  });

  it("a bare Sessions link still gets the shared time range", async () => {
    await mountAt("/rum/sessions");
    expect(router.currentRoute.value.name).toBe("Sessions");
    expect(router.currentRoute.value.query.org_identifier).toBe("org1");
    expect(
      router.currentRoute.value.query.period ?? router.currentRoute.value.query.from,
    ).toBeTruthy();
  });

  const activeTabText = () => wrapper!.find('[role="tab"][aria-selected="true"]').text();

  const performanceSubTabs = [
    ["/rum/performance/web-vitals", "rumPerformanceWebVitals"],
    ["/rum/performance/errors", "rumPerformanceErrors"],
    ["/rum/performance/apis", "rumPerformanceApis"],
  ] as const;

  it.each(performanceSubTabs)(
    "a link to %s opens that Performance tab, not Overview",
    async (path, name) => {
      await mountAt(path);
      expect(router.currentRoute.value.name).toBe(name);
      expect(activeTabText()).toBe("Performance");
    },
  );

  it.each(performanceSubTabs)(
    "moving from Sessions to %s selects Performance and stays there",
    async (path, name) => {
      await mountAt("/rum/sessions");
      expect(activeTabText()).toBe("Sessions");
      await router.push(path);
      await flushPromises();
      await flushPromises();
      expect(router.currentRoute.value.name).toBe(name);
      expect(activeTabText()).toBe("Performance");
    },
  );

  it("a link to the Overview tab still lands on Overview", async () => {
    await mountAt("/rum/performance/overview");
    expect(router.currentRoute.value.name).toBe("rumPerformanceSummary");
    expect(activeTabText()).toBe("Performance");
  });

  it("still shows the no-RUM empty state when _rumdata does not exist", async () => {
    streams._rumdata = undefined;
    streams._sessionreplay = undefined;
    await mountAt("/rum/sessions");
    expect(wrapper!.find('[data-test="rum-empty-web-card"]').exists()).toBe(true);
    expect(wrapper!.find('[role="tab"]').exists()).toBe(false);
  });
});

describe("RealUserMonitoring without replay data", () => {
  let wrapper: VueWrapper | null = null;

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it("loads the shell without an unhandled rejection when _sessionreplay is absent", async () => {
    streamGate = Promise.resolve();
    streams._rumdata = { name: "_rumdata", schema: [{ name: "application_id" }] };
    streams._sessionreplay = undefined;
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);

    const router = makeRouter();
    await router.push("/rum/sessions");
    wrapper = mount({ template: "<router-view />" }, { global: { plugins: [router, store] } });
    for (let i = 0; i < 4; i++) await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 20));

    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    expect(router.currentRoute.value.name).toBe("Sessions");
  });
});

describe("RealUserMonitoring with a failing _rumdata lookup", () => {
  let wrapper: VueWrapper | null = null;

  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it("loads the shell without an unhandled rejection when only _sessionreplay exists", async () => {
    streamGate = Promise.resolve();
    streams._rumdata = undefined;
    streams._sessionreplay = { name: "_sessionreplay", schema: [{ name: "session_id" }] };
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);

    const router = makeRouter();
    await router.push("/rum/sessions");
    wrapper = mount({ template: "<router-view />" }, { global: { plugins: [router, store] } });
    for (let i = 0; i < 4; i++) await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 20));

    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    expect(router.currentRoute.value.name).toBe("Sessions");
  });
});
