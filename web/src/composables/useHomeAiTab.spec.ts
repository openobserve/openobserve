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
import { defineComponent, h, reactive } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import config from "@/aws-exports";
import store from "@/test/unit/helpers/store";

import { useHomeAiTab } from "./useHomeAiTab";

const assistant = vi.hoisted(() => ({ state: { gate: "available", canReadHistory: false } }));
vi.mock("@/composables/assistant", async () => {
  const { computed, reactive: live } = await import("vue");
  const state = live(assistant.state);
  return {
    useAssistantCapability: () =>
      Object.assign(
        computed(() => ({ canReadHistory: state.canReadHistory })),
        { gate: computed(() => state.gate) },
      ),
  };
});

const mountProbe = () => {
  let tab!: ReturnType<typeof useHomeAiTab>;
  mount(
    defineComponent({
      setup() {
        tab = useHomeAiTab();
        return () => h("div");
      },
    }),
    { global: { plugins: [store] } },
  );
  return () => tab.value;
};

describe("useHomeAiTab", () => {
  const saved = { zoConfig: store.state.zoConfig, enterprise: config.isEnterprise };

  beforeEach(() => {
    config.isEnterprise = "true";
    store.state.zoConfig = { ...saved.zoConfig, ai_enabled: true, features: {} };
    reactive(assistant.state).gate = "available";
  });

  afterEach(() => {
    store.state.zoConfig = saved.zoConfig;
    config.isEnterprise = saved.enterprise;
  });

  it("lists the tab once the assistant gate allows it, as Home does", async () => {
    const tab = mountProbe();
    await flushPromises();
    expect(tab()).toEqual({ visible: true, locked: false });
  });

  it("hides the tab on a gate Home hides it for, and on Open Source", async () => {
    reactive(assistant.state).gate = "not_configured";
    const tab = mountProbe();
    await flushPromises();
    expect(tab().visible).toBe(false);
    reactive(assistant.state).gate = "available";
    config.isEnterprise = "false";
    expect(tab().visible).toBe(false);
  });

  it("keeps the tab, locked, when the license lacks the assistant", async () => {
    store.state.zoConfig = {
      ...saved.zoConfig,
      ai_enabled: true,
      features: { ai_assistant: "locked" },
    };
    reactive(assistant.state).gate = "not_configured";
    const tab = mountProbe();
    await flushPromises();
    expect(tab()).toEqual({ visible: true, locked: true });
  });
});
