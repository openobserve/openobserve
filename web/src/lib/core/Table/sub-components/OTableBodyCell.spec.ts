// Copyright 2026 OpenObserve Inc.

import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeepAlive, defineComponent, h, nextTick, ref } from "vue";

import OTable from "../OTable.vue";
import type { OTableColumnDef } from "../OTable.types";

interface Row {
  id: number;
  name: string;
  code: number;
}

const columns: OTableColumnDef<Row>[] = [
  { id: "name", header: "Name", accessorKey: "name", size: 120 },
  {
    id: "code",
    header: "Code",
    accessorKey: "code",
    size: 80,
    sortable: true,
    meta: { align: "right" },
  },
];

const rows: Row[] = [
  { id: 1, name: "checkout", code: 502 },
  { id: 2, name: "cart", code: 200 },
];

let wrapper: VueWrapper | null = null;

function render(props: Record<string, unknown> = {}) {
  wrapper = mount(OTable, {
    props: { columns, data: rows, rowKey: "id", pagination: "none", sorting: "none", ...props },
    slots: {
      "cell-hover-actions": ({ row, menu }: { row: Row; menu?: boolean }) =>
        h(
          "button",
          { type: "button", "data-test": menu ? `menu-${row.id}` : `act-${row.id}` },
          menu ? "menu" : "act",
        ),
    },
    attachTo: document.body,
  });
  return wrapper;
}

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
  document.body.innerHTML = "";
});

// Pointer hover opens the toolbar only after the pointer rests on the cell for 150ms.
function hoverAndRest(td: Element, clientX = 10, clientY = 10) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    td.dispatchEvent(new MouseEvent("mouseenter", { clientX, clientY }));
    vi.advanceTimersByTime(150);
  } finally {
    vi.useRealTimers();
  }
}

describe("OTableBodyCell default render", () => {
  it("is byte-identical without focusToolbar (snapshot taken before the prop existed)", async () => {
    const table = render();
    await flushPromises();
    expect(table.find("tbody").html()).toMatchSnapshot();
  });
});

describe("OTableBodyCell focusToolbar", () => {
  const cells = () => [...document.querySelectorAll<HTMLElement>("td[data-o2-focus-cell]")];
  const toolbar = () => document.body.querySelector<HTMLElement>(".o2-table-cell-hover-actions");
  const key = async (el: Element, k: string, shiftKey = false) => {
    el.dispatchEvent(
      new KeyboardEvent("keydown", { key: k, shiftKey, bubbles: true, cancelable: true }),
    );
    await flushPromises();
  };
  const focus = async (el: HTMLElement) => {
    el.focus();
    await flushPromises();
  };

  it("keeps one roving tab stop, first cell first", async () => {
    render({ focusToolbar: true });
    await flushPromises();
    expect(cells().map((c) => c.tabIndex)).toEqual([0, -1, -1, -1]);
    await focus(cells()[3]);
    expect(cells().map((c) => c.tabIndex)).toEqual([-1, -1, -1, 0]);
  });

  it("opens the toolbar on focus, not only on hover", async () => {
    render({ focusToolbar: true });
    await flushPromises();
    expect(toolbar()).toBeNull();
    await focus(cells()[0]);
    expect(toolbar()?.querySelector('[data-test="act-1"]')).not.toBeNull();
  });

  it("moves the active cell with the arrow keys", async () => {
    render({ focusToolbar: true });
    await flushPromises();
    await focus(cells()[0]);
    await key(cells()[0], "ArrowRight");
    expect(document.activeElement).toBe(cells()[1]);
    await key(cells()[1], "ArrowDown");
    expect(document.activeElement).toBe(cells()[3]);
    await key(cells()[3], "ArrowLeft");
    expect(document.activeElement).toBe(cells()[2]);
    await key(cells()[2], "ArrowUp");
    expect(document.activeElement).toBe(cells()[0]);
  });

  it("moves exactly one cell per arrow press away from the table edges", async () => {
    render({
      focusToolbar: true,
      columns: [...columns, { id: "id", header: "Id", accessorKey: "id", size: 60 }],
      data: [...rows, { id: 3, name: "search", code: 404 }],
    });
    await flushPromises();
    await focus(cells()[0]);
    await key(cells()[0], "ArrowDown");
    expect(document.activeElement).toBe(cells()[3]);
    await key(cells()[3], "ArrowRight");
    expect(document.activeElement).toBe(cells()[4]);
  });

  it("Tab enters the toolbar, Escape hides it and returns focus to the cell", async () => {
    render({ focusToolbar: true });
    await flushPromises();
    await focus(cells()[0]);
    await key(cells()[0], "Tab");
    const action = toolbar()?.querySelector<HTMLElement>('[data-test="act-1"]');
    expect(document.activeElement).toBe(action);
    await key(action!, "Escape");
    expect(document.activeElement).toBe(cells()[0]);
    await new Promise((r) => setTimeout(r, 150));
    await flushPromises();
    expect(toolbar()).toBeNull();
  });

  it("puts a touch kebab in the row's first cell and hides the hover toolbar on coarse pointers (round 2 X-26)", async () => {
    const original = window.matchMedia;
    window.matchMedia = ((query: string) =>
      ({
        matches: query === "(pointer: coarse)",
        media: query,
        addEventListener() {},
        removeEventListener() {},
      }) as unknown as MediaQueryList) as typeof window.matchMedia;
    render({ focusToolbar: true });
    await flushPromises();
    const menus = [...document.querySelectorAll<HTMLElement>("[data-o2-row-menu]")];
    expect(menus).toHaveLength(2);
    expect(menus[0].className).toContain("hidden");
    expect(menus[0].className).toContain("pointer-coarse:flex");
    expect(menus[0].className).toContain("max-md:flex");
    expect(menus[0].querySelector('[data-test="menu-1"]')).not.toBeNull();
    await focus(cells()[0]);
    expect(toolbar()?.className).toContain("pointer-coarse:hidden");
    expect(toolbar()?.className).toContain("max-md:hidden");
    window.matchMedia = original;
  });

  it("hands the tab stop to the first rendered row when row 0 is not first (sorted) (F6)", async () => {
    const table = render({ focusToolbar: true, sorting: "client" });
    await flushPromises();
    const sort = () =>
      table
        .find('[data-test="o2-table-th-code"] [data-test="o2-table-th-sort-trigger"]')
        .trigger("click");
    await sort();
    await flushPromises();
    if (!cells()[0].textContent?.includes("cart")) await sort();
    await flushPromises();
    const tabbable = cells().filter((c) => c.tabIndex === 0);
    expect(tabbable).toHaveLength(1);
    expect(tabbable[0]).toBe(cells()[0]);
    expect(tabbable[0].textContent).toContain("cart");
  });

  it("keeps a tab stop when the focused row goes away (virtual scroll recycles it) (F6)", async () => {
    const table = render({ focusToolbar: true });
    await flushPromises();
    await focus(cells()[2]);
    await table.setProps({ data: [rows[0]] });
    await flushPromises();
    expect(cells().filter((c) => c.tabIndex === 0)).toHaveLength(1);
  });

  it("keeps the toolbar while focus is inside a popover one of its doors opened (F4)", async () => {
    render({ focusToolbar: true });
    await flushPromises();
    await focus(cells()[0]);
    const popover = document.createElement("div");
    popover.setAttribute("data-o-popover-content", "");
    const button = document.createElement("button");
    popover.appendChild(button);
    document.body.appendChild(popover);
    toolbar()?.querySelector<HTMLElement>('[data-test="act-1"]')?.focus();
    button.focus();
    await new Promise((r) => setTimeout(r, 200));
    await flushPromises();
    expect(toolbar()).not.toBeNull();
  });

  it("Tab past the last toolbar control leaves the table (V7)", async () => {
    render({ focusToolbar: true });
    await flushPromises();
    const after = document.createElement("button");
    after.getClientRects = () => [{}] as unknown as DOMRectList;
    document.body.appendChild(after);
    await focus(cells()[0]);
    await key(cells()[0], "Tab");
    const action = toolbar()?.querySelector<HTMLElement>('[data-test="act-1"]');
    expect(document.activeElement).toBe(action);
    await key(action!, "Tab");
    expect(document.activeElement).toBe(after);
  });

  it("takes row checkboxes out of the tab order, names them by their first cell, and selects on Space (V7, V8)", async () => {
    const table = render({ focusToolbar: true, selection: "multiple", sorting: "client" });
    await flushPromises();
    const boxes = () => [
      ...document.querySelectorAll<HTMLButtonElement>(
        'tbody [data-test^="o2-table-select-"] button[role="checkbox"]',
      ),
    ];
    expect(boxes().map((b) => b.tabIndex)).toEqual([-1, -1]);
    const sort = () =>
      table
        .find('[data-test="o2-table-th-code"] [data-test="o2-table-th-sort-trigger"]')
        .trigger("click");
    await sort();
    await flushPromises();
    if (!cells()[0].textContent?.includes("cart")) await sort();
    await flushPromises();
    expect(boxes().map((b) => b.getAttribute("aria-label"))).toEqual([
      "Select row 2, cart",
      "Select row 1, checkout",
    ]);
    await focus(cells()[0]);
    await key(cells()[0], " ");
    expect(table.emitted("selection-change")?.at(-1)?.[0]).toEqual([rows[1]]);
  });

  it("names each page's row checkbox by its own row across pages", async () => {
    const table = render({
      focusToolbar: true,
      selection: "multiple",
      pagination: "client",
      pageSize: 1,
    });
    await flushPromises();
    const name = () =>
      document
        .querySelector('tbody [data-test^="o2-table-select-"] button[role="checkbox"]')
        ?.getAttribute("aria-label");
    expect(name()).toBe("Select row 1, checkout");
    await table.find('[data-test="o2-table-next-page-btn"]').trigger("click");
    await flushPromises();
    expect(name()).toBe("Select row 2, cart");
  });

  it("re-places the toolbar inside the viewport when its buttons render late on the last column", async () => {
    const watchers = new Map<Element, () => void>();
    const resized = () => watchers.get(toolbar()!)?.();
    const observer = globalThis.ResizeObserver;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private cb: () => void) {}
        observe(el: Element) {
          watchers.set(el, this.cb);
        }
        unobserve() {}
        disconnect() {}
      },
    );
    let barWidth = 0;
    let cellLeft = 1131;
    const rect = (left: number, width: number) =>
      ({ left, right: left + width, width, top: 100, bottom: 130, height: 30 }) as DOMRect;
    const spy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      if (this.classList.contains("o2-table-cell-hover-actions")) return rect(0, barWidth);
      if (this.tagName === "TD") return rect(cellLeft, 300);
      return rect(0, 0);
    });
    const width = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    try {
      render({ focusToolbar: true });
      await flushPromises();
      await focus(cells()[0]);
      barWidth = 120;
      resized();
      await flushPromises();
      expect(parseFloat(toolbar()!.style.left)).toBe(1431 - 120);
      cellLeft = 1300;
      resized();
      await flushPromises();
      expect(parseFloat(toolbar()!.style.left)).toBe(1440 - 120);
    } finally {
      spy.mockRestore();
      vi.stubGlobal("ResizeObserver", observer);
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    }
  });

  it("adds nothing without a hover-actions slot", async () => {
    wrapper = mount(OTable, {
      props: {
        columns,
        data: rows,
        rowKey: "id",
        pagination: "none",
        sorting: "none",
        focusToolbar: true,
      },
      attachTo: document.body,
    });
    await flushPromises();
    expect(cells()).toHaveLength(0);
  });
});

describe("OTableBodyCell hover toolbar lifecycle", () => {
  const toolbar = () => document.body.querySelector<HTMLElement>(".o2-table-cell-hover-actions");
  const settle = async () => {
    await new Promise((r) => setTimeout(r, 150));
    await flushPromises();
  };
  const hover = async (td: Element) => {
    hoverAndRest(td);
    await flushPromises();
  };
  // The action closes the toolbar through the slot's `close`, as the Logs Add to chat does.
  const renderClosing = (props: Record<string, unknown> = {}) => {
    wrapper = mount(OTable, {
      props: { columns, data: rows, rowKey: "id", pagination: "none", sorting: "none", ...props },
      slots: {
        "cell-hover-actions": ({ close }: { close: () => void }) =>
          h("button", { type: "button", "data-test": "act", onClick: close }, "act"),
      },
      attachTo: document.body,
    });
  };

  it("closes on the slot's close() once an action ran", async () => {
    renderClosing();
    await flushPromises();
    await hover(document.querySelector("tbody td")!);
    toolbar()!.querySelector<HTMLElement>('[data-test="act"]')!.click();
    await settle();
    expect(toolbar()).toBeNull();
  });

  it("hands focus back to the cell without reopening when close() runs from inside the toolbar", async () => {
    renderClosing({ focusToolbar: true });
    await flushPromises();
    const cell = document.querySelector<HTMLElement>("td[data-o2-focus-cell]")!;
    cell.focus();
    await flushPromises();
    const action = toolbar()!.querySelector<HTMLElement>('[data-test="act"]')!;
    action.focus();
    action.click();
    await settle();
    expect(document.activeElement).toBe(cell);
    expect(toolbar()).toBeNull();
  });

  it("stays open after an action that does not call close()", async () => {
    render();
    await flushPromises();
    await hover(document.querySelector("tbody td")!);
    toolbar()!.querySelector<HTMLElement>('[data-test="act-1"]')!.click();
    await settle();
    expect(toolbar()).not.toBeNull();
  });

  it("drops the teleported toolbar when a kept-alive page is left", async () => {
    const shown = ref(true);
    const Host = defineComponent({
      setup: () => () =>
        h(KeepAlive, null, [
          shown.value
            ? h(
                OTable,
                {
                  key: "table",
                  columns,
                  data: rows,
                  rowKey: "id",
                  pagination: "none",
                  sorting: "none",
                },
                {
                  "cell-hover-actions": () =>
                    h("button", { type: "button", "data-test": "act" }, "act"),
                },
              )
            : h("div", { key: "other" }),
        ]),
    });
    wrapper = mount(Host, { attachTo: document.body });
    await flushPromises();
    hoverAndRest(document.querySelector("tbody td")!);
    await flushPromises();
    expect(toolbar()).not.toBeNull();

    shown.value = false;
    await nextTick();
    await flushPromises();
    expect(toolbar()).toBeNull();
  });
  it("does not open a pending toolbar after a kept-alive page is left mid-rest", async () => {
    const shown = ref(true);
    const Host = defineComponent({
      setup: () => () =>
        h(KeepAlive, null, [
          shown.value
            ? h(
                OTable,
                {
                  key: "table",
                  columns,
                  data: rows,
                  rowKey: "id",
                  pagination: "none",
                  sorting: "none",
                },
                {
                  "cell-hover-actions": () =>
                    h("button", { type: "button", "data-test": "act" }, "act"),
                },
              )
            : h("div", { key: "other" }),
        ]),
    });
    wrapper = mount(Host, { attachTo: document.body });
    await flushPromises();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      document.querySelector("tbody td")!.dispatchEvent(new MouseEvent("mouseenter"));
      vi.advanceTimersByTime(50);
      shown.value = false;
      await nextTick();
      vi.advanceTimersByTime(500);
      shown.value = true;
      await nextTick();
      vi.advanceTimersByTime(500);
    } finally {
      vi.useRealTimers();
    }
    await flushPromises();
    expect(toolbar()).toBeNull();
  });
});

describe("OTableBodyCell hover toolbar under the sticky header", () => {
  const toolbar = () => document.body.querySelector<HTMLElement>(".o2-table-cell-hover-actions");
  const rect = (left: number, top: number, width: number, height: number) =>
    ({ left, top, width, height, right: left + width, bottom: top + height }) as DOMRect;

  // Row 1 sits right under a header ending at y=100, so the bar has no room above it.
  const placeOnFirstRow = async (props: Record<string, unknown>) => {
    const spy = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      if (this.classList.contains("o2-table-cell-hover-actions")) return rect(0, 0, 60, 30);
      if (this.tagName === "THEAD") return rect(0, 60, 400, 40);
      if (this.tagName === "TD") return rect(200, 100, 100, 30);
      return rect(0, 0, 0, 0);
    });
    const width = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    try {
      render(props);
      await flushPromises();
      hoverAndRest(document.querySelector("tbody td")!, 250, 110);
      await flushPromises();
      return toolbar()!;
    } finally {
      spy.mockRestore();
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    }
  };

  it("flips below the cell by default, as every other table keeps doing", async () => {
    const bar = await placeOnFirstRow({});
    expect(bar.style.transform).toBe("translate(-50%, 0)");
    expect(parseFloat(bar.style.top)).toBe(130);
  });

  it("sits beside the cell on its own row with cellActionsInRow, never over the next row", async () => {
    const bar = await placeOnFirstRow({ cellActionsInRow: true });
    expect(bar.style.transform).toBe("translate(0, -50%)");
    expect(parseFloat(bar.style.top)).toBe(115);
    expect(parseFloat(bar.style.left)).toBe(300);
    expect(bar.querySelector('[data-test^="o2-table-cell-hover-arrow-"]')?.className).toContain(
      "hidden",
    );
  });
});

describe("OTableBodyCell hover toolbar while scrolling", () => {
  const toolbar = () => document.body.querySelector<HTMLElement>(".o2-table-cell-hover-actions");
  const firstCell = () => document.querySelector<HTMLElement>("tbody td")!;
  const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const renderClosingActions = () => {
    wrapper = mount(OTable, {
      props: { columns, data: rows, rowKey: "id", pagination: "none", sorting: "none" },
      slots: {
        "cell-hover-actions": ({ close }: { close: () => void }) =>
          h("button", { type: "button", "data-test": "act", onClick: close }, "act"),
      },
      attachTo: document.body,
    });
  };

  afterEach(() => {
    vi.useRealTimers();
  });

  it("opens only after the pointer rests on the cell for 150ms", async () => {
    render();
    await flushPromises();
    fakeTimers();
    firstCell().dispatchEvent(new MouseEvent("mouseenter", { clientX: 10, clientY: 10 }));
    vi.advanceTimersByTime(149);
    await flushPromises();
    expect(toolbar()).toBeNull();
    vi.advanceTimersByTime(1);
    await flushPromises();
    expect(toolbar()).not.toBeNull();
  });

  it("still opens when an unrelated element scrolls during the delay", async () => {
    render();
    await flushPromises();
    fakeTimers();
    const other = document.body.appendChild(document.createElement("div"));
    firstCell().dispatchEvent(new MouseEvent("mouseenter", { clientX: 10, clientY: 10 }));
    vi.advanceTimersByTime(100);
    other.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(50);
    await flushPromises();
    other.remove();
    expect(toolbar()).not.toBeNull();
  });

  it("never opens on a cell that a scroll slid under the pointer", async () => {
    render();
    await flushPromises();
    fakeTimers();
    const [first, second] = document.querySelectorAll<HTMLElement>("tbody tr td:first-child");
    first.dispatchEvent(new MouseEvent("mouseenter", { clientX: 10, clientY: 10 }));
    first.dispatchEvent(new MouseEvent("mouseleave", { clientX: 10, clientY: 10 }));
    // The browser repeats the last position when the rows move and the pointer does not.
    second.dispatchEvent(new MouseEvent("mouseenter", { clientX: 10, clientY: 10 }));
    second.dispatchEvent(new MouseEvent("mousemove", { clientX: 10, clientY: 10 }));
    vi.advanceTimersByTime(500);
    await flushPromises();
    expect(toolbar()).toBeNull();

    second.dispatchEvent(new MouseEvent("mousemove", { clientX: 12, clientY: 10 }));
    vi.advanceTimersByTime(150);
    await flushPromises();
    expect(toolbar()).not.toBeNull();
  });

  it("does not open when the table scrolls during the delay, until the pointer moves", async () => {
    render();
    await flushPromises();
    fakeTimers();
    const td = firstCell();
    const rect = vi.spyOn(td, "getBoundingClientRect");
    rect.mockReturnValue(new DOMRect(0, 100, 50, 20));
    td.dispatchEvent(new MouseEvent("mouseenter", { clientX: 10, clientY: 110 }));
    rect.mockReturnValue(new DOMRect(0, 95, 50, 20));
    vi.advanceTimersByTime(500);
    await flushPromises();
    expect(toolbar()).toBeNull();

    td.dispatchEvent(new MouseEvent("mousemove", { clientX: 12, clientY: 110 }));
    vi.advanceTimersByTime(150);
    await flushPromises();
    expect(toolbar()).not.toBeNull();
  });

  it("does not reopen on a pointer move after an action closed it", async () => {
    renderClosingActions();
    await flushPromises();
    hoverAndRest(firstCell());
    await flushPromises();
    fakeTimers();
    toolbar()!.querySelector<HTMLElement>('[data-test="act"]')!.click();
    vi.advanceTimersByTime(200);
    firstCell().dispatchEvent(new MouseEvent("mousemove", { clientX: 12, clientY: 10 }));
    vi.advanceTimersByTime(500);
    await flushPromises();
    expect(toolbar()).toBeNull();
  });

  it("keeps the toolbar open when the pointer moves from the cell into it", async () => {
    render();
    await flushPromises();
    hoverAndRest(firstCell());
    await flushPromises();
    fakeTimers();
    firstCell().dispatchEvent(new MouseEvent("mouseleave"));
    vi.advanceTimersByTime(60);
    toolbar()!.dispatchEvent(new MouseEvent("mouseenter"));
    vi.advanceTimersByTime(500);
    await flushPromises();
    expect(toolbar()).not.toBeNull();
  });

  it("scrolls the table when the wheel turns over the toolbar", async () => {
    render();
    await flushPromises();
    hoverAndRest(firstCell());
    await flushPromises();
    const scroller = document.querySelector<HTMLElement>(
      '[data-test="o2-table-scroll-container"]',
    )!;
    const scrollBy = vi.fn();
    scroller.scrollBy = scrollBy as unknown as typeof scroller.scrollBy;
    Object.defineProperties(scroller, {
      scrollTop: { value: 100, configurable: true },
      clientHeight: { value: 200, configurable: true },
      scrollHeight: { value: 1000, configurable: true },
    });

    const pixels = new WheelEvent("wheel", { deltaY: -300, cancelable: true });
    toolbar()!.dispatchEvent(pixels);
    expect(scrollBy).toHaveBeenLastCalledWith({ left: 0, top: -300 });
    expect(pixels.defaultPrevented).toBe(true);

    toolbar()!.dispatchEvent(new WheelEvent("wheel", { deltaY: 3, deltaMode: 1 }));
    expect(scrollBy).toHaveBeenLastCalledWith({ left: 0, top: 48 });
  });

  it.each([
    { name: "a pinch-zoom", init: { deltaY: 50, ctrlKey: true }, top: 100, closes: false },
    { name: "a wheel up at the top", init: { deltaY: -50 }, top: 0, closes: true },
    { name: "a wheel down at the bottom", init: { deltaY: 50 }, top: 800, closes: true },
  ])("leaves $name over the toolbar to the page", async ({ init, top, closes }) => {
    render();
    await flushPromises();
    hoverAndRest(firstCell());
    await flushPromises();
    const scroller = document.querySelector<HTMLElement>(
      '[data-test="o2-table-scroll-container"]',
    )!;
    const scrollBy = vi.fn();
    scroller.scrollBy = scrollBy as unknown as typeof scroller.scrollBy;
    Object.defineProperties(scroller, {
      scrollTop: { value: top, configurable: true },
      clientHeight: { value: 200, configurable: true },
      scrollHeight: { value: 1000, configurable: true },
    });
    fakeTimers();
    const wheel = new WheelEvent("wheel", { ...init, cancelable: true });
    toolbar()!.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(false);
    expect(scrollBy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    await flushPromises();
    expect(toolbar() === null).toBe(closes);
  });

  it("scrolls the table sideways on Shift+wheel over the toolbar", async () => {
    render();
    await flushPromises();
    hoverAndRest(firstCell());
    await flushPromises();
    const scroller = document.querySelector<HTMLElement>(
      '[data-test="o2-table-scroll-container"]',
    )!;
    const scrollBy = vi.fn();
    scroller.scrollBy = scrollBy as unknown as typeof scroller.scrollBy;
    // At the bottom: only the horizontal can-scroll check can accept the wheel.
    Object.defineProperties(scroller, {
      scrollTop: { value: 800, configurable: true },
      clientHeight: { value: 200, configurable: true },
      scrollHeight: { value: 1000, configurable: true },
      scrollLeft: { value: 0, configurable: true },
      clientWidth: { value: 200, configurable: true },
      scrollWidth: { value: 1000, configurable: true },
    });
    const wheel = new WheelEvent("wheel", { deltaY: 50, shiftKey: true, cancelable: true });
    toolbar()!.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(true);
    expect(scrollBy).toHaveBeenLastCalledWith({ left: 50, top: 0 });
  });

  it("leaves the wheel to the page when the table cannot scroll", async () => {
    render();
    await flushPromises();
    hoverAndRest(firstCell());
    await flushPromises();
    const scroller = document.querySelector<HTMLElement>(
      '[data-test="o2-table-scroll-container"]',
    )!;
    const scrollBy = vi.fn();
    scroller.scrollBy = scrollBy as unknown as typeof scroller.scrollBy;
    fakeTimers();
    const wheel = new WheelEvent("wheel", { deltaY: 50, cancelable: true });
    toolbar()!.dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(false);
    expect(scrollBy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    await flushPromises();
    expect(toolbar()).toBeNull();
  });
});
