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

import { flushPromises, shallowMount } from "@vue/test-utils";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import i18n from "@/locales";
import AdvisorLabelMergeDrawer from "./AdvisorLabelMergeDrawer.vue";
import AdvisorMergeConfig from "./AdvisorMergeConfig.vue";
import type { MergeStep } from "./useRuleSave";

const { labelMerge, save, push } = vi.hoisted(() => ({
  labelMerge: vi.fn(),
  save: vi.fn(),
  push: vi.fn(),
}));

vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: () => ({ push }),
}));
vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("@/services/telemetry_advisor.queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/telemetry_advisor.queries")>()),
  advisorLabelMergeQuery: () => ({ queryKey: ["merge"], queryFn: labelMerge }),
}));
vi.mock("./useRuleSave", () => ({ useRuleSave: () => ({ save, saving: ref(false) }) }));

const view = {
  labels: ["pod"],
  estimate: null,
  history_days: 1,
  objects: [],
  gaps: [],
  searches: { total: 0, naming: 0, keeping_all_labels: 0 },
  hidden_objects: 0,
  unaffected_objects: 0,
};
const write = { id: "r1", target: {}, path: "fleet", fleet: null };
const at = (name: string) => `[data-test="telemetry-advisor-merge-${name}"]`;

async function mountDrawer(step?: MergeStep, answer: Partial<typeof view> = {}) {
  labelMerge.mockResolvedValue({ ...view, ...answer });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = shallowMount(AdvisorLabelMergeDrawer, {
    props: { open: true, stream: "requests_total", labels: ["pod"] },
    global: {
      plugins: [i18n, [VueQueryPlugin, { queryClient }]],
      stubs: {
        ODrawer: { template: '<div><slot /><slot name="footer" /></div>' },
        OButton: { template: "<button><slot /></button>" },
        OText: { template: "<p><slot /></p>" },
        OTruncatedText: { template: "<p><slot /></p>" },
      },
    },
  });
  await flushPromises();
  if (step) wrapper.getComponent(AdvisorMergeConfig).vm.$emit("update:step", step);
  await flushPromises();
  return wrapper;
}

describe("AdvisorLabelMergeDrawer footer", () => {
  afterEach(() => vi.clearAllMocks());

  it.each<[MergeStep["state"], string]>([
    ["checking", "Preparing the configuration"],
    ["failed", "The preview failed"],
  ])("keeps the save button, disabled with the reason, while %s", async (state, reason) => {
    const wrapper = await mountDrawer({ state } as MergeStep);
    expect(wrapper.find(at("save")).attributes("disabled")).toBeDefined();
    expect(wrapper.find(at("blocked")).text()).toContain(reason);
    wrapper.unmount();
  });

  it("saves the rule that is ready, and closes", async () => {
    save.mockResolvedValue(true);
    const wrapper = await mountDrawer({ state: "ready", write } as unknown as MergeStep);
    expect(wrapper.find(at("blocked")).exists()).toBe(false);
    await wrapper.find(at("save")).trigger("click");
    await flushPromises();
    expect(save).toHaveBeenCalledWith(write);
    expect(wrapper.emitted("update:open")?.at(-1)).toEqual([false]);
    wrapper.unmount();
  });

  it("opens the rule that already merges the metric", async () => {
    const wrapper = await mountDrawer({ state: "existing" });
    expect(wrapper.find(at("save")).exists()).toBe(false);
    await wrapper.find(at("open-rule")).trigger("click");
    expect(push).toHaveBeenCalledOnce();
    wrapper.unmount();
  });

  it("offers no save for a metric that cannot be merged", async () => {
    const wrapper = await mountDrawer({ state: "refused" });
    expect(wrapper.find(at("save")).exists()).toBe(false);
    wrapper.unmount();
  });
});

describe("AdvisorLabelMergeDrawer changes", () => {
  afterEach(() => vi.clearAllMocks());

  it("says once that nothing depends on the labels, and what the merge takes away", async () => {
    const wrapper = await mountDrawer();
    expect(wrapper.find(at("loses")).text()).toContain("cannot filter or group new data by pod");
    expect(wrapper.find(at("changes")).text()).toContain("depends on pod");
    expect(wrapper.find(at("searches")).find("li").exists()).toBe(false);
    wrapper.unmount();
  });

  it("lists the saved objects that keep their result", async () => {
    const wrapper = await mountDrawer(undefined, { unaffected_objects: 2 });
    expect(wrapper.find(at("impact-unaffected")).text()).toContain("2 other saved objects");
    wrapper.unmount();
  });
});
