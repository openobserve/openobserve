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
import { defineComponent, h, ref } from "vue";
import { enableAutoUnmount, mount } from "@vue/test-utils";

import { useTableRowShortcuts } from "./useTableRowShortcuts";

enableAutoUnmount(afterEach);

const Host = defineComponent({
  setup() {
    const container = ref<HTMLElement | null>(null);
    useTableRowShortcuts(container);
    return () =>
      h("table", { ref: container }, [
        h("tbody", [h("tr", { "data-test": "o2-table-row-0", tabindex: 0 })]),
      ]);
  },
});

const focusedRow = () => {
  const wrapper = mount(Host, { attachTo: document.body });
  const row = wrapper.find("tr").element as HTMLElement;
  row.focus();
  const click = vi.fn();
  row.addEventListener("click", click);
  return { row, click };
};

const enter = () => new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });

describe("useTableRowShortcuts", () => {
  it("clicks the focused row on Enter", () => {
    const { row, click } = focusedRow();
    row.dispatchEvent(enter());
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("still clicks the focused row when the table's own key handler prevented the default", () => {
    const { row, click } = focusedRow();
    row.parentElement!.addEventListener("keydown", (e) => e.preventDefault());
    row.dispatchEvent(enter());
    expect(click).toHaveBeenCalledTimes(1);
  });

  it("leaves the hovered row alone when a menu item's Enter has already moved focus to the page", () => {
    const { row, click } = focusedRow();
    row.blur();
    const table = row.closest("table") as HTMLElement;
    const pick = table.querySelector.bind(table);
    vi.spyOn(table, "querySelector").mockImplementation((sel: string) =>
      sel.endsWith(":hover") ? row : pick(sel),
    );
    const item = document.createElement("div");
    document.body.appendChild(item);
    item.dispatchEvent(enter());
    item.remove();
    expect(click).not.toHaveBeenCalled();
    document.body.dispatchEvent(enter());
    expect(click).toHaveBeenCalledTimes(1);
  });
});
