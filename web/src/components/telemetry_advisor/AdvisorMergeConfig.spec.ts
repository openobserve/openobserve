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

import { ref } from "vue";
import { flushPromises, shallowMount } from "@vue/test-utils";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/locales";
import OCodeBlock from "@/lib/core/Code/OCodeBlock.vue";
import AdvisorFleetPicker from "./AdvisorFleetPicker.vue";
import AdvisorMergeConfig from "./AdvisorMergeConfig.vue";
import type { MergeStep } from "./useRuleSave";

const { previewRule, copyToClipboard } = vi.hoisted(() => ({
  previewRule: vi.fn(),
  copyToClipboard: vi.fn(),
}));

vi.mock("@/utils/clipboard", () => ({ copyToClipboard }));
vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("@/services/telemetry_advisor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/telemetry_advisor")>();
  return { ...actual, default: { ...actual.default, previewRule } };
});

const target = {
  kind: "aggregation",
  stream_type: "metrics",
  stream_name: "requests_total",
  labels: ["pod"],
  window_secs: 30,
};
const preview = (over: Record<string, unknown> = {}, refused: string | null = null) => ({
  data: {
    rule_id: "r1",
    target,
    existing: null,
    collector: {
      not_translatable: refused,
      notes: ["note"],
      snippets: refused ? [] : [{ sender: "otel_collector", yaml: "processors: {}" }],
    },
    ...over,
  },
});
const slot = { template: '<div><slot /><slot name="actions" /></div>' };
const at = (name: string) => `[data-test="telemetry-advisor-merge-config-${name}"]`;

async function mountConfig() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = shallowMount(AdvisorMergeConfig, {
    props: { stream: "requests_total", labels: ["pod"], step: { state: "checking" } },
    global: {
      plugins: [i18n, [VueQueryPlugin, { queryClient }]],
      stubs: { OBanner: slot, OText: slot, OButton: { template: "<button><slot /></button>" } },
    },
  });
  await flushPromises();
  const lastStep = () => wrapper.emitted<[MergeStep]>("update:step")?.at(-1)?.[0];
  const lastWrite = () => {
    const step = lastStep();
    return step?.state === "ready" ? step.write : null;
  };
  return { wrapper, lastStep, lastWrite };
}

describe("AdvisorMergeConfig", () => {
  afterEach(() => previewRule.mockReset());

  it("offers the rule by hand, and as a Fleet draft once a diff was read", async () => {
    previewRule.mockResolvedValue(preview());
    const { wrapper, lastWrite } = await mountConfig();
    expect(lastWrite()).toMatchObject({ id: "r1", target, path: "collector_manual" });
    const fleet = { choice: { config_id: "c", pipeline: "metrics" }, token: { latest_version: 1 } };
    wrapper.getComponent(AdvisorFleetPicker).vm.$emit("update:ready", fleet);
    await flushPromises();
    expect(lastWrite()).toMatchObject({ path: "fleet", fleet });
    wrapper.unmount();
  });

  it("copies the YAML while it is closed, and shows it when it is opened", async () => {
    previewRule.mockResolvedValue(preview());
    const { wrapper } = await mountConfig();
    expect(wrapper.findComponent(OCodeBlock).exists()).toBe(false);
    await wrapper.find(at("yaml-copy")).trigger("click");
    expect(copyToClipboard).toHaveBeenCalledWith("processors: {}", expect.anything());
    await wrapper.find(at("yaml-toggle")).trigger("click");
    expect(wrapper.findComponent(OCodeBlock).props("code")).toBe("processors: {}");
    wrapper.unmount();
  });

  it("keeps the server's condition in view and says how often counts are added up", async () => {
    previewRule.mockResolvedValue(preview());
    const { wrapper } = await mountConfig();
    expect(wrapper.find(at("note")).text()).toBe("note");
    expect(wrapper.text()).toContain("every 30 seconds");
    expect(wrapper.find(at("steps")).text()).toContain("Replace each <your …>");
    expect(wrapper.find(at("steps")).text()).toContain('Click "I\'ve applied it".');
    expect(wrapper.find(at("steps")).text()).toContain("point them at this collector");
    expect(wrapper.find(`${at("steps")} a`).attributes("href")).toContain(
      "/openobserve-collector/",
    );
    wrapper.unmount();
  });

  it("asks to point agents at the gateway, and offers no YAML, for a Fleet configuration", async () => {
    previewRule.mockResolvedValue(preview());
    const { wrapper } = await mountConfig();
    expect(wrapper.find(at("gateway")).exists()).toBe(false);
    const picker = wrapper.getComponent(AdvisorFleetPicker);
    picker.vm.$emit("update:ready", {
      choice: { config_id: "c", pipeline: "metrics" },
      token: { latest_version: 1 },
    });
    await flushPromises();
    expect(wrapper.find(at("gateway")).text()).toContain("point the agents");
    expect(wrapper.find(`${at("gateway")} a`).attributes("href")).toContain(
      "/otel-fleet-collector/",
    );
    expect(wrapper.text()).not.toContain("add the same block by hand");
    for (const manual of ["note", "steps", "yaml-toggle", "yaml-copy"]) {
      expect(wrapper.find(at(manual)).exists()).toBe(false);
    }
    picker.vm.$emit("update:ready", null);
    await flushPromises();
    expect(wrapper.find(at("note")).exists()).toBe(true);
    expect(wrapper.find(at("yaml-copy")).exists()).toBe(true);
    wrapper.unmount();
  });

  it("takes its rule back when it goes, so the drawer cannot save it for other labels", async () => {
    previewRule.mockResolvedValue(preview());
    const { wrapper, lastWrite } = await mountConfig();
    expect(lastWrite()).not.toBeNull();
    wrapper.unmount();
    expect(lastWrite()).toBeNull();
  });

  it.each([
    ["refused", preview({}, "this metric is a gauge"), "this metric is a gauge"],
    ["existing", preview({ existing: { labels: ["node"] } }), "node"],
  ])("offers nothing to save for a metric whose merge is %s", async (banner, answer, text) => {
    previewRule.mockResolvedValue(answer);
    const { wrapper, lastStep } = await mountConfig();
    expect(wrapper.find(at(banner)).text()).toContain(text);
    expect(lastStep()).toEqual({ state: banner });
    wrapper.unmount();
  });

  it("takes the Fleet choice back when a refresh fails, until a fresh preview succeeds", async () => {
    previewRule.mockResolvedValue(preview());
    const { wrapper, lastStep, lastWrite } = await mountConfig();
    const fleet = { choice: { config_id: "c", pipeline: "metrics" }, token: { latest_version: 1 } };
    const pick = async () => {
      wrapper.getComponent(AdvisorFleetPicker).vm.$emit("update:ready", fleet);
      await flushPromises();
    };
    const click = async (name: string) => {
      await wrapper.find(at(name)).trigger("click");
      await flushPromises();
    };
    await pick();
    expect(lastWrite()).toMatchObject({ path: "fleet" });

    previewRule.mockRejectedValue(new Error("down"));
    await click("rerun");
    expect(wrapper.find(at("error")).exists()).toBe(true);
    expect(lastStep()).toEqual({ state: "failed" });

    previewRule.mockResolvedValue(preview());
    await click("retry");
    expect(lastWrite()).toMatchObject({ path: "collector_manual", fleet: null });
    wrapper.unmount();
  });

  it("offers nothing to save while a refresh runs or a Fleet diff loads", async () => {
    previewRule.mockResolvedValue(preview());
    const { wrapper, lastWrite } = await mountConfig();
    const picker = wrapper.getComponent(AdvisorFleetPicker);
    picker.vm.$emit("update:pending", true);
    await flushPromises();
    expect(lastWrite()).toBeNull();
    picker.vm.$emit("update:pending", false);
    await flushPromises();
    expect(lastWrite()).not.toBeNull();
    previewRule.mockReturnValue(new Promise(() => {}));
    await wrapper.find(at("rerun")).trigger("click");
    await flushPromises();
    expect(lastWrite()).toBeNull();
    wrapper.unmount();
  });

  it("measures the metric again on demand, also after an error", async () => {
    previewRule.mockRejectedValue(new Error("down"));
    const { wrapper } = await mountConfig();
    expect(wrapper.find(at("error")).text()).toContain("down");
    previewRule.mockResolvedValue(preview());
    await wrapper.find(at("retry")).trigger("click");
    await flushPromises();
    expect(wrapper.find(at("yaml-copy")).exists()).toBe(true);
    wrapper.unmount();
  });
});
