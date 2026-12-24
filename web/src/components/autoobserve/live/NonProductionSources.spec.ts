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
import { defineComponent, h } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { queryClient } from "@/composables/query/queryClient";
import autoobserve, { type NonProductionSource } from "@/services/autoobserve";
import config from "@/aws-exports";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import NonProductionSources from "./NonProductionSources.vue";
import { usePagingSetting } from "./usePagingSetting";
import { autoobserveKeys } from "@/services/autoobserve.querykeys";

vi.mock("@/services/autoobserve", () => ({
  default: { pagingSettings: vi.fn(), setPagingSettings: vi.fn(), review: vi.fn() },
}));

const get = vi.mocked(autoobserve.pagingSettings);
const put = vi.mocked(autoobserve.setPagingSettings);
const review = vi.mocked(autoobserve.review);

const E = (by: NonProductionSource["by"], value: string): NonProductionSource => ({ by, value });
const settings = (non_production_sources: NonProductionSource[]) =>
  ({ data: { page_on_stop: true, available: true, non_production_sources } }) as never;
const httpError = (status: number) => ({ response: { status, data: {} } });
const row = (page_on_stop: boolean, available: boolean, list: NonProductionSource[]) => ({
  page_on_stop,
  available,
  non_production_sources: list,
});
function deferred() {
  let resolve!: (v: unknown) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise((res, rej) => ((resolve = res), (reject = rej)));
  return { promise, resolve, reject };
}
const member = (stream_name: string, source_key?: string) => ({
  stream_type: "logs",
  stream_name,
  source_key,
});

const g = (key: string, named: Record<string, unknown> = {}, plural?: number) =>
  String(plural === undefined ? i18n.global.t(key, named) : i18n.global.t(key, named, plural));
const t = (key: string, named: Record<string, unknown> = {}, plural?: number) =>
  g(`autoobserveLive.paging.sources.${key}`, named, plural);
const typed = (by: NonProductionSource["by"], value: string) =>
  `${t(`types.${by}`)}${value}`.replace(/\s+/g, "");

const originalOrg = store.state.selectedOrganization;
const originalBuild = config.isEnterprise;
let wrapper: VueWrapper | undefined;

const sel = (name: string) => `[data-test="autoobserve-paging-sources-${name}"]`;
const texts = (name: string) => wrapper!.findAll(sel(name)).map((n) => n.text());
const status = () => wrapper!.find(sel("status"));
const valueInput = () => wrapper!.find(`${sel("value")} input`);
const options = () =>
  [...document.body.querySelectorAll(sel("value-option"))].map((o) => o.textContent?.trim());
// The open list's text, without the scrollbar style reka-ui renders into it.
const listbox = () =>
  document.body.querySelector('[role="listbox"]')?.textContent?.split("/*")[0].trim();

async function mountWith(list: NonProductionSource[]) {
  get.mockResolvedValue(settings(list));
  wrapper = mount(NonProductionSources, {
    attachTo: document.body,
    global: { plugins: [i18n, store] },
  });
  await flushPromises();
}

async function openAdd(by?: NonProductionSource["by"]) {
  await wrapper!.find(sel("add")).trigger("click");
  await flushPromises();
  if (by) {
    wrapper!.findComponent(OSelect).vm.$emit("update:modelValue", by);
    await flushPromises();
  }
}

async function type(text: string) {
  await valueInput().setValue(text);
  await flushPromises();
}

describe("NonProductionSources", () => {
  beforeEach(() => {
    get.mockReset();
    put.mockReset();
    review.mockReset();
    review.mockResolvedValue({ data: { cohorts: [] } } as never);
    queryClient.clear();
    config.isEnterprise = "true";
    store.commit("setSelectedOrganization", { ...originalOrg, identifier: "demo-org" });
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    document.body.innerHTML = "";
    config.isEnterprise = originalBuild;
    store.commit("setSelectedOrganization", originalOrg);
  });

  it.each([
    { list: [], empty: true, groups: [], rows: [] },
    {
      list: [E("namespace", "common-dev")],
      empty: false,
      groups: [],
      rows: [typed("namespace", "common-dev")],
    },
    {
      list: [E("stream_prefix", "omp_"), E("namespace", "qa"), E("stream_prefix", "devbox_")],
      empty: false,
      groups: [
        t("group", { type: t("types.namespace"), count: 1 }),
        t("group", { type: t("types.stream_prefix"), count: 2 }),
      ],
      rows: ["qa", "devbox_", "omp_"],
    },
  ])("$list.length entries: one line, one typed row, or groups in type order", async (c) => {
    await mountWith(c.list);
    expect(wrapper!.find(sel("empty")).exists()).toBe(c.empty);
    expect(texts("group-title")).toEqual(c.groups);
    expect(texts("row").map((r) => r.replace(/\s+/g, ""))).toEqual(c.rows);
    expect(status().text()).toBe("");
  });

  it("adds a suggestion: most pages first, one page per cohort, listed values left out, saved before the row shows", async () => {
    review.mockResolvedValue({
      data: {
        cohorts: [
          { decision_kind: "stream_silence", members: [member("a", "c1/staging/api")] },
          { decision_kind: "stream_silence", members: [member("f", "c1/staging/web")] },
          {
            decision_kind: "stream_drop",
            members: [
              member("b", "c1/qa/web"),
              member("c", "c2/qa/web"),
              member("g", "c2/qa/db"),
              member("d", "/old/x"),
            ],
          },
          { decision_kind: "service_errors", members: [member("e", "c1/ignored/x")] },
        ],
      },
    } as never);
    await mountWith([E("namespace", "old")]);
    let resolve: (v: unknown) => void = () => {};
    put.mockReturnValue(new Promise((r) => (resolve = r)) as never);
    await openAdd();
    expect(document.activeElement).toBe(valueInput().element);
    expect(options()).toEqual([
      `staging${t("suggestion", { count: 2 }, 2)}`,
      `qa${t("suggestion", {}, 1)}`,
    ]);
    (document.body.querySelectorAll(sel("value-option"))[1] as HTMLElement).click();
    await flushPromises();
    await wrapper!.find(sel("confirm")).trigger("click");
    expect(put).toHaveBeenCalledWith("demo-org", {
      non_production_sources: [E("namespace", "old"), E("namespace", "qa")],
    });
    expect(wrapper!.find(sel("confirm")).attributes("aria-busy")).toBe("true");
    expect(texts("row")).toHaveLength(1);
    resolve(settings([E("namespace", "old"), E("namespace", "qa")]));
    await flushPromises();
    expect(texts("row")).toEqual(["old", "qa"]);
    expect(wrapper!.find(sel("form")).exists()).toBe(false);
  });

  it("suggests a stream's first name token with its separator and the full name", async () => {
    review.mockResolvedValue({
      data: { cohorts: [{ decision_kind: "stream_rise", members: [member("omp_sessions")] }] },
    } as never);
    await mountWith([]);
    await openAdd("stream_prefix");
    await valueInput().trigger("click");
    await flushPromises();
    expect(options().map((o) => o?.replace(t("suggestion", {}, 1), ""))).toEqual([
      "omp_",
      "omp_sessions",
    ]);
  });

  it.each([
    { by: "namespace", text: "", error: "empty" },
    { by: "workload", text: "w".repeat(257), error: "long" },
    { by: "stream_prefix", text: "om", error: "prefix" },
    { by: "stream_prefix", text: " omp_ ", error: "duplicate" },
  ] as const)("refuses $by '$text' without saving: $error", async ({ by, text, error }) => {
    await mountWith([E("stream_prefix", "omp_")]);
    await openAdd(by);
    if (text) await type(text);
    await wrapper!.find(sel("confirm")).trigger("click");
    await flushPromises();
    expect(wrapper!.find(`${sel("value")} [role="alert"]`).text()).toBe(t(`errors.${error}`));
    expect(put).not.toHaveBeenCalled();
  });

  it("adds a typed value trimmed, for a source that has not paged yet", async () => {
    await mountWith([]);
    put.mockResolvedValue(settings([E("stream_prefix", "devbox_")]));
    await openAdd("stream_prefix");
    expect(listbox()).toBe(t("noSuggestions"));
    await type("  devbox_ ");
    await wrapper!.find(sel("confirm")).trigger("click");
    await flushPromises();
    expect(put).toHaveBeenCalledWith("demo-org", {
      non_production_sources: [E("stream_prefix", "devbox_")],
    });
    expect(texts("row").map((r) => r.replace(/\s+/g, ""))).toEqual([
      typed("stream_prefix", "devbox_"),
    ]);
  });

  it("shows the suggestions loading, then their failure as help, while typing still works", async () => {
    let fail: (e: unknown) => void = () => {};
    review.mockReturnValue(new Promise((_, r) => (fail = r)) as never);
    await mountWith([]);
    await openAdd();
    expect(listbox()).toBe(t("loading"));
    fail(httpError(403));
    await flushPromises();
    expect(wrapper!.find(sel("value")).text()).toContain(t("suggestionsFailed"));
    await type("qa");
    expect(wrapper!.find(`${sel("value")} [role="alert"]`).exists()).toBe(false);
  });

  it("removes a source after the save returns, busy on that button only", async () => {
    await mountWith([E("namespace", "qa"), E("namespace", "staging")]);
    let resolve: (v: unknown) => void = () => {};
    put.mockReturnValue(new Promise((r) => (resolve = r)) as never);
    const [, staging] = wrapper!.findAll(sel("remove"));
    expect(staging.attributes("aria-label")).toBe(
      t("remove", { type: t("types.namespace"), value: "staging" }),
    );
    await staging.trigger("click");
    expect(put).toHaveBeenCalledWith("demo-org", {
      non_production_sources: [E("namespace", "qa")],
    });
    expect(staging.attributes("aria-busy")).toBe("true");
    expect(texts("row")).toEqual(["qa", "staging"]);
    resolve(settings([E("namespace", "qa")]));
    await flushPromises();
    expect(texts("row").map((r) => r.replace(/\s+/g, ""))).toEqual([typed("namespace", "qa")]);
  });

  it.each([
    {
      status: 403,
      text: g("autoobserveLive.paging.denied", {
        denied: g("insight.decisions.error.denied"),
        askAdmin: g("accessBoundary.denied.askAdmin"),
      }),
    },
    { status: 500, text: g("insight.decisions.error.failed") },
  ])("a $status save keeps the typed value and says so in red", async (c) => {
    await mountWith([]);
    put.mockRejectedValue(httpError(c.status));
    await openAdd();
    await type("qa");
    await wrapper!.find(sel("confirm")).trigger("click");
    await flushPromises();
    expect(status().text()).toBe(c.text);
    expect(status().attributes("role")).toBe("alert");
    expect((valueInput().element as HTMLInputElement).value).toBe("qa");
    expect(texts("row")).toEqual([]);
  });

  it.each([
    {
      name: "the read back succeeds",
      switchEnds: (d: ReturnType<typeof deferred>) => d.resolve({ data: row(false, true, []) }),
      readBack: (d: ReturnType<typeof deferred>) =>
        d.resolve({ data: row(false, true, [E("namespace", "qa")]) }),
      cached: row(false, true, [E("namespace", "qa")]),
    },
    {
      name: "the read back fails",
      switchEnds: (d: ReturnType<typeof deferred>) => d.resolve({ data: row(false, true, []) }),
      readBack: (d: ReturnType<typeof deferred>) => d.reject(httpError(500)),
      cached: row(false, true, [E("namespace", "qa")]),
    },
    {
      name: "an earlier refused switch does not outlive the later list save",
      switchEnds: (d: ReturnType<typeof deferred>) =>
        d.reject({ response: { status: 409, data: { error: "paging_unavailable" } } }),
      readBack: (d: ReturnType<typeof deferred>) => d.reject(httpError(500)),
      cached: row(true, true, [E("namespace", "qa")]),
    },
  ])("a switch and a list save issued together run in order: $name", async (c) => {
    let hooks: ReturnType<typeof usePagingSetting>[] = [];
    const Host = defineComponent({
      setup: () => ((hooks = [usePagingSetting(), usePagingSetting()]), () => h("div")),
    });
    get.mockResolvedValueOnce({ data: row(true, true, []) } as never);
    wrapper = mount(Host, { global: { plugins: [i18n, store] } });
    await flushPromises();
    const [toggle, list, readBack] = [deferred(), deferred(), deferred()];
    put.mockReturnValueOnce(toggle.promise as never).mockReturnValueOnce(list.promise as never);
    get.mockReturnValueOnce(readBack.promise as never);
    const switching = hooks[0].set(false);
    const listing = hooks[1].setSources((l) => [...l, E("namespace", "qa")]);
    await flushPromises();
    expect(put).toHaveBeenCalledTimes(1);
    c.switchEnds(toggle);
    await flushPromises();
    expect(put).toHaveBeenLastCalledWith("demo-org", {
      non_production_sources: [E("namespace", "qa")],
    });
    list.resolve({ data: row(c.cached.page_on_stop, true, [E("namespace", "qa")]) });
    await flushPromises();
    expect([hooks[0].saving.value, hooks[1].sourcesSaving.value]).toEqual([true, true]);
    c.readBack(readBack);
    await Promise.all([switching, listing]);
    await flushPromises();
    expect(queryClient.getQueryData(autoobserveKeys.pagingSettings("demo-org"))).toEqual(c.cached);
    put.mockResolvedValueOnce({ data: c.cached } as never);
    await hooks[1].setSources((l) => [...l, E("namespace", "x")]);
    expect(put).toHaveBeenLastCalledWith("demo-org", {
      non_production_sources: [E("namespace", "qa"), E("namespace", "x")],
    });
  });

  it("at 100 sources, Add source is unavailable and the status line says why", async () => {
    await mountWith(Array.from({ length: 100 }, (_, i) => E("namespace", `ns-${i}`)));
    expect(wrapper!.find(sel("add")).attributes("aria-disabled")).toBe("true");
    expect(status().text()).toBe(t("cap"));
    expect(status().attributes("role")).toBeUndefined();
  });
});
