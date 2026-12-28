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

import { describe, expect, it } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import RcaReportView from "./RcaReportView.vue";

const stubs = {
  OPopover: { props: ["open"], template: "<div><slot v-if='open' /></div>" },
};
const HTML = "<div><h2>Root cause</h2><p>A leak.</p><h2>Timeline</h2></div>";

const mountView = (props: Record<string, unknown> = {}) =>
  mount(RcaReportView, {
    props: { html: HTML, cardState: "analyzed", timezone: "UTC", ...props },
    global: { plugins: [i18n, store], stubs },
  });
const byTest = (wrapper: VueWrapper, id: string) => wrapper.find(`[data-test="${id}"]`);

describe("RcaReportView", () => {
  it("shows the report with an index of its own headings, and its copy and download buttons", async () => {
    const wrapper = mountView({ canCopySummary: true, showOpenThread: true });
    await wrapper.vm.$nextTick();
    await wrapper.vm.$nextTick();

    expect(
      wrapper.findAll('[data-test="rca-report-index-item"]').map((item) => item.text()),
    ).toEqual(["Root cause", "Timeline"]);
    for (const [id, event] of [
      ["rca-report-copy-btn", "copy-report"],
      ["rca-report-copy-summary-btn", "copy-summary"],
      ["rca-report-download-btn", "download-report"],
      ["rca-report-open-thread-btn", "open-thread"],
    ]) {
      await byTest(wrapper, id).trigger("click");
      expect(wrapper.emitted(event)).toHaveLength(1);
    }
  });

  it("offers no summary without an answer, and no way to a thread that already shows", () => {
    const wrapper = mountView();
    expect(byTest(wrapper, "rca-report-copy-summary-btn").exists()).toBe(false);
    expect(byTest(wrapper, "rca-report-open-thread-btn").exists()).toBe(false);
  });

  it("previews the copied Markdown and closes the preview", async () => {
    const copyPreview = "# Title · incident analysis\nLink: x";
    const wrapper = mountView({ copyPreview });

    expect(byTest(wrapper, "rca-copy-preview").text()).toContain("Copied to clipboard");
    expect(byTest(wrapper, "rca-copy-preview-text").text()).toBe(copyPreview);
    await byTest(wrapper, "rca-copy-preview-close").trigger("click");
    expect(wrapper.emitted("close-preview")).toHaveLength(1);
    expect(byTest(mountView(), "rca-copy-preview").exists()).toBe(false);
  });

  it("without a report says whether it is loading, unreadable, still to come or absent", async () => {
    const wrapper = mountView({ html: "", loading: true });
    expect(byTest(wrapper, "rca-report-tab-loading").exists()).toBe(true);

    await wrapper.setProps({ loading: false, failed: true });
    await byTest(wrapper, "rca-report-retry-btn").trigger("click");
    expect(wrapper.emitted("retry-report")).toHaveLength(1);

    await wrapper.setProps({ failed: false, cardState: "investigating" });
    expect(byTest(wrapper, "rca-report-pending-panel").text()).toContain("Investigating");
    await byTest(wrapper, "rca-report-follow-thread").trigger("click");
    expect(wrapper.emitted("open-thread")).toHaveLength(1);
    expect(wrapper.emitted("open-analysis")).toBeUndefined();
    await wrapper.setProps({ waitingInput: true });
    expect(byTest(wrapper, "rca-report-pending-panel").text()).toContain("waiting for an answer");

    await wrapper.setProps({ cardState: "cancelled" });
    expect(byTest(wrapper, "rca-report-none-panel").text()).toContain("No report for this run");
    await byTest(wrapper, "rca-report-follow-thread").trigger("click");
    expect(wrapper.emitted("open-analysis")).toHaveLength(1);
    expect(byTest(wrapper, "rca-report-copy-btn").exists()).toBe(false);
  });
});
