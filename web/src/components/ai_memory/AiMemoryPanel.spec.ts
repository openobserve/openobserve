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

import { afterEach, describe, expect, it, vi } from "vitest";
import { mount } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import AiMemoryPanel from "./AiMemoryPanel.vue";

const gate = vi.hoisted(() => ({ allowed: true }));

vi.mock("@/utils/enterpriseFeatures", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/enterpriseFeatures")>()),
  checkFeatureAccess: () => ({ allowed: gate.allowed, visible: true }),
}));

const mountPanel = () =>
  mount(AiMemoryPanel, {
    global: {
      plugins: [i18n, store],
      provide: { store },
      stubs: { AiMemoryEditor: true },
    },
  });

describe("AiMemoryPanel", () => {
  const features = store.state.zoConfig.features;
  afterEach(() => {
    gate.allowed = true;
    store.state.zoConfig.features = features;
  });

  it("offers the memory button where toolsets are offered and licensed", () => {
    store.state.zoConfig.features = { ...features, ai_toolsets: "enabled" };
    expect(mountPanel().find('[data-test="ai-memory-panel-btn"]').exists()).toBe(true);
  });

  it("renders nothing in an edition without toolsets", () => {
    gate.allowed = false;
    expect(mountPanel().find('[data-test="ai-memory-panel-btn"]').exists()).toBe(false);
  });

  it("renders nothing when the license locks or hides toolsets", () => {
    for (const state of ["locked", "hidden"]) {
      store.state.zoConfig.features = { ...features, ai_toolsets: state };
      expect(mountPanel().find('[data-test="ai-memory-panel-btn"]').exists()).toBe(false);
    }
  });
});
