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
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { VueQueryPlugin } from "@tanstack/vue-query";
import { effectScope } from "vue";
import { createStore } from "vuex";

import { queryClient } from "@/composables/query/queryClient";
import { streamKeys } from "@/services/stream.querykeys";
import i18n from "@/locales";
import appStore from "@/stores";
import type { StarterPack } from "@/composables/starterPacks/types";
import { packById, packs } from "@/composables/starterPacks/usePackCatalog";
import { runFullCheck } from "@/composables/starterPacks/packChecks";
import { readOrgStreams } from "@/composables/starterPacks/packMatchData";
import {
  resetBrowserMatches,
  useBrowserMatches,
} from "@/composables/starterPacks/useBrowserMatches";
import { resetPackGate } from "@/composables/starterPacks/usePackGate";
import { resetRefreshMatches } from "@/composables/starterPacks/useRefreshMatches";
import {
  resetStarterPackPopups,
  useStarterPackPopup,
} from "@/composables/starterPacks/useStarterPackPopup";
import { useStarterPackMatcher } from "@/composables/starterPacks/useStarterPackMatcher";
import { loadCatalogFixture } from "@/test/unit/helpers/starterPacksCatalog";

import {
  busyOrgStreams,
  fakeAlertLibrary,
  fakeOrgServer,
  type FakeOrgServer,
} from "./starterPackTestOrg";

const fake = vi.hoisted(() => ({ server: null as unknown }));
vi.mock("@/services/http", () => ({ default: () => (fake.server as FakeOrgServer).client }));
vi.mock("@/constants/starterPacks", () => ({ STARTER_PACKS_ENABLED: true }));
vi.mock("vue-router", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useRoute: () => ({ path: "/", query: {} }),
}));
vi.mock("@/composables/alerts/useAlertLibrary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/alerts/useAlertLibrary")>()),
  useAlertLibrary: () => fakeAlertLibrary(() => packs() as StarterPack[]),
}));
vi.mock("@/composables/useStreamingSearch", () => ({
  default: () => ({
    fetchQueryDataWithHttpStream: async (request: any, handlers: any) =>
      handlers.complete(request, {}),
    cancelStreamQueryBasedOnRequestId: vi.fn(),
  }),
}));
vi.mock("./StarterPackDrawer.vue", () => ({
  __esModule: true,
  default: { template: "<div />" },
}));

import StarterPackHeaderChip from "./StarterPackHeaderChip.vue";
import StarterPackHomeSection from "./StarterPackHomeSection.vue";
import StarterPackOffer from "./StarterPackOffer.vue";

const ORG = "org";
const STOPPED = JSON.stringify({
  packId: "hosts",
  installId: "one",
  status: "incomplete",
  items: [],
});
const FINISHED = JSON.stringify({
  packId: "hosts",
  installId: "one",
  status: "complete",
  items: [
    { kind: "dashboard", itemId: "host_metrics", id: "d1", folderId: "f1", status: "created" },
  ],
});

let server: FakeOrgServer;

// Done once the page has sent nothing for a while, so no test counts or leaks another's requests.
const settle = async () => {
  let sent = -1;
  for (let quiet = 0; quiet < 10; quiet += 1) {
    if (sent !== server.state.urls.length) quiet = 0;
    sent = server.state.urls.length;
    await vi.dynamicImportSettled();
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
const render = async (component: unknown, props: Record<string, unknown> = {}) => {
  const wrapper = mount(component as never, {
    props: props as never,
    global: {
      plugins: [
        i18n,
        createStore({
          state: {
            selectedOrganization: { identifier: ORG },
            userInfo: { email: "me@x.io" },
            zoConfig: {},
            theme: "light",
          },
        }),
        [VueQueryPlugin, { queryClient }],
      ],
      stubs: {
        ODialog: { props: ["open"], template: '<div v-if="open"><slot /></div>' },
        OTooltip: { template: "<span><slot /></span>" },
        AssistantAskAdminPopover: { template: "<span><slot name='trigger' /></span>" },
      },
    },
  });
  await settle();
  return wrapper;
};

const PLACES = {
  home: () => render(StarterPackHomeSection, { org: ORG }),
  closedPanel: () => render(StarterPackOffer, { org: ORG, variant: "compact", visible: false }),
  openPanel: () => render(StarterPackOffer, { org: ORG, variant: "compact" }),
  button: () => render(StarterPackHeaderChip),
  popup: async () => {
    const wrapper = await render(StarterPackHeaderChip);
    const button = wrapper.find('[data-test="header-starter-packs-btn"]');
    if (button.exists()) await button.trigger("click");
    await settle();
    return wrapper;
  },
};
type Place = keyof typeof PLACES;

const STATES = {
  noData: () => {},
  dataOnly: () => {
    server.state.streams = busyOrgStreams();
  },
  oneDashboard: () => {
    server.state.streams = busyOrgStreams();
    server.state.summary = { dashboards: 1, alerts: 0 };
  },
  tenAndTen: () => {
    server.state.streams = busyOrgStreams();
    server.state.summary = { dashboards: 10, alerts: 10 };
  },
  pastOnboarding: () => {
    server.state.streams = busyOrgStreams();
    server.state.summary = { dashboards: 30, alerts: 30 };
    server.state.kv = { starter_pack_retired: "1" };
  },
};
type State = keyof typeof STATES;

enableAutoUnmount(afterEach);

describe("requests a page sends for starter packs", () => {
  beforeEach(() => {
    server = fakeOrgServer();
    fake.server = server;
    loadCatalogFixture();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    queryClient.clear();
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetBrowserMatches();
    resetPackGate();
    resetRefreshMatches();
    resetStarterPackPopups();
    appStore.commit("setUserInfo", { email: "me@x.io" });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    appStore.commit("setUserInfo", {});
  });

  const NOTHING = {
    names: 0,
    fields: 0,
    schemas: 0,
    kvLists: 0,
    kvValues: 0,
    summaries: 0,
    rewrites: 0,
  };
  const GATE = { ...NOTHING, kvLists: 1, summaries: 1 };
  // The flag alone answers for an org past onboarding, so its counts are never asked for.
  const FLAGGED = { ...NOTHING, kvLists: 1 };
  // Home and the offer ask whether the org has data: one name list per type, profiles included.
  const DATA_CHECK = { ...GATE, names: 4 };
  // kube_, k8s_, system_ and postgresql_ metrics, all logs and all traces.
  const MATCH = 6;
  // The Kubernetes dashboard's queries on the two streams whose cluster field has another name.
  const REWRITES = 3;
  // The popup re-reads what the page holds: three name lists and the pack keys.
  const POPUP = { ...GATE, names: 3, kvLists: 2 };

  it.each<[State, Place, typeof NOTHING]>([
    ["noData", "home", DATA_CHECK],
    ["noData", "closedPanel", NOTHING],
    ["noData", "openPanel", DATA_CHECK],
    ["noData", "button", GATE],
    ["noData", "popup", POPUP],
    ["dataOnly", "home", { ...DATA_CHECK, fields: MATCH, rewrites: REWRITES }],
    ["dataOnly", "closedPanel", NOTHING],
    ["dataOnly", "openPanel", { ...DATA_CHECK, fields: MATCH, rewrites: REWRITES }],
    ["dataOnly", "button", GATE],
    ["dataOnly", "popup", { ...POPUP, fields: MATCH, rewrites: REWRITES }],
    ["oneDashboard", "home", DATA_CHECK],
    ["oneDashboard", "closedPanel", NOTHING],
    ["oneDashboard", "openPanel", GATE],
    ["oneDashboard", "button", GATE],
    ["oneDashboard", "popup", { ...POPUP, fields: MATCH, rewrites: REWRITES }],
    ["tenAndTen", "home", DATA_CHECK],
    ["tenAndTen", "closedPanel", NOTHING],
    ["tenAndTen", "openPanel", GATE],
    ["tenAndTen", "button", GATE],
    ["tenAndTen", "popup", { ...POPUP, fields: MATCH, rewrites: REWRITES }],
    ["pastOnboarding", "home", FLAGGED],
    ["pastOnboarding", "closedPanel", NOTHING],
    ["pastOnboarding", "openPanel", FLAGGED],
    ["pastOnboarding", "button", FLAGGED],
    ["pastOnboarding", "popup", FLAGGED],
  ])("%s, %s", async (state, place, budget) => {
    STATES[state]();
    await PLACES[place]();
    expect(server.calls()).toEqual(budget);
  });

  it("finds the org's packs within that budget", async () => {
    STATES.dataOnly();
    const wrapper = await PLACES.popup();
    const rows = wrapper.findAll('[data-test^="starter-pack-list-row-"]');
    expect(rows.map((row) => row.attributes("data-test"))).toEqual(
      ["kubernetes", "hosts", "traces", "postgresql", "genai"].map(
        (id) => `starter-pack-list-row-${id}`,
      ),
    );
  });

  it("checks nothing again when the popup opens after Home checked", async () => {
    STATES.dataOnly();
    await PLACES.home();
    const before = server.calls();
    await PLACES.popup();
    expect(server.calls()).toEqual(before);
  });

  it("finds the existing alerts of each previewed pack in one read (A9)", async () => {
    STATES.dataOnly();
    await PLACES.home();
    const alertReads = server.state.urls.filter((url) => /\/api\/v2\/org\/alerts/.test(url));
    expect(alertReads).toHaveLength(5);
  });

  describe("previews a pack once per match (A10)", () => {
    const alertReads = () =>
      server.state.urls.filter((url) => /\/v2\/org\/alerts/.test(url)).length;

    it("with Home, an open panel and a closed panel all mounted", async () => {
      STATES.dataOnly();
      await Promise.all([PLACES.home(), PLACES.openPanel(), PLACES.closedPanel()]);
      expect(alertReads()).toBe(5);
      expect(server.state.rewrites.length).toBeGreaterThan(0);
      expect(new Set(server.state.rewrites).size).toBe(server.state.rewrites.length);
    });

    it("for the popup's selected pack in an org Home matches nothing for", async () => {
      STATES.oneDashboard();
      await Promise.all([PLACES.home(), PLACES.closedPanel()]);
      await PLACES.popup();
      expect(alertReads()).toBe(1);
      expect(new Set(server.state.rewrites).size).toBe(server.state.rewrites.length);
    });

    it("again after a retry finds a new match", async () => {
      STATES.dataOnly();
      await Promise.all([PLACES.home(), PLACES.openPanel()]);
      const before = alertReads();
      const { flow, matcher } = useStarterPackPopup(ORG).entryOf(packById("hosts")!);
      const old = flow.preview.value;
      await matcher.retry();
      await settle();
      expect(alertReads()).toBe(before + 1);
      expect(flow.preview.value).not.toBe(old);
    });

    it("for the open popup when a pack it planned before the data matches later", async () => {
      STATES.oneDashboard();
      await PLACES.popup();
      const { flow, matcher } = useStarterPackPopup(ORG).entryOf(packById("kubernetes")!);
      const old = flow.preview.value;
      await matcher.retry();
      await settle();
      expect(flow.preview.value).not.toBe(old);
    });

    it("again when a retry follows a failed preview", async () => {
      STATES.dataOnly();
      await PLACES.home();
      const { flow, matcher } = useStarterPackPopup(ORG).entryOf(packById("hosts")!);
      flow.previewState.value = "error";
      await matcher.retry();
      await settle();
      expect(flow.previewState.value).toBe("ready");
    });
  });

  it("shows Finish for a stopped setup from one key list and its one value (A8, B2)", async () => {
    STATES.oneDashboard();
    server.state.kv = { "starter_pack.hosts.one": STOPPED };
    const wrapper = await PLACES.home();
    expect(wrapper.find('[data-test="home-pack-hosts-interrupted"]').exists()).toBe(true);
    expect(server.calls()).toEqual({ ...DATA_CHECK, kvValues: 1 });
  });

  it("reads a finished setup's record on Home but not its alerts and dashboards", async () => {
    STATES.oneDashboard();
    server.state.kv = { "starter_pack.hosts.one": FINISHED };
    await PLACES.home();
    expect(server.calls()).toEqual({ ...DATA_CHECK, kvValues: 1 });
    expect(server.state.urls.filter((url) => /alerts|dashboards/.test(url))).toEqual([]);
  });

  it("still asks for an admin on Home when the stream lists are refused (B3)", async () => {
    STATES.dataOnly();
    server.state.fail = { url: /\/streams|\/kv/, status: 403 };
    const wrapper = await PLACES.home();
    expect(wrapper.find('[data-test="home-pack-ask-admin"]').exists()).toBe(true);
  });

  it("asks for an admin in the popup when the stream lists are refused (C6)", async () => {
    STATES.dataOnly();
    server.state.fail = { url: /\/streams/, status: 403 };
    const wrapper = await PLACES.popup();
    expect(wrapper.find('[data-test="starter-pack-list-ask-admin"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="starter-pack-list-check-again"]').exists()).toBe(false);
  });

  it("asks for an admin in the popup too when Home met the refusal first (C6)", async () => {
    STATES.dataOnly();
    server.state.fail = { url: /\/streams/, status: 403 };
    await PLACES.home();
    expect(useBrowserMatches(ORG).copy.value).toBeNull();
    const wrapper = await PLACES.popup();
    expect(wrapper.find('[data-test="starter-pack-list-ask-admin"]').exists()).toBe(true);
    expect(wrapper.find('[data-test^="starter-pack-list-row-"]').exists()).toBe(false);
  });

  it("matches on names when the metric reads fail, with no single reads in their place (A6)", async () => {
    STATES.dataOnly();
    server.state.fail = { url: /type=metrics.*fetchSchema=true/, status: 500 };
    const wrapper = await PLACES.popup();
    expect(wrapper.find('[data-test="starter-pack-list-row-kubernetes"]').exists()).toBe(true);
    expect(server.calls().schemas).toBe(0);
    expect(server.calls().fields).toBeLessThanOrEqual(MATCH);
  });

  describe("a failed logs or traces field read", () => {
    const failReads = (type: string) =>
      (server.state.fail = { url: new RegExp(`type=${type}.*fetchSchema=true`), status: 500 });

    it.each(["logs", "traces"])("of %s fails a first check instead of saving it", async (type) => {
      STATES.oneDashboard();
      failReads(type);
      const wrapper = await PLACES.popup();
      expect(wrapper.find('[data-test="starter-pack-list-failed"]').exists()).toBe(true);
      expect(useBrowserMatches(ORG).copy.value).toBeNull();
    });

    it("keeps the packs found before, and Check Again asks the server at once", async () => {
      STATES.oneDashboard();
      const wrapper = await PLACES.popup();
      const saved = useBrowserMatches(ORG).copy.value;
      const checkAgain = () =>
        wrapper.get('[data-test="starter-pack-list-check-again"]').trigger("click");
      failReads("traces");
      await checkAgain();
      await settle();
      expect(useBrowserMatches(ORG).copy.value).toEqual(saved);
      expect(wrapper.get('[data-test="starter-pack-list-checked"]').text()).toContain(
        "Couldn't check",
      );
      expect(wrapper.find('[data-test="starter-pack-list-row-genai"]').exists()).toBe(true);
      server.state.fail = null;
      await checkAgain();
      await settle();
      expect(useBrowserMatches(ORG).copy.value!.checkedAt).toBeGreaterThan(saved!.checkedAt);
    });

    it("shows an error on Home, and its retry asks the server at once", async () => {
      STATES.dataOnly();
      failReads("traces");
      const wrapper = await PLACES.home();
      const { matcher } = useStarterPackPopup(ORG).entryOf(packById("genai")!);
      expect(matcher.state.value).toBe("error");
      expect(useBrowserMatches(ORG).copy.value).toBeNull();
      server.state.fail = null;
      const before = server.calls().fields;
      await matcher.retry();
      await settle();
      expect(server.calls().fields).toBe(before + 1);
      expect(matcher.state.value).toBe("matched");
      wrapper.unmount();
    });
  });

  describe("how old a stream list may be (A7)", () => {
    const LISTS = 3;
    const atAge = async (ageMs: number, run: () => Promise<unknown>) => {
      const later = Date.now() + ageMs;
      const clock = vi.spyOn(Date, "now").mockReturnValue(later);
      try {
        await run();
      } finally {
        clock.mockRestore();
      }
    };

    it("reads fresh lists for Check Again and for each poll tick", async () => {
      STATES.oneDashboard();
      const wrapper = await PLACES.popup();
      const before = server.calls().names;
      await wrapper.get('[data-test="starter-pack-list-check-again"]').trigger("click");
      await settle();
      expect(server.calls().names).toBe(before + LISTS);
      wrapper.unmount();

      const scope = effectScope();
      const poll = scope.run(() =>
        useStarterPackMatcher(ORG, { pack: packById("hosts"), poll: true }),
      )!;
      await poll.check();
      expect(server.calls().names).toBe(before + 2 * LISTS);
      await poll.check();
      expect(server.calls().names).toBe(before + 3 * LISTS);
      scope.stop();
    });

    it("reuses the page's lists when the popup re-checks an old saved result", async () => {
      STATES.oneDashboard();
      const old = vi.spyOn(Date, "now").mockReturnValue(Date.now() - 6 * 60_000);
      useBrowserMatches(ORG).saveBuiltIn(
        [{ id: "hosts", packId: "hosts", label: "hosts", streams: [], items: [] }],
        [],
        [],
      );
      old.mockRestore();
      await readOrgStreams(ORG);
      expect(server.calls().names).toBe(LISTS);
      await PLACES.popup();
      expect(server.calls().fields).toBe(MATCH);
      expect(server.calls().names).toBe(LISTS);
    });

    it("plans a setup on lists no older than a minute, so it leaves out nothing that arrived", async () => {
      STATES.dataOnly();
      const { postgresql_backends: late, ...metrics } = server.state.streams.metrics;
      server.state.streams.metrics = metrics;
      await PLACES.home();
      const { flow } = useStarterPackPopup(ORG).entryOf(packById("postgresql")!);
      const leftOut = () => flow.preview.value!.notIncluded.map(({ itemId }) => itemId);
      server.state.streams.metrics = { ...metrics, postgresql_backends: late };
      const { names, schemas } = server.calls();
      const missing = leftOut();
      await atAge(50_000, flow.loadPreview);
      expect(server.calls().names).toBe(names);
      await atAge(70_000, flow.loadPreview);
      expect(server.calls().names).toBe(names + LISTS);
      expect(server.calls().schemas).toBe(schemas);
      expect(leftOut().length).toBeLessThan(missing.length);
    });

    it("takes Home's data check for a list only while that answer is current", async () => {
      STATES.dataOnly();
      const probe = streamKeys.hasDataProbe(ORG, "metrics");
      queryClient.setQueryData(probe, [{ name: "gone" }]);
      await readOrgStreams(ORG);
      expect(server.calls().names).toBe(LISTS - 1);
      queryClient.clear();
      queryClient.setQueryData(probe, [{ name: "gone" }]);
      await queryClient.invalidateQueries({ queryKey: probe });
      const { metrics } = await readOrgStreams(ORG);
      expect(server.calls().names).toBe(2 * LISTS - 1);
      expect(metrics?.has("gone")).toBe(false);
    });

    it("reads each family once more on Check Again, not one schema per new stream", async () => {
      STATES.oneDashboard();
      const { postgresql_backends: late, ...metrics } = server.state.streams.metrics;
      server.state.streams.metrics = metrics;
      const wrapper = await PLACES.popup();
      const { fields, schemas } = server.calls();
      server.state.streams.metrics = { ...metrics, postgresql_backends: late };
      await wrapper.get('[data-test="starter-pack-list-check-again"]').trigger("click");
      await settle();
      expect(server.calls().fields).toBe(fields + MATCH);
      expect(server.calls().schemas).toBe(schemas);
    });
  });

  it("holds a pack's own check back while a full check runs (C7)", async () => {
    STATES.dataOnly();
    let finish = (_ok: boolean) => {};
    const full = runFullCheck(ORG, () => new Promise((resolve) => (finish = resolve)));
    const scope = effectScope();
    const matcher = scope.run(() => useStarterPackMatcher(ORG, { pack: packById("hosts") }))!;
    const check = matcher.check();
    await settle();
    expect(server.state.urls).toEqual([]);
    finish(true);
    await Promise.all([full, check]);
    expect(matcher.state.value).toBe("matched");
    expect(server.state.urls.length).toBeGreaterThan(0);
    scope.stop();
  });

  it("reads single schemas for a family over 500 streams, and lists no fields for it (A5)", async () => {
    STATES.dataOnly();
    for (let index = 0; index < 500; index += 1) {
      server.state.streams.metrics[`kube_more_${index}`] = { fields: ["_timestamp", "value"] };
    }
    await PLACES.popup();
    expect(server.state.urls.some((url) => url.includes("keyword=kube_"))).toBe(false);
    expect(server.calls().fields).toBe(MATCH - 1);
    expect(server.calls().schemas).toBeGreaterThan(0);
    expect(server.calls().schemas).toBeLessThanOrEqual(60);
  });
});
