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
import { mount, flushPromises } from "@vue/test-utils";
import SearchResult from "@/plugins/logs/SearchResult.vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";

vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: () => ({ push: vi.fn() }),
}));

const ANSI = { _timestamp: 1, body: "\u001b[32m  LOG\u001b[39m  one\n  two", service_name: "pay" };
const PLAIN = { _timestamp: 2, body: "  plain\n  text", service_name: "pay" };

const oTableStub = {
  name: "OTable",
  props: ["data", "columns"],
  template: `<div><div v-for="(row, i) in data" :key="i">
    <div v-for="id in ['source', 'body']" :key="id" :data-test="id + '-' + i">
      <slot :name="'cell-' + id" :row="row" :value="id === 'source' ? row : row[id]" />
    </div>
  </div></div>`,
};

describe("SearchResult ANSI log lines", () => {
  let wrapper: any;

  const show = async (columns: string[], wrap: boolean) => {
    const { searchObj } = wrapper.vm;
    searchObj.meta.logsVisualizeToggle = "logs";
    searchObj.meta.toggleSourceWrap = wrap;
    searchObj.data.resultGrid.columns = columns.map((id) => ({
      id,
      name: id,
      accessorFn: (row: any) => (id === "source" ? row : row[id]),
    }));
    searchObj.data.queryResults = { hits: [ANSI, PLAIN] };
    await flushPromises();
    await vi.waitFor(() =>
      expect(wrapper.find(`[data-test="${columns[0]}-1"] .log-cell-html`).exists()).toBe(true),
    );
  };
  const cell = (id: string) => wrapper.find(`[data-test="${id}"] .log-cell-html`);

  beforeEach(async () => {
    HTMLElement.prototype.scrollTo = vi.fn();
    store.state.zoConfig = { timestamp_column: "_timestamp" };
    wrapper = mount(SearchResult, {
      global: {
        provide: { store },
        plugins: [i18n],
        stubs: {
          DetailTable: true,
          ChartRenderer: true,
          SanitizedHtmlRenderer: true,
          CellActions: true,
          PatternDetailsDialog: true,
          ODrawer: true,
          OContextMenu: { template: `<div><slot name="trigger" /></div>` },
          OTable: oTableStub,
          JsonPreview: true,
        },
      },
      props: { expandedLogs: [] },
    });
    await flushPromises();
  });

  afterEach(() => {
    wrapper.vm.searchObj.meta.toggleSourceWrap = false;
    wrapper.unmount();
  });

  it("shows only the ANSI row as a line and keeps the other row as JSON", async () => {
    await show(["source"], false);
    expect(cell("source-0").element.textContent).toBe("  LOG  one   two");
    expect(cell("source-0").classes()).toContain("whitespace-pre");
    expect(cell("source-1").element.textContent).toContain('"service_name":"pay"');
    expect(cell("source-1").classes().join(" ")).not.toContain("whitespace-pre");
  });

  it("keeps line breaks of an ANSI row when wrap is on", async () => {
    await show(["source"], true);
    expect(cell("source-0").element.textContent).toBe("  LOG  one\n  two");
    expect(cell("source-0").classes()).toContain("whitespace-pre-wrap");
  });

  it("leaves the whitespace of a plain body column alone", async () => {
    await show(["body"], true);
    expect(cell("body-0").classes()).toContain("whitespace-pre-wrap");
    expect(cell("body-1").classes().join(" ")).not.toContain("whitespace-pre");
  });

  it("leaves the HTML of a plain cell untouched when wrap is off", async () => {
    await show(["body"], false);
    expect(cell("body-0").element.textContent).toBe("  LOG  one   two");
    expect(cell("body-1").element.textContent).toBe(PLAIN.body);
  });

  it("copies the whole record from source and plain text from an ANSI field", () => {
    const { logLineCopyText } = wrapper.vm;
    expect(logLineCopyText("source", ANSI, ANSI)).toBeUndefined();
    expect(logLineCopyText("body", ANSI, ANSI.body)).toBe("  LOG  one\n  two");
    expect(logLineCopyText("body", PLAIN, PLAIN.body)).toBeUndefined();
  });

  it("strips ANSI codes from the plain fallback", () => {
    expect(wrapper.vm.plainCellValue("source", ANSI, ANSI)).toBe("  LOG  one   two");
    expect(wrapper.vm.plainCellValue("source", PLAIN, PLAIN)).toBe(PLAIN);
  });
});
