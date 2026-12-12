// Copyright 2026 OpenObserve Inc.
import { describe, it, expect, beforeAll, vi } from "vitest";
import { mount, config, flushPromises } from "@vue/test-utils";
import { createI18n } from "vue-i18n";

const i18n = createI18n({ legacy: false, locale: "en", messages: { en: {} } });
beforeAll(() => {
  config.global.plugins.unshift([i18n as any]);
  (globalThis as any).requestAnimationFrame = (cb: any) => cb();
});

import OTable from "./OTable.vue";
import type { OTableColumnDef } from "./OTable.types";

const columns: OTableColumnDef[] = [
  {
    id: "name",
    header: "Name",
    accessorKey: "name",
    size: 200,
    minSize: 160,
    meta: { align: "left", flex: true },
  },
  { id: "type", header: "Type", accessorKey: "type", size: 100 },
  { id: "actions", header: "Actions", isAction: true, size: 80 },
];
const data = [
  { name: "a", type: "logs" },
  { name: "b", type: "logs" },
];

function tableWidth(wrapper: any): number {
  const style = wrapper.find('[data-test="o2-table"]').attributes("style") || "";
  const m = style.match(/(?:^|[^-])width:\s*(\d+(?:\.\d+)?)px/);
  return m ? parseFloat(m[1]) : -1;
}
function colVar(wrapper: any, id: string): number {
  const style = wrapper.find('[data-test="o2-table"]').attributes("style") || "";
  const m = style.match(new RegExp(`--col-${id}-size:\\s*(\\d+(?:\\.\\d+)?)px`));
  return m ? parseFloat(m[1]) : -1;
}
function isWFull(wrapper: any): boolean {
  return (wrapper.find('[data-test="o2-table"]').attributes("class") || "").includes("w-full");
}
function headerVar(wrapper: any, safeId: string): number {
  const style = wrapper.find('[data-test="o2-table"]').attributes("style") || "";
  const m = style.match(new RegExp(`--header-${safeId}-size:\\s*(\\d+(?:\\.\\d+)?)px`));
  return m ? parseFloat(m[1]) : -1;
}
function thHasExplicitWidth(wrapper: any, id: string): boolean {
  const style = wrapper.find(`[data-test="o2-table-th-${id}"]`).attributes("style") || "";
  return /(?:^|[^-])width:/.test(style);
}

// Regression: a `meta.flex` column fills the leftover width on load, and the
// first resize freezes it so the table grows + scrolls (only the dragged column
// changes) instead of squeezing the flex/rigid columns.
describe("OTable flex column width", () => {
  it("fills initially, then grows + holds the flex column on resize", async () => {
    const wrapper = mount(OTable, {
      props: {
        data,
        columns,
        selection: "multiple",
        showIndex: true,
        enableColumnResize: true,
        defaultColumns: false,
        tableId: "flexdiag",
      } as any,
    });
    await flushPromises();

    const st: any = (wrapper.vm.$ as any).setupState;
    st.containerWidth = 1000;
    await flushPromises();

    // Fill state: width:100% (w-full), no explicit px width → can't overflow →
    // no stray scrollbar. Name absorbs the leftover via the browser.
    expect(isWFull(wrapper)).toBe(true);
    expect(tableWidth(wrapper)).toBe(-1);

    // Resize freezes the flex column at its current fill width. With no layout,
    // the arithmetic fallback = container − nonFlex (1000 − 284) = 716 is pinned
    // into columnSizing. nonFlex = #(56) + type(100) + actions(84) + checkbox(44).
    // Then widen Type to 400 (TanStack preserves name).
    st.freezeFlexColumns();
    st.columnSizing = { ...st.columnSizing, type: 400 };
    await flushPromises();

    // Now explicit width: Name HOLDS at 716, table grows to 1300 (scroll)
    // (56 + 716 + 400 + 84 + 44 = 1300), # stays 56, and w-full is dropped.
    expect(isWFull(wrapper)).toBe(false);
    expect(colVar(wrapper, "name")).toBe(716);
    expect(tableWidth(wrapper)).toBe(1300);
    expect(colVar(wrapper, "#")).toBe(56);

    // DECREASE Type to 50 (below its original 100). Name must NOT grow to
    // absorb the freed space — it stays frozen at 716. Real columns sum to 950
    // (56 + 716 + 50 + 84 + 44 = 950 < container) so the invisible spacer absorbs
    // the 50px (its var) and the table stays at the container width (1000) →
    // actions flush-right.
    st.columnSizing = { ...st.columnSizing, type: 50 };
    await flushPromises();
    expect(colVar(wrapper, "name")).toBe(716);
    expect(colVar(wrapper, "#")).toBe(56);
    expect(colVar(wrapper, "__spacer__")).toBe(50);
    expect(tableWidth(wrapper)).toBe(1000);

    // Reset → frozen cleared → back to pure-fill (w-full, Name re-fills).
    st.frozen = false;
    st.columnSizing = {};
    await flushPromises();
    expect(isWFull(wrapper)).toBe(true);
  });

  it.each([
    { name: "no saved width fills the leftover", state: null, width: 716, fills: true },
    {
      name: "a saved width holds on reload",
      state: { sizes: { name: 760 } },
      width: 760,
      fills: false,
    },
    {
      name: "a saved width holds when the column is shown after mount",
      state: { sizes: { name: 760 }, visibility: { name: false } },
      width: 760,
      fills: false,
    },
  ])("saved flex width: $name", async ({ state, width, fills }) => {
    localStorage.clear();
    if (state) {
      localStorage.setItem("o2-tables-column-state-v1", JSON.stringify({ flexdiag2: state }));
    }
    const wrapper = mount(OTable, {
      props: {
        data,
        columns,
        selection: "multiple",
        showIndex: true,
        enableColumnResize: true,
        defaultColumns: false,
        persistColumns: true,
        tableId: "flexdiag2",
      } as any,
    });
    await flushPromises();
    expect(wrapper.find('[data-test="o2-table-th-name"]').exists()).toBe(!state?.visibility);
    (wrapper.vm as any).applyColumnVisibility({ name: true });
    (wrapper.vm.$ as any).setupState.containerWidth = 1000;
    await flushPromises();

    expect(thHasExplicitWidth(wrapper, "name")).toBe(true);
    expect(headerVar(wrapper, "name")).toBe(width);
    expect(headerVar(wrapper, "--spacer--")).toBe(0);
    expect(isWFull(wrapper)).toBe(fills);
  });

  it.each([
    { name: "on load", visibility: undefined, width: 1000, expected: [300, 700] },
    { name: "after shown", visibility: { type: false }, width: 1000, expected: [300, 700] },
    { name: "tight, on load", visibility: undefined, width: 400, expected: [300, 100] },
    { name: "overflowing, on load", visibility: undefined, width: 350, expected: [300, 200] },
    {
      name: "overflowing, after shown",
      visibility: { type: false },
      width: 350,
      expected: [300, 200],
    },
  ])("saved flex width beside an unsized one, $name", async ({ visibility, width, expected }) => {
    localStorage.clear();
    const saved = { review: { sizes: { type: 300 }, visibility } };
    localStorage.setItem("o2-tables-column-state-v1", JSON.stringify(saved));
    const flexColumns = ["name", "type"].map((id) => ({
      id,
      header: id,
      accessorKey: id,
      size: 200,
      minSize: 100,
      meta: { flex: true },
    }));
    const wrapper = mount(OTable, {
      props: {
        data,
        columns: flexColumns,
        enableColumnResize: true,
        defaultColumns: false,
        persistColumns: true,
        tableId: "review",
      } as any,
    });
    await flushPromises();
    (wrapper.vm.$ as any).setupState.containerWidth = width;
    await flushPromises();
    if (visibility) (wrapper.vm as any).applyColumnVisibility({ type: true });
    await flushPromises();

    expect([colVar(wrapper, "type"), colVar(wrapper, "name")]).toEqual(expected);
  });

  // Regression: in the FILL state (before any resize), when the columns can't
  // fit even at their min widths the table must scroll horizontally instead of
  // clipping the trailing columns (table-fixed otherwise grows past 100% and
  // the overflow is hidden).
  it("fill state: enables horizontal scroll when columns overflow the container", async () => {
    const wrapper = mount(OTable, {
      props: {
        data,
        columns,
        selection: "multiple",
        showIndex: true,
        enableColumnResize: true,
        defaultColumns: false,
        tableId: "flexdiag3",
      } as any,
    });
    await flushPromises();
    const st: any = (wrapper.vm.$ as any).setupState;

    // Wide container: fixed (272) + flex min (160) = 432 < 1000 → fills, no scroll.
    st.containerWidth = 1000;
    await flushPromises();
    expect(st.frozen).toBe(false);
    expect(st.allowHorizontalScroll).toBe(false);

    // Narrow container: 432 > 400 → even at min widths the columns overflow, so
    // the scroll container must expose a horizontal scrollbar.
    st.containerWidth = 400;
    await flushPromises();
    expect(st.frozen).toBe(false);
    expect(st.allowHorizontalScroll).toBe(true);
  });

  it("keeps the actions column pinned and scrolls sideways while the columns overflow", async () => {
    const rowActions = [{ id: "edit", label: "Edit", icon: "edit", onSelect: () => {} }];
    const mountAt = async (width: number, props: Record<string, unknown> = {}) => {
      const wrapper = mount(OTable, {
        props: {
          data,
          columns,
          rowActions,
          enableColumnResize: true,
          defaultColumns: false,
          ...props,
        } as any,
      });
      await flushPromises();
      const st: any = (wrapper.vm.$ as any).setupState;
      st.containerWidth = width;
      await flushPromises();
      const state = () => ({
        pinned: ["th", "cell"].every((part) =>
          /position:\s*sticky/.test(
            wrapper.find(`[data-test="o2-table-${part}-actions"]`).attributes("style") || "",
          ),
        ),
        scrolls: st.allowHorizontalScroll,
      });
      return { st, state };
    };

    expect((await mountAt(1000)).state()).toEqual({ pinned: true, scrolls: false });
    expect((await mountAt(300)).state()).toEqual({ pinned: true, scrolls: true });

    // A resize holds the filler at its filled width, so widening a sibling overflows a container the minimums fit.
    const resized = await mountAt(1000);
    resized.st.freezeFlexColumns();
    resized.st.columnSizing = { ...resized.st.columnSizing, type: 400 };
    await flushPromises();
    expect(resized.state()).toEqual({ pinned: true, scrolls: true });

    const elastic = [
      { id: "name", header: "Name", accessorKey: "name", minSize: 160, meta: { autoWidth: true } },
      { id: "type", header: "Type", accessorKey: "type", size: 700 },
      { id: "actions", header: "Actions", isAction: true, size: 80 },
    ];
    const autoWidth = { columns: elastic, enableColumnResize: false };
    expect((await mountAt(1000, autoWidth)).state()).toEqual({ pinned: true, scrolls: false });
    const overflows = await mountAt(900, autoWidth);
    expect(overflows.state()).toEqual({ pinned: true, scrolls: true });
    expect(overflows.st.minTableWidth).toBeDefined();
  });

  // Regression: the measured fill raised each equal share to its column minimum, so unequal
  // minimums summed past the pane and the trailing columns were clipped with no scrollbar.
  it.each([
    {
      name: "unequal minimums that fit share the pane exactly",
      mins: [110, 80, 96, 70, 90, 90, 104],
      rendered: { type: 56 },
      pane: 702,
      scrolls: false,
    },
    {
      name: "fixed columns rendered wider than declared leave the minimums no room",
      mins: [160],
      rendered: { type: 300 },
      pane: 400,
      scrolls: true,
    },
  ])("measured fill: $name", async ({ mins, rendered, pane, scrolls }) => {
    const flexIds = mins.map((_, i) => `f${i}`);
    const cols: OTableColumnDef[] = [
      ...mins.map((minSize, i) => ({
        id: flexIds[i],
        header: flexIds[i],
        accessorKey: "name",
        size: 200,
        minSize,
        meta: { flex: true },
      })),
      { id: "type", header: "Type", accessorKey: "type", size: 56 },
    ];
    const widths: Record<string, number> = { "o2-table-th-type": rendered.type };
    const clientWidth = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(pane);
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        return { width: widths[this.getAttribute("data-test") || ""] ?? 0 } as DOMRect;
      });
    try {
      const wrapper = mount(OTable, {
        props: { data, columns: cols, enableColumnResize: true, defaultColumns: false } as any,
      });
      await flushPromises();
      const st: any = (wrapper.vm.$ as any).setupState;
      st.containerWidth = pane;
      await flushPromises();

      const filled = flexIds.map((id) => colVar(wrapper, id));
      filled.forEach((w, i) => expect(w).toBeGreaterThanOrEqual(mins[i]));
      const total = filled.reduce((a, b) => a + b, 0) + rendered.type;
      if (scrolls) expect(total).toBeGreaterThan(pane);
      else expect(total).toBe(pane);
      expect(st.allowHorizontalScroll).toBe(scrolls);
    } finally {
      clientWidth.mockRestore();
      rect.mockRestore();
    }
  });

  // Regression: a non-resizable table whose fixed columns alone overflow gave its
  // autoWidth column 0px on a laptop (Alert History hid every alert name).
  it("non-resizable: floors the table width so an autoWidth column keeps its size", async () => {
    const wrapper = mount(OTable, {
      props: {
        data,
        columns: [
          { id: "name", header: "Name", accessorKey: "name", size: 200, meta: { autoWidth: true } },
          { id: "type", header: "Type", accessorKey: "type", size: 700 },
          { id: "actions", header: "Actions", isAction: true, size: 80 },
        ],
        defaultColumns: false,
        tableId: "autowidth-floor",
      } as any,
    });
    await flushPromises();
    const st: any = (wrapper.vm.$ as any).setupState;
    const minWidth = () =>
      (wrapper.find('[data-test="o2-table"]').attributes("style") || "").match(
        /min-width:\s*(\d+)px/,
      )?.[1];

    st.containerWidth = 1200;
    await flushPromises();
    expect(st.allowHorizontalScroll).toBe(false);
    expect(minWidth()).toBeUndefined();

    st.containerWidth = 600;
    await flushPromises();
    expect(st.allowHorizontalScroll).toBe(true);
    expect(Number(minWidth())).toBeGreaterThanOrEqual(980);
  });
});
