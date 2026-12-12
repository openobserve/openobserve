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
import { describe, expect, it, vi } from "vitest";

import OnCallReportCard from "@/components/oncall/OnCallReportCard.vue";
import i18n from "@/locales";
import type { OnCallResponseReport } from "@/ts/interfaces/oncall";

const copyToClipboard = vi.hoisted(() => vi.fn());
vi.mock("@/utils/clipboard", () => ({ copyToClipboard }));

const stubs = {
  OCard: { name: "OCard", template: "<div><slot /></div>" },
  OCardSection: { name: "OCardSection", template: "<div><slot /></div>" },
  OText: { name: "OText", template: "<span><slot /></span>" },
  OSkeleton: { name: "OSkeleton", template: "<div class='skeleton' />" },
  OTimeCell: { name: "OTimeCell", props: ["value", "unit"], template: "<time>{{ value }}</time>" },
};

function render(report: OnCallResponseReport | null, loading = false) {
  return mount(OnCallReportCard, {
    props: { report, loading },
    global: { plugins: [i18n], stubs },
  });
}

const report = (body: string): OnCallResponseReport => ({
  report: body,
  model: "sonnet",
  generated_at: 1_759_000_000_000_000,
});

describe("OnCallReportCard", () => {
  it("renders nothing at all when no agent reported", () => {
    const wrapper = render(null);

    expect(wrapper.find('[data-test="oncall-report-card"]').exists()).toBe(false);
  });

  it("renders the report's markdown as html", () => {
    const wrapper = render(report("## Subject Summary\n\nThe pool was **exhausted**."));

    const card = wrapper.find('[data-test="oncall-report-card"]');
    expect(card.find("h2").text()).toBe("Subject Summary");
    expect(card.find("strong").text()).toBe("exhausted");
  });

  it("drops the verdict block the card above already renders as a sentence", () => {
    const wrapper = render(
      report('# Alert Analysis Report\n\nBody.\n\n```json verdict\n{"probable_cause":"x"}\n```'),
    );

    const text = wrapper.text();
    expect(text).toContain("Body.");
    expect(text).not.toContain("probable_cause");
  });

  it("shows model-written HTML as text, never as elements", () => {
    const wrapper = render(
      report("Fine.\n\n<img src=x onerror=alert(1)>\n\n<script>bad()</script>"),
    );

    const card = wrapper.find('[data-test="oncall-report-card"]').element;
    expect(card.querySelector("img")).toBeNull();
    expect(card.querySelector("script")).toBeNull();
    expect(card.querySelector("[onerror]")).toBeNull();
    expect(card.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  it("labels the report as a snapshot taken when it was written", () => {
    const wrapper = render(report("Body."));

    const snapshot = wrapper.find('[data-test="oncall-report-snapshot"]');
    expect(snapshot.text()).toContain("at report time ·");
    expect(snapshot.find("time").text()).toBe("1759000000000000");
  });

  describe("a report in the agent's usual shape", () => {
    const STRUCTURED = `# Alert Analysis Report

## Subject Summary
- **Subject**: node_cpu (alert)
- **Severity**: P2
- **Affected Services**: querier

## Impact Assessment
- **Failed Requests**: N/A
- **Data Loss**: No

## Evidence

### Metrics Analysis
- iowait is 60-80% [e2].

### Log Patterns
Not queried — metrics explain it.

### Earlier Faults
None

## Timeline
- 10:50:03 - Alert fires

## Actions
- Fix the alert's formula.

## Executive Summary

**Potential Cause**: The node's high CPU is iowait, not CPU saturation — a querier reads heavily.
`;

    it("leads with the answer, then what to do, then the timeline and evidence, then the tables", () => {
      const card = render(report(STRUCTURED)).find('[data-test="oncall-report-structured"]');
      const order = [
        "oncall-report-answer",
        "oncall-report-actions",
        "oncall-report-timeline",
        "oncall-report-evidence",
        "oncall-report-details",
      ].map((id) => card.html().indexOf(`data-test="${id}"`));

      expect(order.every((at) => at >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      expect(card.find('[data-test="oncall-report-cause"]').text()).toBe(
        "The node's high CPU is iowait, not CPU saturation",
      );
    });

    it("says the ongoing status is the report's view, not the page's", () => {
      const ongoing = STRUCTURED.replace(
        "- **Data Loss**: No",
        "- **Data Loss**: No\n- **Status**: Ongoing",
      );
      const status = render(report(ongoing)).find('[data-test="oncall-report-status"]');

      expect(status.text()).toBe("Ongoing when written");
    });

    it("keeps every subject and impact row, with no Field/Value header", () => {
      const details = render(report(STRUCTURED)).find('[data-test="oncall-report-details"]');
      const rows = details.findAll("tr").map((row) => row.find("th").text());

      expect(rows).toEqual([
        "Subject",
        "Severity",
        "Affected Services",
        "Failed Requests",
        "Data Loss",
      ]);
      expect(details.find("thead").exists()).toBe(false);
      expect(details.text()).toContain("Subject summary");
      expect(details.text()).toContain("Impact assessment");
    });

    it("folds the evidence nobody found into one line", () => {
      const evidence = render(report(STRUCTURED)).find('[data-test="oncall-report-evidence"]');

      expect(evidence.find('[data-test="oncall-report-evidence-quiet"]').text()).toContain(
        "Skipped: Logs · None found: Earlier faults",
      );
    });

    it("renders repeated subsection titles and stray notes, and updates them in place", async () => {
      const md = STRUCTURED.replace(
        "### Earlier Faults\nNone",
        "### Notes\nFirst note.\n\n### Notes\nSecond note.\n\n### Earlier Faults\nNone",
      ).replace("## Timeline\n", "## Timeline\nAll times UTC.\n");
      const wrapper = render(report(md));
      // Vue checks keys when it patches a list, so the report is replaced once.
      await wrapper.setProps({
        report: report(md.replace("Second note.", "Second note, revised.")),
      });
      const card = wrapper.find('[data-test="oncall-report-structured"]');

      expect(card.text()).toContain("First note.");
      expect(card.text()).toContain("Second note, revised.");
      expect(card.find('[data-test="oncall-report-extra"]').text()).toContain("All times UTC.");
    });

    it("copies the report's own markdown", async () => {
      const wrapper = render(report(STRUCTURED));

      await wrapper.find('[data-test="oncall-report-copy"]').trigger("click");
      await flushPromises();

      expect(copyToClipboard).toHaveBeenCalledWith(STRUCTURED, expect.any(Function));
    });
  });

  it("marks each new day with its own date row and keeps the time column to times", () => {
    const md = `## Timeline
- 2026-11-11 22:45 UTC — Window opens.
- 2026-11-11 22:45 → 2026-11-12 04:45 UTC — Continuous scanning.
- 2026-11-12 04:45:15 UTC — Alert \`VPC_Flow\` fires.

## Executive Summary

**Potential Cause**: Internet-wide scanning probed admin ports for hours.
`;
    const timeline = render(report(md)).find('[data-test="oncall-report-timeline"]');

    expect(
      timeline.findAll('[data-test="oncall-report-timeline-day"]').map((d) => d.text()),
    ).toEqual(["Nov 11", "Nov 12"]);
    const times = timeline
      .findAll('[data-test^="oncall-report-timeline-"]:not([data-test$="-day"])')
      .map((row) => row.find("span").text());
    expect(times).toEqual(["22:45", "22:45 →\nNov 12 04:45", "04:45:15"]);
  });

  it("shows no date rows when every event is on one day", () => {
    const md = `## Timeline
- 2026-11-11 22:45 UTC — Window opens.
- 2026-11-11 23:10 UTC — Alert fires.

## Executive Summary

**Potential Cause**: Internet-wide scanning probed admin ports for hours.
`;
    const timeline = render(report(md)).find('[data-test="oncall-report-timeline"]');

    expect(timeline.find('[data-test="oncall-report-timeline-day"]').exists()).toBe(false);
  });

  it("skeletons while loading rather than reading as an empty report", () => {
    const wrapper = render(null, true);

    expect(wrapper.find('[data-test="oncall-report-loading"]').exists()).toBe(true);
  });
});
