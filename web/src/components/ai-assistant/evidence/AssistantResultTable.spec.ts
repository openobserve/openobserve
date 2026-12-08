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

import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";

import { raw } from "@/types/i18n";
import AssistantResultTable from "./AssistantResultTable.vue";

const rows = [
  { service_name: "checkout", upstream: "payments", error: "upstream timed out", errors: "121" },
  { service_name: "cart", upstream: "inventory", error: "conn refused", errors: "9" },
];

const mountTable = (countFirst = true) =>
  mount(AssistantResultTable, {
    props: { rows, label: raw("Results"), dataTest: "result-table", countFirst },
    attachTo: document.body,
  });

// jsdom lays nothing out, so the scroller reports the widths a narrow pane would.
function overflow(el: HTMLElement, scrollLeft: number): void {
  Object.defineProperty(el, "scrollWidth", { configurable: true, value: 640 });
  Object.defineProperty(el, "clientWidth", { configurable: true, value: 380 });
  el.scrollLeft = scrollLeft;
  el.dispatchEvent(new Event("scroll"));
}

const headers = (wrapper: ReturnType<typeof mountTable>) =>
  wrapper.findAll("thead th").map((th) => th.text());

describe("AssistantResultTable", () => {
  afterEach(() => (document.body.innerHTML = ""));

  it("keeps the query's column order and shows no edge cue while the rows fit", async () => {
    const wrapper = mountTable();
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-result-table-fade"]').exists()).toBe(false);
    expect(headers(wrapper)).toEqual(["service_name", "upstream", "error", "errors"]);
  });

  it("fades the cut edge and keeps the count column in view when the rows overflow", async () => {
    const wrapper = mountTable();
    await flushPromises();
    const scroller = wrapper.get('[data-test="o2-table-scroll-container"]').element as HTMLElement;
    overflow(scroller, 0);
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-result-table-fade"]').exists()).toBe(true);
    expect(headers(wrapper)).toEqual(["errors", "service_name", "upstream", "error"]);
    overflow(scroller, 260);
    await flushPromises();
    expect(wrapper.find('[data-test="assistant-result-table-fade"]').exists()).toBe(false);
  });

  it("keeps the query's column order on overflow unless it is asked to lead with the count", async () => {
    const wrapper = mountTable(false);
    await flushPromises();
    overflow(wrapper.get('[data-test="o2-table-scroll-container"]').element as HTMLElement, 0);
    await flushPromises();
    expect(headers(wrapper)).toEqual(["service_name", "upstream", "error", "errors"]);
  });

  it("shows each value through the caller's format", async () => {
    const wrapper = mount(AssistantResultTable, {
      props: {
        rows,
        label: raw("Results"),
        dataTest: "result-table",
        format: (key: string, value: string | undefined) =>
          key === "errors" ? `${value} errors` : (value ?? ""),
      },
      attachTo: document.body,
    });
    await flushPromises();
    expect(wrapper.text()).toContain("121 errors");
    expect(wrapper.text()).toContain("checkout");
  });

  it("#17506-27: shows server times in the org zone and, when asked, whole counts grouped as the prose does", async () => {
    const mountRows = (groupCounts: boolean) =>
      mount(AssistantResultTable, {
        props: {
          rows: [
            {
              _timestamp: "2026-11-30T19:00:00",
              count: "276008",
              avg: "1234.5",
              id: "9007199254740993",
            },
            { _timestamp: "2026-11-30T20:00:00Z", count: "12", avg: "2", id: "1" },
          ],
          label: raw("Results"),
          dataTest: "result-table",
          groupCounts,
        },
        attachTo: document.body,
      });
    const cells = (wrapper: ReturnType<typeof mountRows>) =>
      wrapper.findAll("tbody tr").map((tr) => tr.findAll("td").map((td) => td.text()));
    const grouped = mountRows(true);
    await flushPromises();
    expect(cells(grouped)).toEqual([
      ["2026-11-30 19:00 UTC", "276,008", "1234.5", "9007199254740993"],
      ["2026-11-30 20:00 UTC", "12", "2", "1"],
    ]);
    const asSent = mountRows(false);
    await flushPromises();
    expect(cells(asSent)[0]).toEqual([
      "2026-11-30 19:00 UTC",
      "276008",
      "1234.5",
      "9007199254740993",
    ]);
  });

  it("#17506-27: leaves a number that names something ungrouped, a year, port, code or id", async () => {
    const wrapper = mount(AssistantResultTable, {
      props: {
        rows: [
          {
            year: "2026",
            port: "8080",
            code: "10002",
            http_status: "500",
            user_id: "10002",
            userId: "1234567",
            httpStatus: "404",
            paid: "10002",
            requests: "10002",
          },
        ],
        label: raw("Results"),
        dataTest: "result-table",
        groupCounts: true,
      },
      attachTo: document.body,
    });
    await flushPromises();
    const cells = wrapper.findAll("tbody td").map((td) => td.text());
    expect(cells).toEqual([
      "2026",
      "8080",
      "10002",
      "500",
      "10002",
      "1234567",
      "404",
      "10,002",
      "10,002",
    ]);
    wrapper.unmount();
  });
});
