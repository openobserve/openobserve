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
import { defineComponent, h, ref } from "vue";

import type { AssistantRuntime } from "@/composables/assistant/runtime";
import { setRuntimeHandle } from "@/composables/assistant/runtimeHandle";
import store from "@/test/unit/helpers/store";

import { useAutobotAvailable } from "./useAutobotAvailable";

// The runtime chunk must stay out of whatever page asks.
const loaded = vi.hoisted(() => vi.fn());
vi.mock("@/composables/assistant", () => {
  loaded();
  return {};
});

const canChat = ref(true);
const buildRuntime = () =>
  setRuntimeHandle({ capability: { assistantCanChat: canChat } } as unknown as AssistantRuntime);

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
    canChat.value = true;
  });

  afterEach(() => {
    store.state.zoConfig = zoConfig;
    setRuntimeHandle(null);
  });

  it("is true once the assistant loads, with AI on, the license offering it and a gate that can chat", async () => {
    const { available } = mountProbe();
    await flushPromises();
    expect(available()).toBe(false);
    expect(loaded).not.toHaveBeenCalled();
    buildRuntime();
    expect(available()).toBe(true);
  });

  it("follows the gate as it changes", async () => {
    buildRuntime();
    const { available } = mountProbe();
    canChat.value = false;
    expect(available()).toBe(false);
  });

  it.each([
    ["the license locks it", { ai_enabled: true, features: { ai_assistant: "locked" } }],
    ["the license hides it", { ai_enabled: true, features: { ai_assistant: "hidden" } }],
    ["AI is off", { ai_enabled: false, features: {} }],
  ])("is false when %s, as the header shows no chat button", async (_case, config) => {
    store.state.zoConfig = { ...zoConfig, ...config };
    buildRuntime();
    const { available } = mountProbe();
    expect(available()).toBe(false);
  });
});
