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

import { renderReportFragment } from "@/utils/oncall/reportMarkdown";
import { isEmptyValue, parseReport, reportFacts, splitLead } from "@/utils/oncall/reportSections";

// Trimmed from a real node-CPU alert report.
const CPU = `# Alert Analysis Report

## Subject Summary
- **Subject**: OPS_P2_K8S_Node_High_Cpu_Utilization (alert) on stream \`system_cpu_utilization\`
- **Severity**: P2
- **Resolved**: Ongoing (periodic — recurs every ~10 min)
- **Duration**: at least 2h45m (08:10–10:55 UTC); ongoing
- **Affected Services**: openobserve (zo1-openobserve-querier-0); node ip-10-2-39-17
- **Customer Impact**: No user-facing outage identified.

## Impact Assessment
- **Peak Error Rate**: N/A (node resource signal, not a request/error event)
- **Failed Requests**: N/A
- **Data Loss**: No
- **SLA Breach**: Yes

## Evidence

### Service Dependencies
Not applicable — this is a node-level resource signal.

### Distributed Traces
Not applicable — no service-span stream covers the querier.

### Log Patterns
Not queried — the mechanism is fully explained by metrics.

### Metrics Analysis
- Per-state breakdown: **wait (iowait) = 60–80%** [e2][e5].

### Contributing Factors
1. The alert's PromQL counts iowait as CPU utilization.

### Earlier Faults
None

## Timeline
- 08:10:21 - OpenObserve querier pod created on node
- 08:40 - First peak ≥80% (84.8%)
- 10:50:03 - Alert fires: 100-idle=95.1%

## Actions

### Immediate
- Confirm the recurring query driving the reads
  and verify it is expected.
- Fix the alert to measure real CPU busy.

### Future
- Add anti-affinity for the querier.

## Executive Summary

**Potential Cause**: The node's "high CPU" is iowait, not CPU saturation — the querier pod runs a recurring heavy-read workload.

**Impact**: A P2 page fired for a node that is I/O-bound.

**Resolution**: Fix the alert's PromQL to exclude iowait.
`;

// Trimmed from a real incident report: dated, UTC timeline and an extra evidence subsection.
const INCIDENT = `# Incident Analysis Report

## Subject Summary
- **Resolved**: Ongoing — scanning continues at the last observation (04:45 UTC)
- **Affected Services**: AWS VPCs in \`us-east-2\` — \`vpc-03e33fe1eae7002e8\`

## Evidence

### Flow-Log Analysis (decisive)
- Rejected scanning is continuous [e3].

### Recent Changes
Change history not investigated — no tool access.

## Timeline

- 2026-11-11 22:45 UTC — Window opens [e3][e11].
- 2026-11-11 22:45 → 2026-11-12 04:45 UTC — Continuous internet scanning.
- 2026-11-12 04:45:15 UTC — Alert \`VPC_Flow\` fires; incident created [e1].

## Executive Summary

**Potential Cause**: The alert is a true-positive detection — internet-wide scanning is probing admin ports.
`;

describe("parseReport", () => {
  it("keeps nested bullets inside their step instead of making them steps", () => {
    const md = `## Executive Summary\n- **Potential Cause**: The pool ran dry.\n\n## Actions\n- Restart the pool\n  - drain node A first\n  - then node B\n- Page the DB owner`;
    expect(parseReport(md)?.immediate).toEqual([
      "Restart the pool\n- drain node A first\n- then node B",
      "Page the DB owner",
    ]);
  });

  it("folds a lone 'None …' into none found but keeps one that goes on to report something", () => {
    const md = `## Executive Summary\n- **Potential Cause**: The pool ran dry.\n\n## Evidence\n### Distributed Traces\nNone of the traces showed errors.\n### Metrics Analysis\nNone of the pods restarted, but memory doubled at 10:02.`;
    expect(parseReport(md)?.evidence.map((e) => e.empty)).toEqual(["none", null]);
  });

  it("keeps the summary's later paragraphs and lists as written", () => {
    const md = `## Executive Summary\n- **Potential Cause**: The connection pool ran completely dry — every worker held a connection.\n\n  Second paragraph stays.\n\n  - first point\n  - second point`;
    const report = parseReport(md);
    expect(report?.causeLead).toBe("The connection pool ran completely dry");
    expect(report?.causeRest).toContain("Every worker held a connection.\n\n");
    expect(report?.causeRest).toContain("- first point\n");
  });

  it("returns null when there is no executive summary cause, so the card falls back", () => {
    expect(parseReport("## Subject Summary\n\nThe pool was **exhausted**.")).toBeNull();
    expect(parseReport("## Executive Summary\n\n**Impact**: none")).toBeNull();
  });

  it("puts the cause first, split at the agent's dash into headline and detail", () => {
    const report = parseReport(CPU);

    expect(report?.causeLead).toBe(`The node's "high CPU" is iowait, not CPU saturation`);
    expect(report?.causeRest).toBe("The querier pod runs a recurring heavy-read workload.");
    expect(report?.impact).toBe("A P2 page fired for a node that is I/O-bound.");
    expect(report?.resolution).toBe("Fix the alert's PromQL to exclude iowait.");
  });

  it("separates immediate from future actions and keeps wrapped lines", () => {
    const report = parseReport(CPU);

    expect(report?.immediate).toEqual([
      "Confirm the recurring query driving the reads\nand verify it is expected.",
      "Fix the alert to measure real CPU busy.",
    ]);
    expect(report?.future).toEqual(["Add anti-affinity for the querier."]);
  });

  it("marks not-applicable and none evidence as empty, keeping real findings", () => {
    const evidence = parseReport(CPU)?.evidence ?? [];

    expect(evidence.map((e) => [e.kind, e.empty])).toEqual([
      ["dependencies", "skipped"],
      ["traces", "skipped"],
      ["logs", "skipped"],
      ["metrics", null],
      ["factors", null],
      ["earlierFaults", "none"],
    ]);
  });

  it("keeps unknown evidence subsections and treats 'not investigated' as skipped", () => {
    const evidence = parseReport(INCIDENT)?.evidence ?? [];

    expect(evidence.map((e) => [e.kind ?? e.title, e.empty])).toEqual([
      ["Flow-Log Analysis (decisive)", null],
      ["changes", "skipped"],
    ]);
  });

  it("reads timeline times with either dash and flags the firing", () => {
    const report = parseReport(CPU);

    expect(report?.timeline.map((e) => [e.time, e.fires])).toEqual([
      ["08:10:21", false],
      ["08:40", false],
      ["10:50:03", true],
    ]);
    expect(report?.timeZone).toBeNull();
  });

  it("splits a dated timeline into day, time and zone, ranges included", () => {
    const report = parseReport(INCIDENT);

    expect(report?.timeZone).toBe("UTC");
    expect(report?.timeline.map((e) => [e.date, e.time, e.fires])).toEqual([
      ["2026-11-11", "22:45", false],
      ["2026-11-11", "22:45 → 2026-11-12 04:45", false],
      ["2026-11-12", "04:45:15", true],
    ]);
  });

  it("drops seconds from approximate and whole-minute times only", () => {
    const md = CPU.replace(
      "- 08:40 - First peak",
      "- ~20:24:00 UTC — Alert becomes active\n- 18:35:00 UTC — Data starts\n- 08:40 - First peak",
    );

    expect(parseReport(md)?.timeline.map((e) => e.time)).toEqual([
      "08:10:21",
      "~20:24",
      "18:35",
      "08:40",
      "10:50:03",
    ]);
  });

  it("keeps the subject and impact fields as key/value pairs", () => {
    const report = parseReport(CPU);

    expect(report?.summary[0]).toEqual({
      key: "Subject",
      value: "OPS_P2_K8S_Node_High_Cpu_Utilization (alert) on stream `system_cpu_utilization`",
    });
    expect(report?.impactFields.map((f) => f.key)).toEqual([
      "Peak Error Rate",
      "Failed Requests",
      "Data Loss",
      "SLA Breach",
    ]);
  });

  it("strips a legacy verdict fence and keeps unknown top-level sections", () => {
    const md = `${CPU}\n## Blind Spots\n- No audit trail.\n\n\`\`\`json verdict\n{"a":1}\n\`\`\`\n`;
    const report = parseReport(md);

    expect(report?.extra).toEqual([{ title: "Blind Spots", body: "- No audit trail." }]);
  });
});

describe("parseReport keeps every line the agent wrote", () => {
  const LOOSE = `# RCA: querier disk reads

The page fired during a planned reindex.

## Subject Summary
- **Subject**: node_cpu (alert)
- Two nodes in the pool, only one affected.

## Timeline
All times UTC.
- 10:50 - Alert fires

## Actions
Owner: platform team.
- Fix the alert.

## Executive Summary
Short version first.

**Potential Cause**: The node's high CPU is iowait, not saturation.

**Confidence**: high

**Impact**: none.
`;

  it("moves stray text into notes titled by the block it came from", () => {
    const report = parseReport(LOOSE);

    expect(report?.summary).toEqual([{ key: "Subject", value: "node_cpu (alert)" }]);
    expect(report?.impact).toBe("none.");
    expect(report?.extra).toEqual([
      { title: "", body: "The page fired during a planned reindex." },
      { title: "Executive Summary", body: "Short version first.\n\n**Confidence**: high" },
      { title: "Subject Summary", body: "- Two nodes in the pool, only one affected." },
      { title: "Timeline", body: "All times UTC." },
      { title: "Actions", body: "Owner: platform team." },
    ]);
  });

  it("keeps a repeated executive label instead of overwriting the first", () => {
    const md = LOOSE.replace("**Impact**: none.", "**Impact**: none.\n\n**Impact**: also none.");

    expect(parseReport(md)?.extra.find((e) => e.title === "Executive Summary")?.body).toContain(
      "**Impact**: also none.",
    );
  });
});

describe("reportFacts", () => {
  it("derives status, duration, recurrence, service and only Yes chips", () => {
    const report = parseReport(CPU);
    if (!report) throw new Error("CPU fixture must parse");

    expect(reportFacts(report)).toEqual({
      status: "ongoing",
      duration: "at least 2h45m",
      recurrence: "recurs every ~10 min",
      services: "openobserve",
      dataLoss: false,
      slaBreach: true,
    });
  });

  it("drops a service list that says none and a duration that is not one", () => {
    const report = parseReport(INCIDENT);
    if (!report) throw new Error("incident fixture must parse");

    expect(reportFacts(report)).toMatchObject({
      status: "ongoing",
      duration: null,
      services: "AWS VPCs in us-east-2",
    });
  });
});

describe("helpers", () => {
  it("keeps a short cause whole", () => {
    expect(splitLead("Disk full on node-3.")).toEqual({ lead: "Disk full on node-3.", rest: "" });
  });

  it("treats N/A with only an aside as empty, but not N/A with a finding", () => {
    expect(isEmptyValue("N/A (memory-utilization metric, not a request signal)")).toBe(true);
    expect(isEmptyValue("No")).toBe(true);
    expect(isEmptyValue("None directly; possible query-latency degradation")).toBe(false);
  });

  it("turns citations into reference chips but leaves code literals alone", () => {
    const html = renderReportFragment(
      "Peak at 10:50 [e1][e12]; see `[e2]`.",
      (n) => `Evidence ${n}`,
    );

    expect(html).toContain(
      '<span class="report-ref" title="Evidence 1" aria-label="Evidence 1">1</span>',
    );
    expect(html).toContain(
      '<span class="report-ref" title="Evidence 12" aria-label="Evidence 12">12</span>',
    );
    expect(html).toContain("[e2]");
  });

  it("still escapes model-written markup around citations", () => {
    const html = renderReportFragment("<img src=x onerror=alert(1)> [e1]", () => '"><b>x</b>');

    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    expect(html).toContain("report-ref");
  });
});

describe("splitLead", () => {
  it("never leaves a stray ** when the seam falls inside bold text", () => {
    const { lead, rest } = splitLead(
      "A user granted **Owner and Key Vault — Administrator roles** on the subscription",
    );
    expect(lead).toBe("A user granted **Owner and Key Vault**");
    expect(rest).toBe("**Administrator roles** on the subscription");
  });
});
