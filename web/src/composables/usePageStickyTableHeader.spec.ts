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
import { mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h, nextTick, ref } from "vue";
import OTable from "@/lib/core/Table/OTable.vue";
import i18n from "@/locales";
import { raw } from "@/types/i18n";
import usePageStickyTableHeader from "./usePageStickyTableHeader";

const BOX = '[data-test="o2-table-scroll-container"]';
let observers: { callback: (entries: unknown[]) => void; targets: Element[] }[];
let wrapper: VueWrapper;

// The real OTable, so renaming the parts this relies on fails here.
const Host = defineComponent({
  setup() {
    const tableRef = ref(null);
    const cls = usePageStickyTableHeader(tableRef);
    return () =>
      h("div", { "data-page-scroller": "", style: "--page-sticky-top: 90px" }, [
        h(OTable, {
          ref: tableRef,
          class: cls.value,
          data: [{ id: "1" }],
          columns: [{ id: "id", accessorKey: "id", header: raw("ID") }],
          rowKey: "id",
        }),
      ]);
  },
});

const head = () => wrapper.find("thead").element as HTMLElement;
const sticks = () =>
  wrapper.find('[data-test="o2-table-root"]').classes().join(" ").includes("[&_thead]:top-");

/** Lays the table out: its content and box widths, and how far its top has scrolled from the page top. */
const layout = async (contentWidth: number, boxWidth: number, top = 0) => {
  const box = wrapper.find(BOX).element;
  Object.defineProperty(box, "scrollWidth", { configurable: true, value: contentWidth });
  Object.defineProperty(box, "clientWidth", { configurable: true, value: boxWidth });
  Object.defineProperty(head(), "offsetHeight", { configurable: true, value: 40 });
  box.getBoundingClientRect = () => ({ top, height: 1000 }) as DOMRect;
  observers.filter((o) => o.targets.includes(box)).forEach((o) => o.callback([]));
  await nextTick();
  await nextTick();
};

describe("usePageStickyTableHeader", () => {
  beforeEach(async () => {
    observers = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        targets: Element[] = [];
        constructor(callback: (entries: unknown[]) => void) {
          observers.push({ callback, targets: this.targets });
        }
        observe(el: Element) {
          this.targets.push(el);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    wrapper = mount(Host, { attachTo: document.body, global: { plugins: [i18n] } });
    await nextTick();
  });
  afterEach(() => {
    wrapper.unmount();
    vi.unstubAllGlobals();
  });

  it("sticks the column names with CSS when the table fits the page", async () => {
    await layout(800, 800, -200);
    expect(sticks()).toBe(true);
    expect(head().style.transform).toBe("");
  });

  it("moves the column names below the sticky bar when the table is wider than the page", async () => {
    await layout(1000, 800, -200);
    expect(sticks()).toBe(false);
    expect(head().style.transform).toBe("translateY(290px)");
  });

  it("follows the page scroll, and returns to its own place at the top", async () => {
    await layout(1000, 800, 300);
    expect(head().style.transform).toBe("");

    wrapper.find(BOX).element.getBoundingClientRect = () => ({ top: -50, height: 1000 }) as DOMRect;
    wrapper.element.dispatchEvent(new Event("scroll"));
    expect(head().style.transform).toBe("translateY(140px)");
  });

  it("never moves the column names past the last row", async () => {
    await layout(1000, 800, -5000);
    expect(head().style.transform).toBe("translateY(960px)");
  });

  it("keeps the column names in view while a column is dragged wider than the page", async () => {
    await layout(800, 800, -200);
    await layout(950, 800, -200);
    expect(head().style.transform).toBe("translateY(290px)");

    await layout(800, 800, -200);
    expect(head().style.transform).toBe("");
  });
});
