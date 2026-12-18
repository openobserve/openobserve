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
import { flushPromises, mount } from "@vue/test-utils";
import { computed, defineComponent } from "vue";
import { routerKey } from "vue-router";
import { createStore } from "vuex";

import type { AlertLibraryEntry } from "@/types/alertLibrary";

const streams = vi.hoisted(() => ({ list: vi.fn() }));
const evaluate = vi.hoisted(() => vi.fn());

vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStreams: streams.list }),
}));
vi.mock("@/services/alerts", () => ({ default: { evaluate } }));
const open = vi.hoisted(() => vi.fn(() => true));
const loadFile = vi.hoisted(() => vi.fn());
vi.mock("@/composables/alerts/useAlertCreation", () => ({
  useAlertCreation: () => ({ openAlertCreation: open }),
}));
vi.mock("@/composables/alerts/useAlertLibrary", async (importOriginal) => {
  const actual = await importOriginal<{ useAlertLibrary: () => object }>();
  return {
    ...actual,
    useAlertLibrary: () => ({
      ...actual.useAlertLibrary(),
      loadAlertFile: loadFile,
    }),
  };
});
vi.mock("@/utils/alerts/prefill/fromLibrary", () => ({
  buildPrefillFromLibrary: () => ({ streamName: "app", streamType: "logs", source: "library" }),
}));

const optionFor = vi.hoisted(() => vi.fn());
vi.mock("./libraryPaneData", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./libraryPaneData")>();
  return {
    ...actual,
    useStarterScopeOptions: () => {
      const options = actual.useStarterScopeOptions();
      return { ...options, optionFor: (s: never) => optionFor(s) ?? options.optionFor(s) };
    },
  };
});

import OSelect from "@/lib/forms/Select/OSelect.vue";

import AlertLibraryPane from "./AlertLibraryPane.vue";
import LibraryPaneRow from "./LibraryPaneRow.vue";
import StarterScopeSelect from "./StarterScopeSelect.vue";
import { installFakeIntersectionObserver } from "@/test/unit/helpers/intersectionObserverFake";
import { orderRows, selectAllNext, useLibraryDryRun, useLibraryReadiness } from "./libraryPaneData";

const entry = (id: string, stream: string, severity = "warning", title = id) =>
  ({
    id,
    title,
    severity,
    stream,
    stream_type: "logs",
    pack: "apm",
    required_streams: [stream],
    content_hash: "h",
    path: `${id}.json`,
  }) as unknown as AlertLibraryEntry;

const manifest = {
  format_version: "1.0",
  alert_count: 3,
  packs: [],
  alerts: [entry("apm/a", "app"), entry("apm/b", "app"), entry("apm/c", "missing")],
};

const libraryStore = (cached: object | null) =>
  createStore({
    state: {
      selectedOrganization: { identifier: "org1" },
      zoConfig: {},
      alertLibrary: {
        manifest: cached,
        lastFetched: cached ? Date.now() : null,
        cacheExpiry: 1e9,
        fileCache: {},
      },
    },
    mutations: { setAlertLibraryManifest: () => undefined },
  });

describe("AlertLibraryPane", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    loadFile.mockResolvedValue({ alert_type: "scheduled", name: "a", stream_name: "app" });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("down")));
  });

  it.each([
    { name: "the ready total once readiness is known", cached: manifest, list: ["app"], count: 2 },
    { name: "0 when nothing matches", cached: manifest, list: ["other"], count: 0 },
    { name: "no count when the catalogue is down", cached: null, list: ["app"], count: null },
    { name: "no count while the streams load", cached: manifest, list: null, count: null },
  ])("counts $name", async ({ cached, list, count }) => {
    streams.list.mockReturnValue(
      list
        ? Promise.resolve({ list: list.map((name) => ({ name, stream_type: "logs" })) })
        : new Promise(() => undefined),
    );
    let readiness!: ReturnType<typeof useLibraryReadiness>;
    mount(
      defineComponent({
        setup: () => {
          readiness = useLibraryReadiness(() => "scheduled");
          readiness.load();
          return () => null;
        },
      }),
      { global: { plugins: [libraryStore(cached)] } },
    );
    await flushPromises();
    expect(readiness.count.value).toBe(count);
  });

  it("gives up on a dry run that never answers, so its row stops loading", async () => {
    vi.useFakeTimers();
    evaluate.mockImplementation(
      (_org, _body, _folder, signal: AbortSignal) =>
        new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("x")))),
    );
    let run!: ReturnType<typeof useLibraryDryRun>;
    const store = createStore({ state: {} });
    mount(
      defineComponent({
        setup: () => {
          run = useLibraryDryRun(
            computed(() => "org1"),
            () => "ops",
          );
          return () => null;
        },
      }),
      { global: { plugins: [store] } },
    );
    run.request("k", async () => ({}) as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(evaluate.mock.calls.at(-1)?.[2]).toBe("ops");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(run.verdicts.value.k).toEqual({ state: "failed", reason: null });
    vi.useRealTimers();
  });

  it("puts the alerts the org already runs last, hottest first otherwise", () => {
    const rows = [
      entry("w", "s", "warning", "a"),
      entry("mine", "s", "critical", "b"),
      entry("c", "s", "critical", "c"),
    ];
    expect(orderRows(rows, { mine: [{}] })).toEqual(["c", "w", "mine"]);
  });

  it.each([
    {
      name: "ticks every row in view, keeping a pick from elsewhere",
      from: ["x", "a"],
      to: ["x", "a", "b"],
    },
    { name: "unticks the view once all of it is ticked", from: ["x", "a", "b"], to: ["x"] },
  ])("select all $name", ({ from, to }) => {
    expect(selectAllNext(from, ["a", "b"])).toEqual(to);
  });

  const push = vi.fn();
  const currentRoute = { value: { name: "addAlert" } };
  const mountFill = async (fillHere: boolean, extra: Record<string, unknown> = {}) => {
    streams.list.mockResolvedValue({ list: [{ name: "app", stream_type: "logs" }] });
    const w = mount(AlertLibraryPane, {
      props: { alertType: "scheduled", selected: [], pickOnly: true, fillHere, ...extra },
      global: {
        plugins: [libraryStore(manifest)],
        provide: { [routerKey as symbol]: { push, currentRoute } },
        stubs: { LibraryDetail: { template: '<div data-test="detail-stub" />' } },
      },
    });
    await flushPromises();
    return w;
  };
  const rowOpen = '[data-test="alert-starter-library-row-open-apm/a"]';

  it("without fillHere a row click routes to the form", async () => {
    const w = await mountFill(false);
    await w.get(rowOpen).trigger("click");
    await flushPromises();
    expect(w.emitted("pick")).toBeUndefined();
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("a row whose file arrives after the pane closed opens nothing", async () => {
    const w = await mountFill(false);
    let arrive: (file: unknown) => void = () => {};
    loadFile.mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    await w.get(rowOpen).trigger("click");
    w.unmount();
    arrive({ alert_type: "scheduled", name: "a", stream_name: "app" });
    await flushPromises();
    expect(open).not.toHaveBeenCalled();
  });

  it("Apply to Form fills nothing when the user goes back while the file loads", async () => {
    const w = await mountFill(true);
    await w.setProps({
      detail: null,
      "onUpdate:detail": (v: unknown) => w.setProps({ detail: v as null }),
    });
    await w.get(rowOpen).trigger("click");
    await flushPromises();
    let arrive: (file: unknown) => void = () => {};
    loadFile.mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    const applied = (w.vm as unknown as { apply: () => Promise<void> }).apply();
    await w.setProps({ detail: null });
    arrive({ alert_type: "scheduled", name: "a", stream_name: "app" });
    await applied;
    expect(w.emitted("pick")).toBeUndefined();
  });

  it("a second alert applied while the first still loads is the one that fills the form", async () => {
    const w = await mountFill(true);
    await w.setProps({
      detail: null,
      "onUpdate:detail": (v: unknown) => w.setProps({ detail: v as null }),
    });
    const apply = (w.vm as unknown as { apply: () => Promise<void> }).apply;
    const arrive: Array<(file: unknown) => void> = [];
    await w.get(rowOpen).trigger("click");
    loadFile.mockImplementation(() => new Promise((resolve) => arrive.push(resolve)));
    const first = apply();
    await w.setProps({ detail: null });
    await w.get(rowOpen.replace("apm/a", "apm/b")).trigger("click");
    const second = apply();
    arrive.at(-1)!({ alert_type: "scheduled", name: "b", stream_name: "app" });
    await second;
    arrive.forEach((done) => done({ alert_type: "scheduled", name: "a", stream_name: "app" }));
    await first;
    expect(w.emitted("pick")).toHaveLength(1);
  });

  it("a double click on Apply to Form fills the form once", async () => {
    const w = await mountFill(true);
    await w.setProps({
      detail: null,
      "onUpdate:detail": (v: unknown) => w.setProps({ detail: v as null }),
    });
    const apply = (w.vm as unknown as { apply: () => Promise<void> }).apply;
    await w.get(rowOpen).trigger("click");
    let arrive: (file: unknown) => void = () => {};
    loadFile.mockReturnValue(new Promise((resolve) => (arrive = resolve)));
    const first = apply();
    await apply();
    arrive({ alert_type: "scheduled", name: "a", stream_name: "app" });
    await first;
    expect(w.emitted("pick")).toHaveLength(1);
  });

  it("tests rows for every service only, never under one picked service", async () => {
    const Observer = globalThis.IntersectionObserver;
    vi.stubGlobal("IntersectionObserver", undefined);
    evaluate.mockReturnValue(new Promise(() => undefined));
    const holds = { logs: new Set(["app"]), metrics: new Set(), traces: new Set() };
    optionFor.mockReturnValue({ streams: holds });
    streams.list.mockResolvedValue({
      list: [{ name: "app", stream_type: "logs", stats: { doc_time_max: Date.now() * 1000 } }],
    });
    const w = mount(AlertLibraryPane, {
      props: {
        alertType: "scheduled",
        selected: [],
        scope: { kind: "service", service: "checkout", dimensions: { svc: "checkout" } },
      },
      global: { plugins: [libraryStore(manifest)] },
    });
    await flushPromises();
    const verdicts = () => w.findAllComponents(LibraryPaneRow).map((r) => r.props("verdict"));
    expect([verdicts(), evaluate.mock.calls.length]).toEqual([[null, null], 0]);

    await w.setProps({ scope: { kind: "all" } });
    await flushPromises();
    expect([verdicts(), evaluate.mock.calls.length]).toEqual([["pending", "pending"], 2]);
    w.unmount();
    vi.stubGlobal("IntersectionObserver", Observer);
    optionFor.mockReset();
  });

  it("tests no row that left the screen before its turn, and tests it when it is back", async () => {
    const fake = installFakeIntersectionObserver();
    const ends: (() => void)[] = [];
    evaluate.mockImplementation(
      () => new Promise((_, reject) => ends.push(() => reject(new Error("x")))),
    );
    streams.list.mockResolvedValue({
      list: [{ name: "app", stream_type: "logs", stats: { doc_time_max: Date.now() * 1000 } }],
    });
    const ids = ["q/1", "q/2", "q/3", "q/4", "q/5"];
    const w = mount(AlertLibraryPane, {
      props: { alertType: "scheduled", selected: [] },
      global: {
        plugins: [libraryStore({ ...manifest, alerts: ids.map((id) => entry(id, "app")) })],
      },
    });
    await flushPromises();
    const show = async (index: number, on: boolean) => {
      fake.setVisible(w.findAllComponents(LibraryPaneRow)[index].element, on);
      await flushPromises();
    };
    for (const index of [0, 1, 2, 3, 4]) await show(index, true);
    expect(evaluate).toHaveBeenCalledTimes(3);
    await show(3, false);
    ends.forEach((end) => end());
    await flushPromises();
    expect(evaluate).toHaveBeenCalledTimes(4);
    await show(3, true);
    expect(evaluate).toHaveBeenCalledTimes(5);
    w.unmount();
    fake.restore();
  });

  it("a row click opens the form in the folder on screen", async () => {
    const w = await mountFill(false, { folder: "payments" });
    await w.get(rowOpen).trigger("click");
    await flushPromises();
    expect(open).toHaveBeenCalledWith(expect.anything(), { folder: "payments" });
  });

  it.each([
    {
      from: "addAlert",
      to: {
        name: "alertList",
        query: { alert_id: "id1", action: "update", name: undefined, org_identifier: "org1" },
      },
    },
    {
      from: "alertList",
      to: {
        name: "editAlert",
        params: { alert_id: "id1" },
        query: { org_identifier: "org1" },
      },
    },
  ])(
    "Open on an alert you already have, from $from, lands on a fresh form",
    async ({ from, to }) => {
      currentRoute.value.name = from;
      const w = await mountFill(false);
      w.findComponent(LibraryPaneRow).vm.$emit("open-existing", "id1");
      await flushPromises();
      expect(push.mock.calls[0]?.[0]).toEqual(to);
      expect(w.emitted("opened")?.length).toBe(1);
    },
  );

  it("with fillHere a row click emits the entry, and the exposed apply emits pick once", async () => {
    const w = await mountFill(true);
    await w.get(rowOpen).trigger("click");
    await flushPromises();
    expect(w.emitted("pick")).toBeUndefined();
    expect((w.emitted("update:detail")?.[0]?.[0] as { id: string }).id).toBe("apm/a");
    expect(w.find('[data-test="detail-stub"]').exists()).toBe(true);
    await (w.vm as unknown as { apply: () => Promise<void> }).apply();
    await flushPromises();
    expect(w.emitted("pick")?.length).toBe(1);
    expect(w.emitted("update:detail")?.at(-1)).toEqual([null]);
    expect(open).not.toHaveBeenCalled();
  });

  it("clearing the detail returns to the list and keeps the search text", async () => {
    const w = await mountFill(true);
    // Controlled like the host: the parent owns the entry and clears it.
    await w.setProps({
      detail: null,
      "onUpdate:detail": (v: unknown) => w.setProps({ detail: v as null }),
    });
    await w.get('[data-test="alert-starter-library-search"] input').setValue("a");
    await w.get(rowOpen).trigger("click");
    await flushPromises();
    await w.setProps({ detail: null });
    expect(w.find('[data-test="alert-starter-library-detail"]').exists()).toBe(false);
    expect(
      (w.get('[data-test="alert-starter-library-search"] input').element as HTMLInputElement).value,
    ).toBe("a");
    expect(w.emitted("pick")).toBeUndefined();
  });

  describe("drawer pack select and scope fallback", () => {
    const packManifest = {
      ...manifest,
      alerts: [
        entry("apm/a", "app"),
        entry("apm/b", "app"),
        { ...entry("infra/x", "app"), pack: "infra" },
        { ...entry("db/y", "missing"), pack: "db" },
      ],
    };
    const mountPane = async (props: Record<string, unknown> = {}) => {
      streams.list.mockResolvedValue({ list: [{ name: "app", stream_type: "logs" }] });
      const w = mount(AlertLibraryPane, {
        props: { alertType: "scheduled", selected: [], ...props },
        global: { plugins: [libraryStore(packManifest)] },
      });
      await flushPromises();
      return w;
    };
    const rowIds = (w: Awaited<ReturnType<typeof mountPane>>) =>
      w
        .findAll('[data-test^="alert-starter-library-row-open-"]')
        .map((r) => r.attributes("data-test"));

    it("shows the pack select, not chips, when pick-only", async () => {
      const w = await mountPane({ pickOnly: true });
      expect(w.findComponent(OSelect).exists()).toBe(true);
      expect(w.find('[data-test="alert-starter-library-pack-apm"]').exists()).toBe(false);
      const select = w
        .findAllComponents(OSelect)
        .find((c) => c.attributes("data-test") === "alert-starter-library-packs");
      expect(select).toBeTruthy();
    });

    it("keeps the chips when not pick-only", async () => {
      const w = await mountPane();
      expect(w.find('[data-test="alert-starter-library-pack-apm"]').exists()).toBe(true);
    });

    it("lists only packs with rows and filters by the chosen pack", async () => {
      const w = await mountPane({ pickOnly: true });
      const select = w
        .findAllComponents(OSelect)
        .find((c) => c.attributes("data-test") === "alert-starter-library-packs")!;
      const values = (select.props("options") as Array<{ value: string }>).map((o) => o.value);
      expect(values).toEqual(["all", "apm", "infra"]);
      select.vm.$emit("update:modelValue", "infra");
      await flushPromises();
      expect(rowIds(w)).toEqual(["alert-starter-library-row-open-infra/x"]);
    });

    it("falls back to all when the host stream has no library alert", async () => {
      const scope = { kind: "stream", streamType: "logs", streamName: "nothing" };
      const w = await mountPane({ pickOnly: true, scope });
      expect(w.emitted("update:scope")?.at(-1)).toEqual([{ kind: "all" }]);
      expect(w.get('[data-test="alert-starter-library-scope-fallback"]').text()).toContain(
        "nothing",
      );
      await w.setProps({ scope: { kind: "all" } });
      expect(w.find('[data-test="alert-starter-library-scope-fallback"]').exists()).toBe(true);
      await w.setProps({ scope: { kind: "stream", streamType: "logs", streamName: "app" } });
      expect(w.find('[data-test="alert-starter-library-scope-fallback"]').exists()).toBe(false);
    });

    it("does not fall back for a stream the user picked", async () => {
      const w = await mountPane({ pickOnly: true, scope: { kind: "all" } });
      const scopeSelect = w.findComponent(StarterScopeSelect);
      const picked = { kind: "stream", streamType: "logs", streamName: "nothing" };
      scopeSelect.vm.$emit("update:modelValue", picked);
      await w.setProps({ scope: picked });
      await flushPromises();
      expect(w.emitted("update:scope")).toEqual([[picked]]);
      expect(w.find('[data-test="alert-starter-library-scope-fallback"]').exists()).toBe(false);
      expect(w.find('[data-test="alert-starter-library-empty"]').exists()).toBe(true);
    });

    it("pick-only scope wording reads count of total for name", async () => {
      const scope = { kind: "stream", streamType: "logs", streamName: "app" };
      const w = await mountPane({ pickOnly: true, scope });
      expect(w.get('[data-test="alert-starter-library-total"]').text()).toMatch(
        /^\d+ of \d+ for app$/,
      );
    });

    it("teleports the more-note into noteTo when given", async () => {
      const host = document.createElement("div");
      document.body.appendChild(host);
      const w = await mountPane({ pickOnly: true, noteTo: host });
      const note = host.querySelector('[data-test="alert-starter-library-more"]');
      expect(note).not.toBeNull();
      expect(w.find('[data-test="alert-starter-library-more"]').exists()).toBe(false);
      host.remove();
    });

    it("compact rows are one flat list with per-row severity", async () => {
      streams.list.mockResolvedValue({ list: [{ name: "app", stream_type: "logs" }] });
      const w = mount(AlertLibraryPane, {
        props: { alertType: "scheduled", selected: [], pickOnly: true },
        global: {
          plugins: [
            libraryStore({
              ...packManifest,
              alerts: [entry("apm/w", "app", "warning"), entry("apm/c1", "app", "critical")],
            }),
          ],
        },
      });
      await flushPromises();
      expect(w.find('[data-test^="alert-starter-library-group-"]').exists()).toBe(false);
      expect(w.findAll('[role="list"]')).toHaveLength(1);
      expect(w.get('[data-test="alert-starter-library-row-severity-apm/w"]').text()).toBe(
        "Warning",
      );
      expect(w.get('[data-test="alert-starter-library-row-severity-apm/c1"]').text()).toBe(
        "Critical",
      );
      expect(w.find('[data-test="alert-starter-library-row-when-apm/w"]').exists()).toBe(true);
    });

    it("compact row line 2 is subject, condition, per and verdict", () => {
      const row = (summary: { per: string[]; condition: string } | null) =>
        mount(LibraryPaneRow, {
          props: {
            entry: entry("apm/a", "up"),
            selected: false,
            openable: true,
            summary,
            summaryPending: false,
            verdict: null,
            own: [],
            pickOnly: true,
            compact: true,
          },
        }).get('[data-test="alert-starter-library-row-when-apm/a"]');
      expect(row({ per: [], condition: "= 0" }).text()).toBe("up = 0");
      expect(row({ per: ["backend"], condition: "> 100" }).text()).toBe("up > 100 per backend");
      expect(row(null).text()).toBe("");
    });

    it("keeps the full row when not pick-only", async () => {
      const w = await mountPane();
      expect(w.find('[data-test="alert-starter-library-row-when-apm/a"]').exists()).toBe(false);
      expect(w.find('[data-test="alert-starter-library-row-severity-apm/a"]').exists()).toBe(false);
    });

    it("filters by severity and hides severities with no rows", async () => {
      streams.list.mockResolvedValue({ list: [{ name: "app", stream_type: "logs" }] });
      const w = mount(AlertLibraryPane, {
        props: { alertType: "scheduled", selected: [], pickOnly: true },
        global: {
          plugins: [
            libraryStore({
              ...packManifest,
              alerts: [entry("apm/a", "app", "critical"), entry("apm/b", "app", "warning")],
            }),
          ],
        },
      });
      await flushPromises();
      const select = w
        .findAllComponents(OSelect)
        .find((c) => c.attributes("data-test") === "alert-starter-library-severity")!;
      const values = (select.props("options") as Array<{ value: string }>).map((o) => o.value);
      expect(values).toEqual(["all", "critical", "warning"]);
      select.vm.$emit("update:modelValue", "critical");
      await flushPromises();
      expect(rowIds(w)).toEqual(["alert-starter-library-row-open-apm/a"]);
      const total = () => w.get('[data-test="alert-starter-library-total"]').text();
      expect(total()).toBe("1 of 2 in Critical");
      const picked = { kind: "stream", streamType: "logs", streamName: "app" };
      w.findComponent(StarterScopeSelect).vm.$emit("update:modelValue", picked);
      await w.setProps({ scope: picked as never });
      expect(total()).toBe("1 of 2 in app · Critical");
    });
  });
});
