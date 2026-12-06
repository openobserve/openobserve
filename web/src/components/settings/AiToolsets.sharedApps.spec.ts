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

import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";

import { fakeAssistant } from "@/components/ai-assistant/__tests__/fakeAssistant";

import AiToolsets from "./AiToolsets.vue";
import { settingsHarness } from "./assistant/assistantSettings.test-helpers";

const { fake } = vi.hoisted(() => ({
  fake: {
    current: null as ReturnType<
      typeof import("@/components/ai-assistant/__tests__/fakeAssistant").fakeAssistant
    > | null,
  },
}));

vi.mock("@/composables/assistant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/assistant")>()),
  useAssistantCapability: () => fake.current!.handle,
}));

const ToolsetsTabStub = defineComponent({
  name: "ToolsetsTab",
  setup: () => () => h("div", { "data-test": "toolsets-tab-stub" }),
});
const SharedAppsStub = defineComponent({
  name: "SharedOAuthAppsTab",
  setup: () => () => h("div", { "data-test": "shared-apps-tab-stub" }),
});

let wrapper: ReturnType<typeof mount> | null = null;

async function mountPage(zoConfig: Record<string, unknown>, query: Record<string, string> = {}) {
  const h2 = settingsHarness(zoConfig);
  await h2.router.push({ path: "/settings/ai_toolsets", query });
  const w = mount(AiToolsets, {
    global: {
      plugins: h2.plugins,
      stubs: { ToolsetsTab: ToolsetsTabStub, SharedOAuthAppsTab: SharedAppsStub },
    },
    attachTo: document.body,
  });
  await flushPromises();
  return { w, router: h2.router };
}

beforeEach(() => {
  fake.current = fakeAssistant("available", { isAdmin: true });
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe("AiToolsets shared OAuth apps view", () => {
  it("offers the view in the _meta org, and opens it from ?view=shared_apps", async () => {
    const { w } = await mountPage({ meta_org: "acme" }, { view: "shared_apps" });
    wrapper = w;
    expect(w.find('[data-test="ai-toolsets-view-shared-apps"]').exists()).toBe(true);
    expect(w.find('[data-test="shared-apps-tab-stub"]').exists()).toBe(true);
    expect(w.find('[data-test="toolsets-tab-stub"]').exists()).toBe(false);
  });

  it("opens on the toolsets list, and switches with the tab", async () => {
    const { w, router } = await mountPage({ meta_org: "acme" });
    wrapper = w;
    expect(w.find('[data-test="toolsets-tab-stub"]').exists()).toBe(true);
    await w.find('[data-test="ai-toolsets-view-shared-apps"]').trigger("mousedown", { button: 0 });
    await flushPromises();
    expect(router.currentRoute.value.query.view).toBe("shared_apps");
    expect(w.find('[data-test="shared-apps-tab-stub"]').exists()).toBe(true);
    await w.find('[data-test="ai-toolsets-view-toolsets"]').trigger("mousedown", { button: 0 });
    await flushPromises();
    expect(router.currentRoute.value.query.view).toBeUndefined();
    expect(w.find('[data-test="toolsets-tab-stub"]').exists()).toBe(true);
  });

  it("has no such view in any other org, even by URL", async () => {
    const { w } = await mountPage({ meta_org: "_meta" }, { view: "shared_apps" });
    wrapper = w;
    expect(w.find('[data-test="ai-toolsets-view-tabs"]').exists()).toBe(false);
    expect(w.find('[data-test="shared-apps-tab-stub"]').exists()).toBe(false);
    expect(w.find('[data-test="toolsets-tab-stub"]').exists()).toBe(true);
  });

  it("has no such view for a member who is not an admin", async () => {
    fake.current = fakeAssistant("available", { isAdmin: false });
    const { w } = await mountPage({ meta_org: "acme" }, { view: "shared_apps" });
    wrapper = w;
    expect(w.find('[data-test="ai-toolsets-view-tabs"]').exists()).toBe(false);
    expect(w.find('[data-test="shared-apps-tab-stub"]').exists()).toBe(false);
  });
});
