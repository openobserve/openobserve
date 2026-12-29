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
import { flushPromises, mount } from "@vue/test-utils";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import i18n from "@/locales";
import type { AdvisorStreamType, FindingView } from "@/services/telemetry_advisor";
import AdvisorUnusedBanner from "./AdvisorUnusedBanner.vue";
import AdvisorStreamSettingsDrawer from "./AdvisorStreamSettingsDrawer.vue";

const { push, rules } = vi.hoisted(() => ({ push: vi.fn(), rules: vi.fn() }));

vi.mock("@/components/logstream/schema.vue", () => ({ default: { template: "<i />" } }));
vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("@/composables/telemetryAdvisor/useAdvisorRights", () => ({
  useAdvisorRights: () => ({ canPost: ref(true) }),
}));
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: () => ({ push }),
}));
vi.mock("@/services/telemetry_advisor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/telemetry_advisor")>();
  return { ...actual, default: { ...actual.default, rules } };
});

const passThrough = { template: "<div><slot name='trigger' /><slot /></div>" };
const id = (name: string) => `[data-test="telemetry-advisor-banner-${name}"]`;

async function render(type: AdvisorStreamType, quiet = false) {
  const wrapper = mount(AdvisorUnusedBanner, {
    props: {
      quiet,
      finding: {
        kind: "unused_stream",
        stream_type: type,
        stream_name: "old",
        field: "",
        evidence: "No search",
        ignore: null,
      } as FindingView,
    },
    global: {
      plugins: [i18n, [VueQueryPlugin, { queryClient: new QueryClient() }]],
      stubs: { ODropdown: passThrough, ODropdownItem: { template: "<i><slot /></i>" } },
    },
  });
  await flushPromises();
  return wrapper;
}

describe("AdvisorUnusedBanner", () => {
  afterEach(() => vi.clearAllMocks());

  it("shows Drop as the one button for an unused metric and the rest in the menu", async () => {
    rules.mockResolvedValue({ data: [] });
    const wrapper = await render("metrics");
    expect(wrapper.get(id("drop")).element.tagName).toBe("BUTTON");
    expect(wrapper.get(id("retention")).element.tagName).toBe("I");
    expect(wrapper.get(id("ignore")).element.tagName).toBe("I");
    wrapper.unmount();
  });

  it("links to the Applied tab instead of Drop once the drop is tracked", async () => {
    rules.mockResolvedValue({
      data: [{ kind: "stream", stream_type: "metrics", stream_name: "old", stream_deleted: false }],
    });
    const wrapper = await render("metrics");
    expect(wrapper.find(id("drop")).exists()).toBe(false);
    expect(wrapper.find(id("tracked")).exists()).toBe(true);
    await wrapper.get(id("applied")).trigger("click");
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({ query: { org_identifier: "acme", tab: "applied" } }),
    );
    wrapper.unmount();
  });

  it("opens the stream settings drawer on Configuration for Shorten retention", async () => {
    const wrapper = await render("logs");
    expect(wrapper.getComponent(AdvisorStreamSettingsDrawer).props("open")).toBe(false);
    await wrapper.get(id("retention")).trigger("click");
    const drawer = wrapper.getComponent(AdvisorStreamSettingsDrawer);
    expect(drawer.props()).toMatchObject({ open: true, tab: "configuration", stream: "old" });
    expect(push).not.toHaveBeenCalled();
    wrapper.unmount();
  });

  it("keeps every action in the menu when quiet, and reads no rules for a log stream", async () => {
    const wrapper = await render("logs", true);
    expect(wrapper.get(id("retention")).element.tagName).toBe("I");
    expect(wrapper.get(id("unused_stream")).attributes("role")).toBe("status");
    expect(rules).not.toHaveBeenCalled();
    wrapper.unmount();
  });
});
