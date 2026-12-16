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

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { markFullConfigLoaded } from "@/composables/useFullConfigLoad";
import { flushPromises, mount } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import config from "@/aws-exports";
import OPopover from "@/lib/overlay/Popover/OPopover.vue";
import AiMemoryPanel from "./AiMemoryPanel.vue";

const mountPanel = () =>
  mount(AiMemoryPanel, {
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

  it("opens on its own body, not on a control whose tooltip would take the first Escape (#37)", async () => {
    store.state.zoConfig.features = { ...features, ai_toolsets: "enabled" };
    store.state.zoConfig.is_org_admin = true;
    const anchor = document.createElement("div");
    document.body.append(anchor);
    const wrapper = mount(AiMemoryPanel, {
      props: { anchor, open: true },
      attachTo: document.body,
      global: {
        plugins: [i18n, store],
        provide: { store },
        stubs: { AiMemoryEditor: { template: '<div><slot name="actions" /></div>' } },
      },
    });
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const body = document.querySelector<HTMLElement>('[data-test="ai-memory-panel"]')!;
    expect(document.activeElement).toBe(body);
    expect(document.querySelector('[data-test="ai-memory-panel-link"]')).not.toBeNull();
    body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await flushPromises();
    expect(wrapper.emitted("update:open")).toEqual([[false]]);
    wrapper.unmount();
    anchor.remove();
  });

  it("hands its focus return to the host, which knows the control that opened it (#37)", () => {
    store.state.zoConfig.features = { ...features, ai_toolsets: "enabled" };
    const wrapper = mountPanel();
    const event = new Event("focus", { cancelable: true });
    wrapper.findComponent(OPopover).vm.$emit("close-auto-focus", event);
    expect(wrapper.emitted("close-auto-focus")).toEqual([[event]]);
  });

  it("renders nothing when the license locks or hides toolsets", () => {
    for (const state of ["locked", "hidden"]) {
      store.state.zoConfig.features = { ...features, ai_toolsets: state };
      expect(mountPanel().find('[data-test="ai-memory-panel-btn"]').exists()).toBe(false);
    }
  });
});
