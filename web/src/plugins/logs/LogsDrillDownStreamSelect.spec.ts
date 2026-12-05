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

import { describe, it, expect, afterEach, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import OSelect from "@/lib/forms/Select/OSelect.vue";
import LogsDrillDownStreamSelect from "./LogsDrillDownStreamSelect.vue";

// JSDOM has no layout, so the real virtualizer renders no rows; render them all.
vi.mock("@tanstack/vue-virtual", async () => {
  const { computed, unref } = await import("vue");
  return {
    useVirtualizer: (options: { count: number }) =>
      computed(() => {
        const count = unref(options).count;
        return {
          getVirtualItems: () =>
            Array.from({ length: count }, (_, index) => ({
              index,
              key: index,
              start: index * 28,
              size: 28,
              end: (index + 1) * 28,
              lane: 0,
            })),
          getTotalSize: () => count * 28,
          scrollToIndex: () => {},
          measureElement: () => {},
        };
      }),
  };
});

const streams = [
  { name: "app_logs", is_internal: false },
  { name: "audit_logs", is_internal: false },
];

let wrapper: VueWrapper<any> | null = null;

const mountSelect = (modelValue: string | null = "app_logs") => {
  wrapper = mount(LogsDrillDownStreamSelect, {
    attachTo: document.body,
    props: { streams, modelValue },
    global: { plugins: [i18n, store] },
  });
  return wrapper;
};

const trigger = () => wrapper!.find('[data-test="logs-drilldown-stream-select-trigger"]');

describe("LogsDrillDownStreamSelect", () => {
  afterEach(() => {
    wrapper?.unmount();
    wrapper = null;
  });

  it("shows the selected stream on the trigger", () => {
    mountSelect();

    expect(trigger().attributes("data-test-selected-value")).toBe("app_logs");
  });

  it("offers every stream as an option", () => {
    mountSelect();

    const values = (wrapper!.findComponent(OSelect).props("options") as { value?: string }[]).map(
      (option) => option.value,
    );
    expect(values).toEqual(["app_logs", "audit_logs"]);
  });

  it("renders the Logs sidebar stream picker, single-select, with the stream as a chip", () => {
    mountSelect();

    const select = wrapper!.findComponent(OSelect);
    expect(wrapper!.find('[data-test="stream-picker"]').exists()).toBe(true);
    expect(select.props("multiple")).toBe(false);
    expect(select.props("modelValue")).toBe("app_logs");
    expect(wrapper!.find('[data-test="stream-picker-chip"]').text()).toBe("app_logs");
  });

  it("emits the newly picked stream and ignores re-picking the current one or clearing", () => {
    mountSelect();
    const select = wrapper!.findComponent(OSelect);

    select.vm.$emit("update:modelValue", "app_logs");
    select.vm.$emit("update:modelValue", null);
    select.vm.$emit("update:modelValue", "audit_logs");

    expect(wrapper!.emitted("update:modelValue")).toEqual([["audit_logs"]]);
  });

  it("picking an option in the open menu selects it and closes the menu", async () => {
    mountSelect();
    wrapper!.vm.open();
    await flushPromises();

    expect(document.querySelector('[role="listbox"] [role="checkbox"]')).toBeNull();
    document
      .querySelector<HTMLElement>(
        '[data-test="logs-drilldown-stream-select-option"][data-test-value="audit_logs"]',
      )!
      .click();
    await flushPromises();

    expect(wrapper!.emitted("update:modelValue")).toEqual([["audit_logs"]]);
    expect(trigger().attributes("aria-expanded")).toBe("false");
  });

  it("opens the picker through the exposed open()", async () => {
    mountSelect(null);

    wrapper!.vm.open();
    await flushPromises();

    expect(trigger().attributes("aria-expanded")).toBe("true");
  });
});
