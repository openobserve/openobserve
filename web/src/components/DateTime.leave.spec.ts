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

import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { defineComponent, h, KeepAlive, nextTick, ref } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import DateTime from "@/components/DateTime.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { warmRangeInput } from "@/test/unit/helpers/dateTimePicker";
import { openPrimaryTimeRangePicker } from "@/utils/timeRangeShortcut";

let host: VueWrapper;
const shown = ref(true);
const onChange = vi.fn();
const settle = async () => {
  for (let i = 0; i < 3; i++) {
    await nextTick();
    await flushPromises();
    await new Promise((r) => setTimeout(r, 20));
  }
};

beforeAll(warmRangeInput);
beforeEach(async () => {
  shown.value = true;
  host = mount(
    defineComponent({
      setup: () => () =>
        h(KeepAlive, null, () =>
          shown.value
            ? h(DateTime, {
                autoApply: true,
                defaultRelativeTime: "15m",
                "onOn:date-change": onChange,
              })
            : h("input", { "data-test": "next-page" }),
        ),
    }),
    { attachTo: document.body, global: { plugins: [i18n, store] } },
  );
  await settle();
  document.querySelector<HTMLElement>("#date-time-button")!.click();
  await settle();
  onChange.mockClear();
});
afterEach(() => {
  host.unmount();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

const panel = () =>
  document.querySelector<HTMLElement>("#date-time-menu, [data-o-popover-content]");
const picker = () => host.findComponent(DateTime);
const type = (input: HTMLInputElement, value: string) => {
  input.focus();
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

it.each([
  [
    "a typed amount",
    async () => {
      type(
        document.querySelector<HTMLInputElement>('[data-test="date-time-custom-value-field"]')!,
        "42",
      );
    },
  ],
  [
    "a half-typed time",
    async () => {
      picker().vm.selectTab("absolute");
      await settle();
      onChange.mockClear();
      const fields = panel()!.querySelectorAll<HTMLInputElement>("input");
      const start = fields[fields.length - 2];
      // As a browser does; jsdom reports no change on blur.
      start.addEventListener("blur", () =>
        start.dispatchEvent(new Event("change", { bubbles: true })),
      );
      type(start, "00:01");
    },
  ],
  [
    "a first day of a range",
    async () => {
      picker().vm.selectTab("absolute");
      await settle();
      onChange.mockClear();
      picker().vm.pendingDay = "2026/01/05";
    },
  ],
])("drops %s when its kept page goes away", async (_name, edit) => {
  await edit();
  await nextTick();
  shown.value = false;
  await nextTick();
  document.querySelector<HTMLInputElement>('[data-test="next-page"]')!.focus();
  await settle();
  expect(panel()).toBeNull();
  expect(onChange).not.toHaveBeenCalled();

  shown.value = true;
  await settle();
  expect(panel()).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
  expect(picker().vm.triggerLabel).toBe("Past 15 Minutes");

  document.querySelector<HTMLElement>("#date-time-button")!.click();
  await settle();
  expect(
    document.querySelector<HTMLInputElement>('[data-test="date-time-custom-value-field"]')!.value,
  ).toBe("15");
});

it("still applies a typed amount when the reader closes the panel", async () => {
  type(
    document.querySelector<HTMLInputElement>('[data-test="date-time-custom-value-field"]')!,
    "42",
  );
  document.activeElement!.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  (document.activeElement as HTMLElement).blur();
  await settle();
  expect(onChange).toHaveBeenCalled();
  expect(picker().vm.triggerLabel).toBe("Past 42 Minutes");
});

it("opens from its shortcut, but not once its kept page went away", async () => {
  // jsdom has no layout, and the shortcut skips a picker without a box.
  vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
  const { vm } = picker();
  const toggle = async () => {
    document.querySelector<HTMLElement>("#date-time-button")!.click();
    await settle();
  };
  await toggle();
  expect(vm.menuOpen).toBe(false);
  openPrimaryTimeRangePicker();
  await settle();
  expect(vm.menuOpen).toBe(true);
  await toggle();
  expect(vm.menuOpen).toBe(false);
  // The code of the panel's input loads first, and the page is left meanwhile; the second time it is back by then.
  for (const back of [false, true]) {
    openPrimaryTimeRangePicker();
    shown.value = false;
    await nextTick();
    shown.value = back;
    await settle();
    expect(vm.menuOpen).toBe(false);
    expect(panel()).toBeNull();
    shown.value = true;
    await settle();
  }
});
