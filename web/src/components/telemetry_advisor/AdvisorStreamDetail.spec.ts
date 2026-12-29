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

import { reactive, ref } from "vue";
import { flushPromises, shallowMount } from "@vue/test-utils";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/locales";
import AdvisorUnusedBanner from "./AdvisorUnusedBanner.vue";
import AdvisorStreamDetail from "./AdvisorStreamDetail.vue";
import AdvisorStreamSettingsDrawer from "./AdvisorStreamSettingsDrawer.vue";

const { findings, streams, summary, push, replace } = vi.hoisted(() => ({
  findings: vi.fn(),
  streams: vi.fn(),
  summary: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
}));
const route = reactive({
  name: "telemetryAdvisor",
  query: {} as Record<string, string>,
});

vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("@/composables/telemetryAdvisor/useAdvisorRights", () => ({
  useAdvisorRights: () => ({ canPost: ref(true) }),
}));
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRoute: () => route,
  useRouter: () => ({ push, replace }),
}));
vi.mock("@/services/telemetry_advisor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/telemetry_advisor")>();
  return { ...actual, default: { ...actual.default, findings, streams, summary } };
});

const unused = { kind: "unused_stream", finding_key: "u", evidence: "", ignore: null };
const tooMany = { kind: "field_count", finding_key: "f", evidence: "", ignore: null };

function render(items: object[], sub: string) {
  findings.mockResolvedValue({ data: { items, total: items.length } });
  streams.mockResolvedValue({ data: { items: [] } });
  summary.mockResolvedValue({ data: { window_days: 7 } });
  route.query = { tab: "logs", stream: "app", sub };
  const slot = { template: "<div><slot /></div>" };
  return shallowMount(AdvisorStreamDetail, {
    props: { streamType: "logs", stream: "app" },
    global: {
      plugins: [i18n, [VueQueryPlugin, { queryClient: new QueryClient() }]],
      stubs: {
        OTabs: slot,
        OTab: slot,
        OPageLayout: {
          props: ["title", "back"],
          template: `<div><h1>{{ title }}</h1><button data-test="back" @click="back.onClick" />
            <slot name="actions-overflow" /><slot name="header-tabs" /><slot /></div>`,
        },
      },
    },
  });
}
const tabs = (wrapper: ReturnType<typeof render>) =>
  wrapper
    .findAll('[data-test^="telemetry-advisor-sub-"]')
    .map((tab) => tab.attributes("data-test")?.replace("telemetry-advisor-sub-", ""));

describe("AdvisorStreamDetail", () => {
  afterEach(() => vi.clearAllMocks());

  it("draws no tabs until the findings decide them, then keeps Fields for too many fields", async () => {
    const wrapper = render([unused, tooMany], "fields");
    expect(tabs(wrapper)).toEqual([]);
    expect(wrapper.find('[data-test="telemetry-advisor-stream-loading"]').exists()).toBe(true);
    await flushPromises();
    expect(tabs(wrapper)).toEqual(["usage", "fields", "sensitive"]);
    expect(wrapper.getComponent(AdvisorUnusedBanner).props("quiet")).toBe(true);
    expect(replace).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("moves the address to the tab it shows when the asked one is hidden", async () => {
    const wrapper = render([unused], "patterns");
    await flushPromises();
    expect(replace).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ query: expect.objectContaining({ stream: "app", sub: "usage" }) }),
    );
    wrapper.unmount();
  });

  it("is titled by the stream and goes back to the list it was opened from", async () => {
    const wrapper = render([], "usage");
    await flushPromises();
    expect(wrapper.get("h1").text()).toBe("app");
    window.history.replaceState({ back: "/advisor?org_identifier=acme&tab=sensitive" }, "");
    await wrapper.get('[data-test="back"]').trigger("click");
    expect(push).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: { org_identifier: "acme", tab: "sensitive" } }),
    );
    window.history.replaceState(null, "");
    await wrapper.get('[data-test="back"]').trigger("click");
    expect(push).toHaveBeenLastCalledWith(
      expect.objectContaining({ query: { org_identifier: "acme", tab: "logs" } }),
    );
    wrapper.unmount();
  });

  it("keeps the unused banner prominent when the page was opened for it", async () => {
    const wrapper = render([unused], "usage");
    await flushPromises();
    expect(wrapper.getComponent(AdvisorUnusedBanner).props("quiet")).toBe(false);
    wrapper.unmount();
  });

  it("opens the stream settings drawer in place from the header button", async () => {
    const wrapper = render([], "usage");
    await flushPromises();
    const drawer = () => wrapper.getComponent(AdvisorStreamSettingsDrawer);
    expect(drawer().props("open")).toBe(false);
    await wrapper.get('[data-test="telemetry-advisor-stream-settings"]').trigger("click");
    expect(drawer().props()).toMatchObject({ open: true, stream: "app", streamType: "logs" });
    expect(push).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});
