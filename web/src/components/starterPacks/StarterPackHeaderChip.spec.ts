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
import { nextTick, ref } from "vue";
import { createStore } from "vuex";

import i18n from "@/locales";
import appStore from "@/stores";
import type { FindMoreSource } from "@/composables/starterPacks/findMore";
import {
  resetBrowserMatches,
  useBrowserMatches,
} from "@/composables/starterPacks/useBrowserMatches";
import { resetRefreshMatches } from "@/composables/starterPacks/useRefreshMatches";
import {
  resetStarterPackPopups,
  useStarterPackPopup,
} from "@/composables/starterPacks/useStarterPackPopup";

const ORG = "org";

const fake = vi.hoisted(() => ({
  checkResult: null as null | { checkedAt: number; sources: unknown[]; dismissed: number },
  checkState: "ready" as "ready" | "error" | "refused",
  gate: null as any,
  gateRetired: null as any,
  gateEnabled: null as null | (() => boolean),
  gateAskAgain: null as null | (() => boolean),
  flows: {} as Record<string, Record<string, any>>,
  records: {} as Record<string, Record<string, any>>,
  matchers: [] as Array<Record<string, any>>,
  loadGate: null as null | Promise<void>,
  checkCalls: 0,
  checkFresh: [] as boolean[],
  checkGate: null as null | Promise<void>,
}));

vi.mock("vue-router", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/composables/starterPacks/usePackGate", async () => {
  const { computed } = await import("vue");
  return {
    usePackGate: (_org: string, enabled: () => boolean, askAgain: () => boolean) => {
      fake.gateEnabled = enabled;
      fake.gateAskAgain = askAgain;
      return {
        visible: computed(() => fake.gate.value),
        retired: computed(() => fake.gateRetired.value),
      };
    },
  };
});
vi.mock("@/composables/starterPacks/useFindMore", async () => {
  const { ref } = await import("vue");
  return {
    useFindMore: () => {
      const result = ref<unknown>(null);
      const state = ref("idle");
      return {
        result,
        state,
        check: async (fresh = false) => {
          fake.checkCalls += 1;
          fake.checkFresh.push(fresh);
          await fake.checkGate;
          result.value = fake.checkResult;
          state.value = fake.checkState;
        },
      };
    },
  };
});
vi.mock("@/composables/starterPacks/useInstallRecords", () => ({
  useInstallRecords: () => ({ list: async () => [] }),
}));
vi.mock("@/composables/starterPacks/useStarterPackFlow", async () => {
  const { ref, computed, shallowRef } = await import("vue");
  return {
    useStarterPackFlow: (_org: string, pack: { id: string }) => {
      const record = shallowRef<Record<string, any> | null>(null);
      const running = ref(false);
      const runningBy = ref<string | null>(null);
      const flow = {
        pack,
        running,
        claimed: ref(true),
        runningBy,
        forbidden: ref(false),
        record,
        loaded: ref(false),
        detailsPending: ref(false),
        installed: computed(() => record.value?.status === "complete"),
        interrupted: computed(
          () =>
            !running.value &&
            runningBy.value === null &&
            !!record.value &&
            record.value.status !== "complete",
        ),
        interruptedBy: computed(() =>
          flow.interrupted.value && record.value?.installedBy ? record.value.installedBy : null,
        ),
        items: computed(() => record.value?.items ?? []),
        made: ref([]),
        toCreate: ref([]),
        preview: shallowRef<Record<string, any> | null>(null),
        previewState: ref("idle"),
        nameOf: (id: string) => `name-${id}`,
        load: vi.fn(async () => {
          if (fake.loadGate) await fake.loadGate;
          record.value = fake.records[pack.id] ?? null;
          flow.loaded.value = true;
        }),
        loadPreview: vi.fn(async () => {}),
        previewStep: () => 0,
      };
      fake.flows[pack.id] = flow;
      return flow;
    },
  };
});
vi.mock("@/composables/starterPacks/useStarterPackMatcher", async () => {
  const { ref } = await import("vue");
  return {
    useStarterPackMatcher: (_org: string, options?: { pack?: { id: string } }) => {
      const matcher = {
        packId: options?.pack?.id,
        state: ref("checking"),
        clusters: ref<string[]>([]),
        streams: ref<string[]>([]),
        streamTypes: ref<Record<string, string>>({}),
        check: vi.fn(),
        checkShared: vi.fn(),
        matchStep: () => 1,
      };
      fake.matchers.push(matcher);
      return matcher;
    },
  };
});
vi.mock("./StarterPackDrawer.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    // Marks the mock as a module, so the chip's async component reads its default export.
    __esModule: true,
    default: defineComponent({
      props: { flow: { type: Object, required: true }, showBack: Boolean },
      emits: ["close", "back"],
      setup:
        (props, { emit }) =>
        () =>
          h("div", { "data-test": `pane-${props.flow.pack.id}`, "data-back": props.showBack }, [
            h("button", { "data-test": "pane-back", onClick: () => emit("back") }),
            h("button", { "data-test": "pane-close", onClick: () => emit("close") }),
          ]),
    }),
  };
});

import OSpinner from "@/lib/feedback/Spinner/OSpinner.vue";
import OTooltip from "@/lib/overlay/Tooltip/OTooltip.vue";
import StarterPackHeaderChip from "./StarterPackHeaderChip.vue";
import { loadCatalogFixture } from "@/test/unit/helpers/starterPacksCatalog";

loadCatalogFixture();

const source = (packId: string, items: FindMoreSource["items"] = []): FindMoreSource => ({
  id: packId,
  packId,
  label: packId,
  streams: [`${packId}_metrics`, `${packId}_logs`],
  items,
});

const K8S = source("kubernetes", [
  { kind: "dashboard", id: "overview", name: "Kubernetes Overview" },
  { kind: "alert", id: "k8s/pod_crashloop_backoff", name: "Pod Crashloop Backoff" },
  { kind: "alert", id: "k8s/pod_oom_killed", name: "Pod Oom Killed" },
]);
const HOSTS = source("hosts", [{ kind: "dashboard", id: "host_metrics", name: "Host Metrics" }]);
const DOCKER = source("docker", [{ kind: "dashboard", id: "overview", name: "Docker Overview" }]);

// The browser copy and the install records agree, as they do after a check.
const save = (sources: FindMoreSource[], installed: string[] = [], interrupted: string[] = []) => {
  for (const id of installed) {
    fake.records[id] = { status: "complete", installedAt: (Date.now() - 2 * 3_600_000) * 1000 };
  }
  for (const id of interrupted) fake.records[id] = { status: "incomplete", items: [] };
  useBrowserMatches(ORG).saveFull(
    { checkedAt: Date.now(), sources, dismissed: 0 },
    installed,
    interrupted.map((packId) => ({ packId, label: packId })),
  );
};

const render = (state: Record<string, unknown> = {}) =>
  mount(StarterPackHeaderChip, {
    global: {
      plugins: [
        i18n,
        createStore({ state: { selectedOrganization: { identifier: ORG }, ...state } }),
      ],
      stubs: {
        ODialog: {
          props: ["open"],
          template: '<div v-if="open" data-test="stub-popup"><slot /></div>',
        },
        OTooltip: { name: "OTooltip", props: ["content"], template: "<span><slot /></span>" },
        AssistantAskAdminPopover: { template: "<span><slot name='trigger' /></span>" },
      },
    },
  });

const find = (wrapper: VueWrapper, id: string) => wrapper.find(`[data-test="${id}"]`);
// The drawer is an async component, so it shows a few ticks after its screen opens.
const pane = (wrapper: VueWrapper, id: string) =>
  vi.waitFor(() => {
    const el = wrapper.find(`[data-test="${id}"]`);
    if (!el.exists()) throw new Error(`${id} not shown`);
    return el;
  });
const chip = (wrapper: VueWrapper) => wrapper.get('[data-test="header-starter-packs-btn"]');
const open = async (wrapper: VueWrapper) => {
  await chip(wrapper).trigger("click");
  await flushPromises();
};
const railIds = (wrapper: VueWrapper) =>
  wrapper
    .findAll('[data-test^="starter-pack-list-row-"]')
    .map((row) => row.attributes("data-test"))
    .filter((id) => !id!.includes("-done-"))
    .map((id) => id!.replace("starter-pack-list-row-", ""));

describe("StarterPackHeaderChip", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetBrowserMatches();
    resetStarterPackPopups();
    fake.gate = ref(true);
    fake.gateRetired = ref(false);
    fake.gateEnabled = null;
    fake.checkResult = null;
    fake.checkState = "ready";
    fake.records = {};
    fake.loadGate = null;
    fake.matchers = [];
    fake.checkCalls = 0;
    fake.checkFresh = [];
    resetRefreshMatches();
    fake.checkGate = null;
  });

  describe("re-checks a stale copy on open", () => {
    const saveAged = (sources: FindMoreSource[], ageMs: number) => {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now - ageMs);
      useBrowserMatches(ORG).saveFull({ checkedAt: 1, sources, dismissed: 0 }, []);
      clock.mockRestore();
    };

    it("starts one check when the copy is older than 5 minutes", async () => {
      saveAged([K8S], 6 * 60_000);
      fake.checkResult = { checkedAt: 1, sources: [K8S], dismissed: 0 };
      const wrapper = render();
      await open(wrapper);
      expect(fake.checkCalls).toBe(1);
      wrapper.unmount();
    });

    it("does not check when the copy is under 5 minutes old", async () => {
      saveAged([K8S], 4 * 60_000);
      const wrapper = render();
      await open(wrapper);
      expect(fake.checkCalls).toBe(0);
      wrapper.unmount();
    });

    it("does not start a second check while one runs", async () => {
      saveAged([K8S], 6 * 60_000);
      let finish = () => {};
      fake.checkGate = new Promise<void>((resolve) => (finish = resolve));
      const wrapper = render();
      await open(wrapper);
      useStarterPackPopup(ORG).open.value = false;
      await flushPromises();
      await open(wrapper);
      expect(fake.checkCalls).toBe(1);
      finish();
      await flushPromises();
      wrapper.unmount();
    });

    it("drops a pack whose stream is gone once the check returns", async () => {
      saveAged([K8S, HOSTS], 6 * 60_000);
      fake.checkResult = { checkedAt: 1, sources: [K8S], dismissed: 0 };
      const wrapper = render();
      await open(wrapper);
      expect(railIds(wrapper)).toEqual(["kubernetes"]);
      expect(find(wrapper, "starter-pack-list-subtitle").text()).toBe(
        "1 pack fits data you already send",
      );
      wrapper.unmount();
    });
  });

  it("shows with no check run, saying its name and what packs are but no number (C1, C2)", async () => {
    const wrapper = render();
    await flushPromises();
    expect(chip(wrapper).text()).toBe("Starter packs");
    expect(chip(wrapper).attributes("aria-label")).toBe("Starter packs");
    const tip = chip(wrapper).findComponent(OTooltip);
    expect(tip.props("content")).toBe("Ready-made dashboards and alerts for your data");
    save([K8S, HOSTS]);
    await flushPromises();
    expect(chip(wrapper).text()).toBe("Starter packs");
  });

  it("runs no check until it is clicked (C3)", async () => {
    const wrapper = render();
    await flushPromises();
    expect(fake.checkCalls).toBe(0);
    await open(wrapper);
    expect(fake.checkCalls).toBe(1);
  });

  describe("checks when the popup opens (C3)", () => {
    const found = () => ({ checkedAt: Date.now(), sources: [K8S], dismissed: 0 });

    it.each([
      ["nothing is saved", () => {}, 1],
      ["the saved check found no pack", () => save([]), 1],
      ["a pack is known", () => save([K8S]), 0],
      ["only a set up pack is known", () => save([], ["kubernetes"]), 0],
      ["only a stopped setup is known", () => save([], [], ["kubernetes"]), 0],
    ])("when %s", async (_what, arrange, calls) => {
      arrange();
      fake.checkResult = found();
      const wrapper = render();
      await open(wrapper);
      expect(fake.checkCalls).toBe(calls);
      // With no pack known the page's stream lists may predate the data, so they are read again.
      expect(fake.checkFresh).toEqual(calls ? [true] : []);
    });

    it("says it is checking, with no footer, and still saves once closed (C4)", async () => {
      let finish = () => {};
      fake.checkGate = new Promise<void>((resolve) => (finish = resolve));
      fake.checkResult = found();
      const wrapper = render();
      await open(wrapper);
      const body = find(wrapper, "starter-pack-list-checking");
      expect(body.text()).toContain("Checking your data…");
      expect(body.text()).toContain(
        "Finding the packs that fit the data you already send. This takes a few seconds.",
      );
      expect(body.findComponent(OSpinner).exists()).toBe(true);
      expect(find(wrapper, "starter-pack-list-subtitle").text()).toBe("Checking your data…");
      expect(find(wrapper, "starter-pack-list-checked").exists()).toBe(false);
      expect(find(wrapper, "starter-pack-list-check-again").exists()).toBe(false);
      await find(wrapper, "starter-pack-popup-close-btn").trigger("click");
      finish();
      await flushPromises();
      expect(useBrowserMatches(ORG).copy.value?.sources).toEqual([K8S]);
      await open(wrapper);
      expect(railIds(wrapper)).toEqual(["kubernetes"]);
      expect(fake.checkCalls).toBe(1);
    });

    it("speaks the check and its result through a status region that is there first (C4)", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let finish = () => {};
      fake.checkGate = new Promise<void>((resolve) => (finish = resolve));
      fake.checkResult = found();
      const wrapper = render();
      await chip(wrapper).trigger("click");
      const region = find(wrapper, "starter-pack-list-status");
      expect([region.attributes("role"), region.text()]).toEqual(["status", ""]);
      vi.advanceTimersByTime(100);
      await nextTick();
      expect(region.text()).toBe("Checking your data…");
      expect(find(wrapper, "starter-pack-list-checking").attributes("role")).toBeUndefined();
      vi.useRealTimers();
      finish();
      await flushPromises();
      expect(find(wrapper, "starter-pack-list-status").element).toBe(region.element);
      expect(region.text()).toBe("1 pack fits data you already send");
    });

    it("says a failed first check, and Check Again recovers it (C5)", async () => {
      fake.checkState = "error";
      const wrapper = render();
      await open(wrapper);
      const body = find(wrapper, "starter-pack-list-failed");
      expect(body.text()).toContain("Couldn't check your data");
      expect(body.text()).toContain("Your packs did not load. Nothing was changed.");
      expect(wrapper.text()).not.toContain("No packs match");
      expect(find(wrapper, "starter-pack-list-ask-admin").exists()).toBe(false);
      fake.checkState = "ready";
      fake.checkResult = found();
      await find(wrapper, "starter-pack-list-check-again").trigger("click");
      await flushPromises();
      expect(railIds(wrapper)).toEqual(["kubernetes"]);
    });

    it("asks an admin, with no Check Again, when the reads are refused (C6)", async () => {
      fake.checkState = "refused";
      const wrapper = render();
      await open(wrapper);
      expect(find(wrapper, "starter-pack-list-ask-admin").exists()).toBe(true);
      expect(find(wrapper, "starter-pack-list-check-again").exists()).toBe(false);
      expect(wrapper.text()).not.toContain("No packs match");
    });
  });

  describe("counts the packs left to set up", () => {
    // Storage keeps a copy only for a known user.
    beforeEach(() => appStore.commit("setUserInfo", { email: "me@x.io" }));
    afterEach(() => appStore.commit("setUserInfo", {}));
    const subtitle = (wrapper: VueWrapper) => find(wrapper, "starter-pack-list-subtitle").text();

    it("counts a stopped setup beside a finished one, before any record is read", async () => {
      save([], ["kubernetes"], ["hosts"]);
      // A page load knows only what storage kept.
      resetBrowserMatches();
      const wrapper = render();
      expect(fake.flows.hosts.load).not.toHaveBeenCalled();
      await open(wrapper);
      expect(subtitle(wrapper)).toBe("1 pack fits data you already send");
    });

    it("counts every stopped setup, not only the first", async () => {
      save([K8S], [], ["hosts", "docker"]);
      resetBrowserMatches();
      const wrapper = render();
      await open(wrapper);
      expect(subtitle(wrapper)).toBe("3 packs fit data you already send");
      expect(railIds(wrapper)).toEqual(["kubernetes", "hosts", "docker"]);
    });

    it("counts a pack set up once and stopped again the same before and after its record loads", async () => {
      save([], ["kubernetes", "hosts"], ["hosts"]);
      resetBrowserMatches();
      let release = () => {};
      fake.loadGate = new Promise((done) => (release = done));
      const wrapper = render();
      await open(wrapper);
      expect(subtitle(wrapper)).toBe("1 pack fits data you already send");
      release();
      await flushPromises();
      expect(fake.flows.hosts.record.value.status).toBe("incomplete");
      expect(subtitle(wrapper)).toBe("1 pack fits data you already send");
    });
  });

  it("is hidden in kiosk mode and for an org past onboarding (D10)", () => {
    save([K8S]);
    expect(find(render({ kioskMode: true }), "header-starter-packs-btn").exists()).toBe(false);
    fake.gateRetired.value = true;
    fake.gate.value = false;
    expect(find(render(), "header-starter-packs-btn").exists()).toBe(false);
  });

  it("reads no pack record or plan for an org past onboarding, even with the popup open", async () => {
    save([K8S, HOSTS]);
    fake.gate.value = false;
    const wrapper = render();
    useStarterPackPopup(ORG).openList();
    await flushPromises();
    expect(fake.flows.kubernetes.load).not.toHaveBeenCalled();
    expect(fake.flows.kubernetes.loadPreview).not.toHaveBeenCalled();
    expect(fake.matchers.every(({ checkShared }) => !checkShared.mock.calls.length)).toBe(true);
    wrapper.unmount();
  });

  it("opens the list with every matching pack in catalog order and the first one selected", async () => {
    save([HOSTS, K8S, DOCKER], ["docker"]);
    const wrapper = render();
    await open(wrapper);
    expect(railIds(wrapper)).toEqual(["kubernetes", "hosts", "docker"]);
    expect(find(wrapper, "starter-pack-list-row-done-docker").exists()).toBe(true);
    expect(find(wrapper, "starter-pack-list-row-docker").text()).toContain("Set up 2 h ago");
    expect(find(wrapper, "starter-pack-list-hero").text()).toContain("Kubernetes");
    expect(find(wrapper, "starter-pack-list-subtitle").text()).toBe(
      "2 packs fit data you already send",
    );
  });

  it("badges the first pack only while no pack is set up (D1)", async () => {
    save([K8S, HOSTS]);
    const wrapper = render();
    await open(wrapper);
    expect(find(wrapper, "starter-pack-list-best-start").text()).toBe("Best place to start");
    await find(wrapper, "starter-pack-list-row-hosts").trigger("click");
    expect(find(wrapper, "starter-pack-list-best-start").exists()).toBe(false);
    await find(wrapper, "starter-pack-list-row-kubernetes").trigger("click");
    fake.flows.kubernetes.record.value = { status: "complete" };
    await flushPromises();
    expect(find(wrapper, "starter-pack-list-best-start").exists()).toBe(false);
  });

  it("offers no Not now and no way to hide a pack; the close button is the only way out (D2)", async () => {
    save([K8S, HOSTS]);
    const wrapper = render();
    await open(wrapper);
    expect(wrapper.text()).not.toMatch(/not now/i);
    expect(wrapper.text()).not.toMatch(/hide/i);
    await find(wrapper, "starter-pack-popup-close-btn").trigger("click");
    expect(find(wrapper, "stub-popup").exists()).toBe(false);
  });

  it("swaps the right pane on a rail click and fills the tiles from the summaries", async () => {
    save([K8S, HOSTS]);
    const wrapper = render();
    await open(wrapper);
    expect(find(wrapper, "starter-pack-list-tile-summary-alert").text()).toBe(
      "Crash loops, OOM kills, node memory and cluster capacity",
    );
    await find(wrapper, "starter-pack-list-row-hosts").trigger("click");
    expect(find(wrapper, "starter-pack-list-hero").text()).toContain("Hosts");
    expect(find(wrapper, "starter-pack-list-tile-savedView").text()).toContain("None in this pack");
  });

  it("falls back to the item names on a tile with no summary, and shows Library severity", async () => {
    save([K8S]);
    const wrapper = render();
    await open(wrapper);
    const flow = fake.flows.kubernetes;
    flow.pack.tileSummaries = undefined;
    flow.preview.value = {
      severities: { "k8s/pod_crashloop_backoff": "critical", "k8s/pod_oom_killed": "warning" },
    };
    await find(wrapper, "starter-pack-list-row-kubernetes").trigger("click");
    await flushPromises();
    expect(find(wrapper, "starter-pack-list-tile-summary-alert").text()).toBe(
      "Pod Crashloop Backoff, Pod Oom Killed",
    );
    const badges = find(wrapper, "starter-pack-list-tile-severity").findAll(
      '[data-test^="starter-pack-list-tile-severity-"]',
    );
    expect(badges.map((badge) => badge.text())).toEqual(["1 critical", "1 warning"]);
    expect(badges[0].classes()).toContain("bg-badge-error-soft-bg");
    expect(badges[1].classes()).toContain("bg-badge-warning-soft-bg");
  });

  it("goes from the list to the pack and back, and Back keeps that pack selected", async () => {
    save([K8S, HOSTS]);
    const wrapper = render();
    await open(wrapper);
    await find(wrapper, "starter-pack-list-row-hosts").trigger("click");
    expect(find(wrapper, "starter-pack-list-primary-btn").text()).toBe("Review Pack");
    await find(wrapper, "starter-pack-list-primary-btn").trigger("click");
    expect(find(wrapper, "starter-pack-list").exists()).toBe(true);
    expect(find(wrapper, "starter-pack-list-primary-btn").attributes("disabled")).toBeDefined();
    fake.flows.hosts.previewState.value = "ready";
    await flushPromises();
    expect((await pane(wrapper, "pane-hosts")).attributes("data-back")).toBe("true");
    await find(wrapper, "pane-back").trigger("click");
    expect(find(wrapper, "starter-pack-list").exists()).toBe(true);
    expect(find(wrapper, "starter-pack-list-hero").text()).toContain("Hosts");
  });

  it("opens a set-up pack's View Pack from the list", async () => {
    save([HOSTS], ["kubernetes"]);
    const wrapper = render();
    await open(wrapper);
    await find(wrapper, "starter-pack-list-row-kubernetes").trigger("click");
    expect(find(wrapper, "starter-pack-list-primary-btn").text()).toBe("View Pack");
    await find(wrapper, "starter-pack-list-primary-btn").trigger("click");
    expect((await pane(wrapper, "pane-kubernetes")).exists()).toBe(true);
  });

  it("offers Finish on a stopped setup wherever the list offers Set up, and View Pack while it runs", async () => {
    save([HOSTS]);
    fake.records.hosts = { status: "incomplete", items: [] };
    const wrapper = render();
    await open(wrapper);
    await flushPromises();
    expect(find(wrapper, "starter-pack-list-primary-btn").text()).toBe("Finish");
    fake.flows.hosts.record.value = { status: "incomplete", items: [], installedBy: "o@x" };
    await nextTick();
    expect(find(wrapper, "starter-pack-list-primary-btn").text()).toBe("Finish");
    // The list never gates Set up on permission; the drawer says when the user may not.
    fake.flows.hosts.forbidden.value = true;
    await nextTick();
    expect(find(wrapper, "starter-pack-list-primary-btn").text()).toBe("Finish");
    fake.flows.hosts.runningBy.value = "o@x";
    await nextTick();
    expect(find(wrapper, "starter-pack-list-primary-btn").text()).toBe("View Pack");
  });

  it("keeps a pack whose setup runs elsewhere on the list, counted as not set up", async () => {
    save([K8S]);
    const wrapper = render();
    await open(wrapper);
    fake.flows.hosts.record.value = { status: "installing", items: [], installedBy: "o@x" };
    fake.flows.hosts.runningBy.value = "o@x";
    fake.flows.hosts.loaded.value = true;
    await nextTick();
    expect(railIds(wrapper)).toEqual(["kubernetes", "hosts"]);
    expect(find(wrapper, "starter-pack-list-row-hosts").text()).toContain("Setting up…");
    expect(find(wrapper, "starter-pack-list-subtitle").text()).toBe(
      "2 packs fit data you already send",
    );
  });

  it("opens on a pack's review when another surface asks for it", async () => {
    save([K8S, HOSTS]);
    const wrapper = render();
    useStarterPackPopup(ORG).openPack("hosts");
    await flushPromises();
    expect((await pane(wrapper, "pane-hosts")).exists()).toBe(true);
  });

  it("shows progress on the chip while a setup runs, and reopens on Setting up after a close", async () => {
    save([K8S]);
    const wrapper = render();
    await open(wrapper);
    fake.flows.kubernetes.previewState.value = "ready";
    await find(wrapper, "starter-pack-list-primary-btn").trigger("click");
    await flushPromises();
    const flow = fake.flows.kubernetes;
    flow.running.value = true;
    flow.made.value = [{}, {}];
    flow.toCreate.value = [{}, {}, {}, {}];
    await (await pane(wrapper, "pane-close")).trigger("click");
    expect(find(wrapper, "stub-popup").exists()).toBe(false);
    expect(find(wrapper, "header-starter-packs-progress").text()).toContain("2 of 4");
    await open(wrapper);
    expect((await pane(wrapper, "pane-kubernetes")).exists()).toBe(true);
  });

  it("says when nothing matches, keeping Check Again (M7)", async () => {
    save([]);
    fake.checkResult = { checkedAt: Date.now(), sources: [], dismissed: 0 };
    const wrapper = render();
    await open(wrapper);
    expect(find(wrapper, "starter-pack-list-empty").text()).toContain(
      "No packs match your data yet",
    );
    expect(find(wrapper, "starter-pack-list-subtitle").text()).toBe("No packs match yet");
    expect(find(wrapper, "starter-pack-list-primary-btn").exists()).toBe(false);
    expect(find(wrapper, "starter-pack-list-check-again").exists()).toBe(true);
  });

  it("says a failed Check Again in the footer, with the same action to try again", async () => {
    save([K8S]);
    const wrapper = render();
    await open(wrapper);
    fake.checkState = "error";
    await find(wrapper, "starter-pack-list-check-again").trigger("click");
    await flushPromises();
    expect(find(wrapper, "starter-pack-list-checked").text()).toContain(
      "Couldn't check. Try again",
    );
    fake.checkState = "ready";
    fake.checkResult = { checkedAt: Date.now(), sources: [K8S, HOSTS], dismissed: 0 };
    await find(wrapper, "starter-pack-list-check-again").trigger("click");
    await flushPromises();
    expect(find(wrapper, "starter-pack-list-checked").text()).not.toContain("Couldn't check");
    expect(railIds(wrapper)).toEqual(["kubernetes", "hosts"]);
  });

  it("reads each listed pack's record and the selected pack's plan only once the list shows", async () => {
    save([K8S, HOSTS]);
    const wrapper = render();
    expect(fake.flows.kubernetes.load).not.toHaveBeenCalled();
    await open(wrapper);
    expect(fake.flows.kubernetes.load).toHaveBeenCalled();
    expect(fake.flows.hosts.load).toHaveBeenCalled();
    expect(fake.flows.kubernetes.loadPreview).toHaveBeenCalled();
    expect(fake.flows.hosts.loadPreview).not.toHaveBeenCalled();
  });

  it.each(["the list", "the pack itself"])(
    "reads what Home left out of a finished setup when the popup opens on %s",
    async (where) => {
      save([K8S], ["hosts"]);
      const wrapper = render();
      const flow = fake.flows.hosts;
      flow.record.value = fake.records.hosts;
      flow.loaded.value = true;
      flow.detailsPending.value = true;
      const popup = useStarterPackPopup(ORG);
      if (where === "the list") popup.openList();
      else popup.openPack("hosts");
      await flushPromises();
      expect(flow.load).toHaveBeenCalledWith({ shared: true });
      wrapper.unmount();
    },
  );

  it("reads each pack's record once and joins the selected pack's match, however the rail recomputes", async () => {
    let release!: () => void;
    fake.loadGate = new Promise((done) => (release = done));
    save([K8S, HOSTS, DOCKER]);
    const wrapper = render();
    await open(wrapper);
    await find(wrapper, "starter-pack-list-row-hosts").trigger("click");
    await find(wrapper, "starter-pack-list-row-kubernetes").trigger("click");
    release();
    await flushPromises();
    for (const id of ["kubernetes", "hosts", "docker"]) {
      expect(fake.flows[id].load).toHaveBeenCalledTimes(1);
    }
    for (const matcher of fake.matchers) expect(matcher.check).not.toHaveBeenCalled();
    // Each selection joins the pack's shared match; a pack never selected is not matched.
    const joins = (id: string) =>
      fake.matchers
        .filter(({ packId }) => packId === id)
        .reduce((sum, matcher) => sum + matcher.checkShared.mock.calls.length, 0);
    expect([joins("kubernetes"), joins("hosts"), joins("docker")]).toEqual([2, 1, 0]);
  });

  it("plans a pack the browser copy called set up once its record says it is not", async () => {
    let release = () => {};
    fake.loadGate = new Promise((done) => (release = done));
    save([K8S, HOSTS], ["kubernetes"]);
    delete fake.records.kubernetes;
    const wrapper = render();
    await open(wrapper);
    await find(wrapper, "starter-pack-list-row-kubernetes").trigger("click");
    await flushPromises();
    expect(fake.flows.kubernetes.loadPreview).not.toHaveBeenCalled();
    release();
    await flushPromises();
    expect(fake.flows.kubernetes.loadPreview).toHaveBeenCalledTimes(1);
    const shared = fake.matchers.filter(({ packId }) => packId === "kubernetes");
    expect(shared.some((matcher) => matcher.checkShared.mock.calls.length > 0)).toBe(true);
  });

  it("re-runs the selected pack's shared match when it settled on none before the data", async () => {
    save([K8S, HOSTS]);
    const wrapper = render();
    const shared = fake.matchers.filter(({ packId }) => packId === "kubernetes");
    expect(shared).not.toHaveLength(0);
    for (const matcher of shared) matcher.state.value = "none";
    await open(wrapper);
    expect(shared.some((matcher) => matcher.checkShared.mock.calls.length > 0)).toBe(true);
  });

  it("reads the record of a pack a check adds while the list is open", async () => {
    save([K8S]);
    const wrapper = render();
    await open(wrapper);
    expect(fake.flows.hosts.load).not.toHaveBeenCalled();
    save([K8S, HOSTS]);
    await flushPromises();
    expect(fake.flows.hosts.load).toHaveBeenCalledTimes(1);
  });

  describe("asks the gate only when it could show", () => {
    it("asks with no saved copy, except in kiosk mode, and again once the popup opens", async () => {
      render({ kioskMode: true });
      expect(fake.gateEnabled!()).toBe(false);
      const wrapper = render();
      await flushPromises();
      expect([fake.gateEnabled!(), fake.gateAskAgain!()]).toEqual([true, false]);
      await open(wrapper);
      expect(fake.gateAskAgain!()).toBe(true);
      wrapper.unmount();
    });

    it("stays hidden while the gate has no answer", async () => {
      fake.gate.value = false;
      save([K8S, HOSTS]);
      const wrapper = render();
      await flushPromises();
      expect(find(wrapper, "header-starter-packs-btn").exists()).toBe(false);
      fake.gate.value = true;
      await flushPromises();
      expect(chip(wrapper).text()).toBe("Starter packs");
      wrapper.unmount();
    });

    const retire = async () => {
      fake.gateRetired.value = true;
      fake.gate.value = false;
      await flushPromises();
    };

    it("leaves no setup to start in an org that turns out retired while the popup is open", async () => {
      save([K8S]);
      const wrapper = render();
      const popup = useStarterPackPopup(ORG);
      await open(wrapper);
      await find(wrapper, "starter-pack-list-primary-btn").trigger("click");
      expect(popup.opening.value).toBe("kubernetes");
      await retire();
      expect(popup.open.value).toBe(false);
      // The plan the click waited for must not open the review afterwards.
      fake.flows.kubernetes.previewState.value = "ready";
      await flushPromises();
      expect(popup.open.value).toBe(false);
      wrapper.unmount();
    });

    it("closes a review in a retired org, but not a pack that was set up", async () => {
      save([K8S]);
      const wrapper = render();
      const popup = useStarterPackPopup(ORG);
      popup.openPack("kubernetes");
      await retire();
      expect(popup.open.value).toBe(false);
      fake.gateRetired.value = false;
      await flushPromises();
      fake.flows.kubernetes.record.value = { status: "complete" };
      popup.openPack("kubernetes");
      await retire();
      expect(popup.open.value).toBe(true);
      wrapper.unmount();
    });

    it("neither shows progress nor closes a setup that does not hold its claim yet", async () => {
      save([K8S]);
      const wrapper = render();
      const popup = useStarterPackPopup(ORG);
      popup.openPack("kubernetes");
      const flow = fake.flows.kubernetes;
      flow.claimed.value = false;
      flow.running.value = true;
      await flushPromises();
      expect(find(wrapper, "header-starter-packs-progress").exists()).toBe(false);
      expect(chip(wrapper).attributes("aria-label")).toBe("Starter packs");
      await retire();
      expect(popup.open.value).toBe(true);
      flow.claimed.value = true;
      await flushPromises();
      expect(find(wrapper, "header-starter-packs-progress").exists()).toBe(true);
      wrapper.unmount();
    });

    it("asks while a setup runs, even with no saved copy", async () => {
      const wrapper = render();
      fake.flows.kubernetes.running.value = true;
      expect(fake.gateAskAgain!()).toBe(true);
      wrapper.unmount();
    });

    it("forgets the saved copy once the gate answers retired", async () => {
      save([K8S]);
      const wrapper = render();
      fake.gateRetired.value = true;
      await flushPromises();
      expect(useBrowserMatches(ORG).copy.value).toBeNull();
      expect(window.localStorage.length).toBe(0);
      wrapper.unmount();
    });

    it("keeps the chip and the saved copy while a setup runs, retiring once it ends", async () => {
      save([K8S]);
      const wrapper = render();
      fake.flows.kubernetes.running.value = true;
      await flushPromises();
      fake.gateRetired.value = true;
      fake.gate.value = false;
      await flushPromises();
      expect(find(wrapper, "header-starter-packs-btn").exists()).toBe(true);
      expect(useBrowserMatches(ORG).copy.value).not.toBeNull();
      fake.flows.kubernetes.running.value = false;
      await flushPromises();
      expect(find(wrapper, "header-starter-packs-btn").exists()).toBe(false);
      expect(useBrowserMatches(ORG).copy.value).toBeNull();
      wrapper.unmount();
    });

    it("keeps the saved copy while the gate does not answer retired", async () => {
      save([K8S]);
      fake.gate.value = false;
      const wrapper = render();
      await flushPromises();
      expect(useBrowserMatches(ORG).copy.value).not.toBeNull();
      wrapper.unmount();
    });
  });
});
