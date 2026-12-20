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
import OForm from "@/lib/forms/Form/OForm.vue";
import OFormInput from "@/lib/forms/Input/OFormInput.vue";
import BillingService from "@/services/billings";

import AssistantAllowanceFloor from "./AssistantAllowanceFloor.vue";
import { settingsHarness } from "./assistantSettings.test-helpers";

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
vi.mock("@/services/billings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/billings")>();
  return { ...actual, default: { ...actual.default, get_ai_usage: vi.fn() } };
});

async function settle() {
  await flushPromises();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await flushPromises();
}

beforeEach(() => {
  fake.current = fakeAssistant("available");
});

afterEach(() => vi.clearAllMocks());

describe("AssistantAllowanceFloor", () => {
  const Host = defineComponent({
    props: { used: { type: Number, required: true } },
    emits: ["below"],
    setup(props, { emit }) {
      return () =>
        h(OForm, { defaultValues: { creditsLimit: 200 } }, () => [
          h(OFormInput, { name: "creditsLimit", type: "number", "data-test": "limit" }),
          h(AssistantAllowanceFloor, {
            org: "child",
            used: props.used,
            field: "creditsLimit",
            "onUpdate:below": (value: boolean) => emit("below", value),
          }),
        ]);
    },
  });

  it("warns below current usage and shows the org's mode", async () => {
    vi.mocked(BillingService.get_ai_usage).mockResolvedValue({
      data: { mode: "pay_as_you_go" },
    } as never);
    const harness = settingsHarness();
    const w = mount(Host, { props: { used: 125 }, global: { plugins: harness.plugins } });
    await settle();
    expect(w.find('[data-test="ai-credits-limit-floor-warning"]').exists()).toBe(false);
    await w.find('[data-test="limit"] input').setValue("100");
    await settle();
    expect(w.find('[data-test="ai-credits-limit-floor-warning"]').text()).toBe(
      "Below current usage (125). The organization is blocked immediately unless paid usage is on.",
    );
    expect(w.emitted("below")!.at(-1)).toEqual([true]);
    expect(BillingService.get_ai_usage).toHaveBeenCalledWith("child");
  });

  it("says the mode is unavailable when that org's usage cannot be read", async () => {
    vi.mocked(BillingService.get_ai_usage).mockRejectedValue(new Error("403"));
    const harness = settingsHarness();
    const w = mount(Host, { props: { used: 0 }, global: { plugins: harness.plugins } });
    await settle();
    await vi.waitFor(() =>
      expect(w.find('[data-test="ai-credits-limit-mode"]').text()).toContain("Mode unavailable"),
    );
  });
});
