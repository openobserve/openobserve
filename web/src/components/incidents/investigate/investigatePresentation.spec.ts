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

import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import i18n from "@/locales";
import type { RcaSkippedPage } from "@/services/incidents";
import { rcaHypothesis, rcaRunItem, rcaRunSummary } from "@/test/unit/fixtures/rcaThread";
import { gt } from "@/types/i18n";
import InvestigateHypotheses from "./InvestigateHypotheses.vue";
import {
  compareRunSummaries,
  parseCapturedEvidenceSummary,
  runLabel,
  skippedPageLine,
} from "./investigatePresentation";

const us = (time: string) => Date.parse(`2026-11-18T${time}:00Z`) * 1_000;
const oldRun = rcaRunItem({ trigger: "auto_new_alert_type", started_at: us("14:05") });
const run = { ...oldRun, run_number: 3, started_at: us("14:45") };

describe("Investigate run history", () => {
  it("uses a stored run number and the trigger time", () => {
    expect(runLabel(run, "UTC", gt)).toBe("Run 3 · new alert · 14:45");
  });
  it("keeps a legacy run's trigger and start time", () => {
    expect(runLabel(oldRun, "UTC", gt)).toBe("new alert · 14:05");
  });
  it.each([
    ["cooling_down", " · until 14:55"],
    ["in_flight", ""],
  ] as const)("formats a skipped page during %s", (reason, suffix) => {
    const page: RcaSkippedPage = {
      at_us: us("14:50"),
      reason,
      covering_run_id: run.run_id,
      covering_run_number: 3,
      retry_after_us: us("14:55"),
    };
    expect(skippedPageLine(page, run, "UTC", gt)).toBe(
      `Page 14:50 · no new analysis · covered by Run 3${suffix}`,
    );
  });
});

describe("Captured evidence counts", () => {
  it.each([
    [
      "Requests crossed the route limit · 7,412 rows",
      "Requests crossed the route limit",
      { value: 7412, unit: "rows" },
    ],
    ["3 rows · 120 total · took 15 ms", "", { value: 120, unit: "rows" }],
    ["No matches on 17 Nov", "No matches on 17 Nov", undefined],
  ])("separates the captured count in %s", (summary, description, count) => {
    expect(parseCapturedEvidenceSummary(summary)).toEqual(
      count ? { description, count } : { description },
    );
  });
});

describe("Investigate hypothesis ledger", () => {
  const oldHypothesis = rcaHypothesis();
  const hypothesis = rcaHypothesis({
    prediction: "Pool saturates on every instance.",
    refutation: "Pool saturates before rollout.",
    checks: [{ check: "temporal_precedence", result: "pass", evidence_ids: [] }],
  });
  it("compares checks when a hypothesis keeps the same status", () => {
    const before = rcaRunSummary({ hypotheses: [hypothesis] });
    const after = rcaRunSummary({
      hypotheses: [
        {
          ...hypothesis,
          checks: [{ check: "temporal_precedence", result: "fail", evidence_ids: [] }],
        },
      ],
    });

    const diff = compareRunSummaries(before, after);
    expect(diff.changed).toEqual([]);
    expect(diff.ledgerChanged).toEqual([{ before: hypothesis, after: after.hypotheses[0] }]);
  });

  it("hides grading for ruled-out hypotheses and keeps their live Reopen action", async () => {
    const excluded = rcaHypothesis({ id: "h2", statement: "Traffic spike", status: "ruled_out" });
    const wrapper = mount(InvestigateHypotheses, {
      props: {
        summary: rcaRunSummary({ hypotheses: [hypothesis, excluded] }),
        selected: "h1",
        org: "test-org",
        timezone: "UTC",
        feedback: [],
        finished: true,
        saving: false,
        canSteer: false,
        steering: false,
        pending: new Map(),
      },
    });
    try {
      expect(wrapper.find('[data-test="incident-hyp-h1-accept"]').exists()).toBe(true);
      expect(wrapper.find('[data-test="incident-hyp-h2-accept"]').exists()).toBe(false);
      expect(wrapper.find('[data-test="incident-hyp-h2-reject"]').exists()).toBe(false);
      const reopen = '[aria-label="Ask the agent to reopen: Traffic spike"]';
      expect(wrapper.find(reopen).exists()).toBe(false);
      await wrapper.setProps({ finished: false, canSteer: true });
      await wrapper.get(reopen).trigger("click");
      expect(wrapper.emitted("steer")).toEqual([["h2", "reopen"]]);
    } finally {
      wrapper.unmount();
    }
  });

  it.each([
    [oldHypothesis, false, false],
    [hypothesis, true, false],
    [hypothesis, false, true],
  ] as const)("uses method rows only from a current ledger", (item, legacy, visible) => {
    const wrapper = mount(InvestigateHypotheses, {
      props: {
        summary: rcaRunSummary({ hypotheses: [item], legacy }),
        selected: "h1",
        org: "test-org",
        timezone: "UTC",
        feedback: [],
        finished: true,
        saving: false,
        canSteer: false,
        steering: false,
        pending: new Map(),
      },
      global: { plugins: [i18n] },
    });
    const ledger = wrapper.find('[data-test="incident-hyp-ledger"]');
    expect(ledger.exists()).toBe(visible);
    if (visible) {
      expect(ledger.text()).toContain("Predicts: Pool saturates on every instance.");
      expect(ledger.text()).toContain("Would refute: Pool saturates before rollout.");
      expect(ledger.text()).toContain("Order pass · Path not checked");
    }
    wrapper.unmount();
  });
});
