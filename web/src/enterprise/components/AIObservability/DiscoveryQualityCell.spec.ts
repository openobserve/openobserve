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

import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, describe, expect, it } from "vitest";
import type { LlmDiscoveryIssue } from "@/services/llm-discovery.service";
import DiscoveryQualityCell from "./DiscoveryQualityCell.vue";

enableAutoUnmount(afterEach);

function issue(
  name: string,
  value: LlmDiscoveryIssue["value"],
  healthy: LlmDiscoveryIssue["healthy"],
): LlmDiscoveryIssue {
  return {
    scoreConfigId: name,
    scoreConfigName: name,
    scoreConfigVersion: null,
    value,
    healthy,
    sourceType: "code",
    evaluatorTraceId: null,
    timestamp: 1_760_000_000_000_000,
  };
}

const relevance = issue("Relevance", 0.2, { kind: "numeric", direction: "gte", value: 0.7 });
const hallucinations = issue("Hallucinations", 3, { kind: "numeric", direction: "lte", value: 2 });
const tone = issue("Tone", "poor", { kind: "categorical", categories: ["good", "great"] });
const grounded = issue("Grounded", false, { kind: "boolean", value: true });

const cases = [
  ["numeric minimum", relevance, "Relevance 0.20 (healthy ≥ 0.7)"],
  ["numeric maximum", hallucinations, "Hallucinations 3.00 (healthy ≤ 2)"],
  [
    "numeric score just below its healthy threshold",
    issue("Relevance", 0.69999, { kind: "numeric", direction: "gte", value: 0.7 }),
    "Relevance 0.69999 (healthy ≥ 0.7)",
  ],
  [
    "numeric score below a tiny healthy threshold",
    issue("Relevance", 7e-22, { kind: "numeric", direction: "gte", value: 7.0000001e-22 }),
    "Relevance 7E-22 (healthy ≥ 7.0000001E-22)",
  ],
  ["categorical", tone, "Tone: poor (healthy: good, great)"],
  ["boolean", grounded, "Grounded: false (healthy: true)"],
  [
    "repeating numeric score",
    issue("Relevance", 2 / 3, { kind: "numeric", direction: "gte", value: 0.7 }),
    "Relevance 0.67 (healthy ≥ 0.7)",
  ],
  [
    "numeric score far below its healthy threshold",
    issue("Relevance", 0.123456, { kind: "numeric", direction: "gte", value: 0.7 }),
    "Relevance 0.12 (healthy ≥ 0.7)",
  ],
  [
    "numeric score just above its healthy maximum",
    issue("Hallucinations", 2.0000123456, { kind: "numeric", direction: "lte", value: 2 }),
    "Hallucinations 2.00001 (healthy ≤ 2)",
  ],
  [
    "numeric score a float step below its healthy threshold",
    issue("Relevance", 0.7 - 2 ** -53, { kind: "numeric", direction: "gte", value: 0.7 }),
    "Relevance 0.6999999999999998 (healthy ≥ 0.7)",
  ],
  [
    "tiny numeric score",
    issue("Relevance", 0.000324, { kind: "numeric", direction: "gte", value: 0.001 }),
    "Relevance 0.00032 (healthy ≥ 0.001)",
  ],
] as const;

describe("DiscoveryQualityCell", () => {
  it.each(cases)("shows one %s failure in amber", (_, failure, label) => {
    const wrapper = mount(DiscoveryQualityCell, { props: { quality: "issue", issues: [failure] } });

    const cell = wrapper.get('[data-test="discovery-quality-cell"]');
    expect(cell.text()).toBe(label);
    expect(cell.classes()).toContain("text-status-warning-text");
  });

  it("summarizes long score names in red and discloses all failures from a focusable button", async () => {
    const failures = [cases[0], cases[1], cases[4], cases[5]];
    const longName = "Relevance to the original customer request and all preceding messages";
    const wrapper = mount(DiscoveryQualityCell, {
      props: {
        quality: "multiple",
        issueCount: 4,
        issues: [
          { ...relevance, scoreConfigName: longName },
          ...failures.slice(1).map(([, failure]) => failure),
        ],
      },
      attachTo: document.body,
    });

    const cell = wrapper.get('[data-test="discovery-quality-cell"]');
    expect(cell.text()).toBe(`${longName}, Hallucinations, and 2 more`);
    expect(cell.classes()).toContain("text-status-error-text");

    const trigger = cell.get<HTMLButtonElement>("button");
    expect(trigger.element.tabIndex).toBe(0);
    trigger.element.focus();
    await trigger.trigger("click");
    await flushPromises();

    const popover = document.querySelector('[role="dialog"][aria-label="Failing scores"]');
    expect(popover?.textContent).toContain(`${longName} 0.20 (healthy ≥ 0.7)`);
    for (const [, , label] of failures.slice(1)) expect(popover?.textContent).toContain(label);
  });

  it("lists both score names without a remainder when two failed", () => {
    const wrapper = mount(DiscoveryQualityCell, {
      props: { quality: "multiple", issueCount: 2, issues: [tone, grounded] },
    });
    expect(wrapper.get('[data-test="discovery-quality-cell"]').text()).toBe("Tone and Grounded");
  });

  it("keeps the aggregate labels when no score details are present", async () => {
    const wrapper = mount(DiscoveryQualityCell, { props: { quality: "issue" } });
    const cell = wrapper.get('[data-test="discovery-quality-cell"]');
    expect(cell.text()).toBe("Issue");

    await wrapper.setProps({ quality: "multiple", issueCount: 3, issues: [] });
    expect(cell.text()).toBe("Multiple (3)");
  });
});
