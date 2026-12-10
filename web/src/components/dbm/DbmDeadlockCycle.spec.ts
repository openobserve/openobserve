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
import { createStore } from "vuex";

import config from "@/aws-exports";
import i18n from "@/locales";
import { useHideEnterpriseFeatures } from "@/utils/hideEnterpriseFeatures";
import { raw } from "@/types/i18n";

import DbmDeadlockCycle from "./DbmDeadlockCycle.vue";

vi.mock("@/components/ai-assistant/entry/AiEntryButton.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      props: { dataTest: String },
      setup: (props) => () => h("button", { "data-test": props.dataTest }),
    }),
  };
});

const event = {
  id: "e1",
  timestamp: 0,
  db_system: "postgresql",
  objects: ["orders"],
  participants: [],
};
const aiDoor = { dataTest: "ai-entry-dbm-finding-fix", label: raw("Suggest fix") } as any;

const mountCycle = (features: Record<string, string>) =>
  mount(DbmDeadlockCycle, {
    props: { event: event as any, aiDoor },
    global: {
      plugins: [i18n, createStore({ state: { zoConfig: { features } } })],
      stubs: { DbmDeadlockSide: true },
    },
  });

describe("DbmDeadlockCycle fix button", () => {
  it("keeps the locked Suggest fix button without the license, and the door with it", async () => {
    const locked = mountCycle({ ai_assistant: "locked" });
    await flushPromises();
    expect(locked.find('[data-test="dbm-deadlock-cycle-ask-ai-locked"]').exists()).toBe(true);
    expect(locked.find('[data-test="ai-entry-dbm-finding-fix"]').exists()).toBe(false);

    const enabled = mountCycle({ ai_assistant: "enabled" });
    await flushPromises();
    expect(enabled.find('[data-test="dbm-deadlock-cycle-ask-ai-locked"]').exists()).toBe(false);
    expect(enabled.find('[data-test="ai-entry-dbm-finding-fix"]').exists()).toBe(true);
  });

  describe("hiding Enterprise features", () => {
    const originalIsEnterprise = config.isEnterprise;
    const originalIsCloud = config.isCloud;
    const lockedButton = '[data-test="dbm-deadlock-cycle-ask-ai-locked"]';

    beforeEach(() => {
      localStorage.clear();
      useHideEnterpriseFeatures().setHidden(false);
      config.isEnterprise = "false";
      config.isCloud = "false";
    });

    afterEach(() => {
      useHideEnterpriseFeatures().setHidden(false);
      config.isEnterprise = originalIsEnterprise;
      config.isCloud = originalIsCloud;
    });

    it("keeps the locked Suggest fix button on OSS when not hidden", async () => {
      const wrapper = mountCycle({ ai_assistant: "locked" });
      await flushPromises();
      expect(wrapper.find(lockedButton).exists()).toBe(true);
    });

    it("drops the locked Suggest fix button on OSS when hidden", async () => {
      useHideEnterpriseFeatures().setHidden(true);
      const wrapper = mountCycle({ ai_assistant: "locked" });
      await flushPromises();
      expect(wrapper.find(lockedButton).exists()).toBe(false);
    });

    it("keeps the locked Suggest fix button on an Enterprise build when the flag is set", async () => {
      useHideEnterpriseFeatures().setHidden(true);
      config.isEnterprise = "true";
      const wrapper = mountCycle({ ai_assistant: "locked" });
      await flushPromises();
      expect(wrapper.find(lockedButton).exists()).toBe(true);
    });
  });
});
