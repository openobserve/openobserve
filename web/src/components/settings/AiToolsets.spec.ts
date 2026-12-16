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
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";

import { fakeAssistant } from "@/components/ai-assistant/__tests__/fakeAssistant";
import FeatureLockBoundary from "@/components/common/FeatureLockBoundary.vue";

import AiToolsets from "./AiToolsets.vue";
import { settingsHarness } from "./assistant/assistantSettings.test-helpers";

vi.mock("@/composables/assistant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/assistant")>()),
  useAssistantCapability: () => fakeAssistant("available").handle,
}));

let wrapper: ReturnType<typeof mount> | null = null;

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe("AiToolsets under a license lock", () => {
  it.each(["add", "edit"])("shows the locked page, not the %s form", async (action) => {
    const harness = settingsHarness({ features: { ai_assistant: "locked" } });
    await harness.router.push(`/settings/ai_toolsets?action=${action}&id=1`);
    const Locked = defineComponent({
      setup: () => () =>
        h(FeatureLockBoundary, { feature: "ai_assistant" }, { default: () => h(AiToolsets) }),
    });
    wrapper = mount(Locked, { global: { plugins: harness.plugins } });
    await flushPromises();
    expect(wrapper.find('[data-test="page-layout-license-locked"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="ai-toolsets-page-title"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="ai-toolset-form-title"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="ai-toolset-back-btn"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="ai-toolsets-add-btn"]').exists()).toBe(false);
  });
});
