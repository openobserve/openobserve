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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, nextTick } from "vue";
import { mount } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import type { RcaThreadView } from "@/components/alerts/rca/useRcaThreadView";
import IncidentThreadPanel from "./IncidentThreadPanel.vue";

const screen = vi.hoisted(() => ({ wide: null as unknown as { value: boolean } }));
vi.mock("@/composables/useBreakpoint", async () => {
  const vue = await import("vue");
  screen.wide = vue.ref(true);
  return { default: () => ({ lgUp: screen.wide }) };
});

const column = { scrollToLatest: vi.fn(), focusComposer: vi.fn(), focusThread: vi.fn() };
const ColumnStub = defineComponent({
  name: "RcaThreadColumn",
  inheritAttrs: false,
  emits: ["open-evidence", "close"],
  setup(_props, { expose }) {
    expose(column);
    return () => null;
  },
});

// The real drawer portals its content away from the wrapper.
const DrawerStub = {
  name: "ODrawer",
  props: ["open"],
  emits: ["update:open"],
  template: `<div v-if="open"><slot /></div>`,
};

const mountPanel = (open: boolean, listeners: Record<string, unknown> = {}) =>
  mount(IncidentThreadPanel, {
    props: { view: { column: {} } as RcaThreadView, open, ...listeners },
    global: { plugins: [i18n, store], stubs: { RcaThreadColumn: ColumnStub, ODrawer: DrawerStub } },
  });

describe("IncidentThreadPanel", () => {
  beforeEach(() => {
    screen.wide.value = true;
  });

  it("shows nothing while closed, and passes the thread's events on while open", () => {
    expect(mountPanel(false).findComponent(ColumnStub).exists()).toBe(false);

    const wrapper = mountPanel(true);
    wrapper.findComponent(ColumnStub).vm.$emit("open-evidence", 3);
    expect(wrapper.emitted("open-evidence")).toEqual([[3]]);
  });

  it.each([
    ["latest", "scrollToLatest"],
    ["composer", "focusComposer"],
    ["thread", "focusThread"],
  ] as const)("brings the %s forward", async (target, method) => {
    column[method].mockClear();
    const wrapper = mountPanel(true);
    await wrapper.vm.focus(target);
    expect(column[method]).toHaveBeenCalledTimes(1);
  });

  it("asks to open before it focuses", async () => {
    const wrapper = mountPanel(false);
    await wrapper.vm.focus("composer");
    expect(wrapper.emitted("update:open")).toEqual([[true]]);
  });

  it("closes from its own button", () => {
    const wrapper = mountPanel(true);
    wrapper.findComponent(ColumnStub).vm.$emit("close");
    expect(wrapper.emitted("update:open")).toEqual([[false]]);
    expect(wrapper.emitted("closed")).toHaveLength(1);
  });

  describe("on a narrow page", () => {
    beforeEach(() => {
      screen.wide.value = false;
    });

    it("is a drawer over the page, not a column", () => {
      const wrapper = mountPanel(true);
      expect(wrapper.find('[data-test="incident-thread-panel"]').exists()).toBe(false);
      expect(wrapper.get('[data-test="incident-thread-drawer"]').exists()).toBe(true);
      expect(wrapper.findComponent(ColumnStub).exists()).toBe(true);
    });

    it("closes before it shows evidence behind it", () => {
      const wrapper = mountPanel(true);
      wrapper.findComponent(ColumnStub).vm.$emit("open-evidence", 3);
      expect(wrapper.emitted("update:open")).toEqual([[false]]);
      expect(wrapper.emitted("open-evidence")).toEqual([[3]]);
    });

    it("focuses the asked part once the drawer has opened", async () => {
      column.focusComposer.mockClear();
      // The page holds the open state, so the drawer opens only once the page says so.
      const asked = vi.fn();
      const wrapper = mountPanel(false, { "onUpdate:open": asked });
      wrapper.vm.focus("composer");
      await nextTick();
      expect(asked).toHaveBeenCalledWith(true);
      expect(column.focusComposer).not.toHaveBeenCalled();
      await wrapper.setProps({ open: true });
      await nextTick();
      expect(column.focusComposer).toHaveBeenCalledTimes(1);
    });
  });
});
