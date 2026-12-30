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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { markFullConfigLoaded } from "@/composables/useFullConfigLoad";
import { flushPromises, mount } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import config from "@/aws-exports";
import AiMemoryPanel from "./AiMemoryPanel.vue";

const chat = vi.hoisted(() => ({ value: { canChat: "yes" } }));
vi.mock("@/composables/assistant", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/assistant")>()),
  useAssistantCapability: () => chat,
}));

const mountPanel = (props: { row?: boolean } = {}) =>
  mount(AiMemoryPanel, {
    props,
    global: {
      plugins: [i18n, store],
      provide: { store },
      stubs: {
        AiMemoryEditor: { template: "<div><slot name='actions' /></div>" },
        OPopover: { template: "<div><slot name='trigger' /><slot /></div>" },
      },
    },
  });

beforeEach(() => markFullConfigLoaded("default"));

describe("AiMemoryPanel", () => {
  const features = store.state.zoConfig.features;
  const edition = config.isEnterprise;
  beforeEach(() => {
    config.isEnterprise = "true";
  });
  afterEach(() => {
    config.isEnterprise = edition;
    chat.value.canChat = "yes";
    store.state.zoConfig.features = features;
    delete store.state.zoConfig.is_org_admin;
  });

  it.each([
    [true, true],
    [false, false],
    [undefined, false],
  ])("shows the settings link when the org-admin flag is %s: %s", (flag, shown) => {
    store.state.zoConfig.features = { ...features, ai_toolsets: "enabled" };
    store.state.zoConfig.is_org_admin = flag;
    const wrapper = mountPanel();
    expect(wrapper.find('[data-test="ai-memory-panel-link"]').exists()).toBe(shown);
  });

  it("offers the memory button where toolsets are offered and licensed", () => {
    store.state.zoConfig.features = { ...features, ai_toolsets: "enabled" };
    expect(mountPanel().find('[data-test="ai-memory-panel-btn"]').exists()).toBe(true);
  });

  it("renders nothing in an edition without toolsets", () => {
    config.isEnterprise = "false";
    expect(mountPanel().find('[data-test="ai-memory-panel-btn"]').exists()).toBe(false);
  });

  it.each([{ row: false }, { row: true }])(
    "opens on its own body and gives focus back to its button on Escape: %o (#37)",
    async (props) => {
      store.state.zoConfig.features = { ...features, ai_toolsets: "enabled" };
      store.state.zoConfig.is_org_admin = true;
      const wrapper = mount(AiMemoryPanel, {
        props,
        attachTo: document.body,
        global: {
          plugins: [i18n, store],
          provide: { store },
          stubs: { AiMemoryEditor: { template: '<div><slot name="actions" /></div>' } },
        },
      });
      const button = wrapper.get<HTMLElement>('[data-test="ai-memory-panel-btn"]');
      button.element.focus();
      await button.trigger("click");
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 0));
      // The settings link comes first, and its tooltip would take the first Escape.
      const body = document.querySelector<HTMLElement>('[data-test="ai-memory-panel"]')!;
      expect(document.activeElement).toBe(body);
      expect(document.querySelector('[data-test="ai-memory-panel-link"]')).not.toBeNull();
      body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await flushPromises();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(document.querySelector('[data-test="ai-memory-panel"]')).toBeNull();
      expect(document.activeElement).toBe(button.element);
      wrapper.unmount();
    },
  );

  it("names itself in the rail's row, and by its label alone in a header", () => {
    store.state.zoConfig.features = { ...features, ai_toolsets: "enabled" };
    const name = i18n.global.t("aiMemory.header");
    const button = '[data-test="ai-memory-panel-btn"]';
    expect(mountPanel({ row: true }).get(button).text()).toBe(name);
    const icon = mountPanel().get(button);
    expect(icon.text()).toBe("");
    expect(icon.attributes("aria-label")).toBe(name);
  });

  it("leaves no empty row for a user who cannot chat", () => {
    store.state.zoConfig.features = { ...features, ai_toolsets: "enabled" };
    chat.value.canChat = "no";
    expect(mountPanel({ row: true }).find("*").exists()).toBe(false);
  });

  it("renders nothing when the license locks or hides toolsets", () => {
    for (const state of ["locked", "hidden"]) {
      store.state.zoConfig.features = { ...features, ai_toolsets: state };
      expect(mountPanel().find('[data-test="ai-memory-panel-btn"]').exists()).toBe(false);
    }
  });
});
