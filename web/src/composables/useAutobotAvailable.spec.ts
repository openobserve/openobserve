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
import { defineComponent, h, reactive } from "vue";

import store from "@/test/unit/helpers/store";

import { useAutobotAvailable } from "./useAutobotAvailable";

const assistant = vi.hoisted(() => ({ canChat: { value: true } }));
vi.mock("@/composables/assistant", async () => {
  const { computed, reactive: live } = await import("vue");
  const canChat = live(assistant.canChat);
  return {
    useAssistantCapability: () => ({ assistantCanChat: computed(() => canChat.value) }),
  };
});

const mountProbe = () => {
  let available!: ReturnType<typeof useAutobotAvailable>;
  const wrapper = mount(
    defineComponent({
      setup() {
        available = useAutobotAvailable();
        return () => h("div");
      },
    }),
    { global: { plugins: [store] } },
  );
  return { wrapper, available: () => available.value };
};

describe("useAutobotAvailable", () => {
  let zoConfig: Record<string, unknown>;

  beforeEach(() => {
    zoConfig = { ...store.state.zoConfig };
    store.state.zoConfig = { ...zoConfig, ai_enabled: true, features: {} };
    reactive(assistant.canChat).value = true;
  });

  afterEach(() => {
    store.state.zoConfig = zoConfig;
  });

  it("is true once the assistant loads, with AI on, the license offering it and a gate that can chat", async () => {
    const { available } = mountProbe();
    expect(available()).toBe(false);
    await flushPromises();
    expect(available()).toBe(true);
  });

  it("follows the gate as it changes", async () => {
    const { available } = mountProbe();
    await flushPromises();
    reactive(assistant.canChat).value = false;
    expect(available()).toBe(false);
  });

  it.each([
    ["the license locks it", { ai_enabled: true, features: { ai_assistant: "locked" } }],
    ["the license hides it", { ai_enabled: true, features: { ai_assistant: "hidden" } }],
    ["AI is off", { ai_enabled: false, features: {} }],
  ])("is false when %s, as the header shows no chat button", async (_case, config) => {
    store.state.zoConfig = { ...zoConfig, ...config };
    const { available } = mountProbe();
    await flushPromises();
    expect(available()).toBe(false);
  });
});
