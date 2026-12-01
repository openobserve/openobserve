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
});
