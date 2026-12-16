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

import { enableAutoUnmount, mount } from "@vue/test-utils";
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
  ["numeric minimum", relevance, "Relevance 0.20 · fails, needs at least 0.7"],
  ["numeric maximum", hallucinations, "Hallucinations 3.00 · fails, needs at most 2"],
  [
    "numeric score just below its healthy threshold",
    issue("Relevance", 0.69999, { kind: "numeric", direction: "gte", value: 0.7 }),
    "Relevance 0.69999 · fails, needs at least 0.7",
  ],
  [
    "numeric score below a tiny healthy threshold",
    issue("Relevance", 7e-22, { kind: "numeric", direction: "gte", value: 7.0000001e-22 }),
    "Relevance 7E-22 · fails, needs at least 7.0000001E-22",
  ],
  ["categorical", tone, "Tone poor · fails, needs good, great"],
  ["boolean", grounded, "Grounded false · fails, needs true"],
  [
    "repeating numeric score",
    issue("Relevance", 2 / 3, { kind: "numeric", direction: "gte", value: 0.7 }),
    "Relevance 0.67 · fails, needs at least 0.7",
  ],
  [
    "numeric score far below its healthy threshold",
    issue("Relevance", 0.123456, { kind: "numeric", direction: "gte", value: 0.7 }),
    "Relevance 0.12 · fails, needs at least 0.7",
  ],
  [
    "numeric score just above its healthy maximum",
    issue("Hallucinations", 2.0000123456, { kind: "numeric", direction: "lte", value: 2 }),
    "Hallucinations 2.00001 · fails, needs at most 2",
  ],
  [
    "numeric score a float step below its healthy threshold",
    issue("Relevance", 0.7 - 2 ** -53, { kind: "numeric", direction: "gte", value: 0.7 }),
    "Relevance 0.6999999999999998 · fails, needs at least 0.7",
  ],
  [
    "tiny numeric score",
    issue("Relevance", 0.000324, { kind: "numeric", direction: "gte", value: 0.001 }),
    "Relevance 0.00032 · fails, needs at least 0.001",
  ],
] as const;

const OTooltipStub = {
  template: '<div><slot /><div data-test="tip"><slot name="content" /></div></div>',
};

function mountCell(props: Record<string, unknown>) {
  return mount(DiscoveryQualityCell, {
    props: props as never,
    global: { stubs: { OTooltip: OTooltipStub } },
  });
}

describe("DiscoveryQualityCell", () => {
  it.each(cases)("lists one %s failure in the tooltip with a warning chip", (_, failure, label) => {
    const wrapper = mountCell({ quality: "issue", issues: [failure] });

    const cell = wrapper.get('[data-test="discovery-quality-cell"]');
    expect(cell.text()).toContain("1 failing");
    expect(cell.text()).toContain(failure.scoreConfigName);
    expect(cell.html()).toContain("bg-badge-warning-soft-bg");
    expect(wrapper.get('[data-test="tip"]').text()).toBe(label);
  });

  it("shows an error chip, joined names and every issue for multiple failures", () => {
    const failures = [relevance, hallucinations, tone, grounded];
    const wrapper = mountCell({ quality: "multiple", issueCount: 4, issues: failures });

    const cell = wrapper.get('[data-test="discovery-quality-cell"]');
    expect(cell.text()).toContain("4 failing");
    expect(cell.text()).toContain("Relevance, Hallucinations, Tone, Grounded");
    expect(cell.html()).toContain("bg-badge-error-soft-bg");
    expect(cell.classes()).toContain("max-w-full");
    const tips = wrapper.findAll('[data-test="tip"] li').map((li) => li.text());
    expect(tips).toEqual(cases.filter((c) => failures.includes(c[1] as never)).map((c) => c[2]));
  });

  it("is focusable and names the failing scores for screen readers", () => {
    const wrapper = mountCell({ quality: "multiple", issueCount: 2, issues: [tone, grounded] });
    const cell = wrapper.get('[data-test="discovery-quality-cell"]');
    expect(cell.attributes("tabindex")).toBe("0");
    expect(cell.attributes("aria-label")).toBe("2 failing scores: Tone, Grounded");
  });

  it("counts every failing score when some issues were dropped as malformed", () => {
    const wrapper = mountCell({ quality: "multiple", issueCount: 3, issues: [tone, grounded] });
    const cell = wrapper.get('[data-test="discovery-quality-cell"]');
    expect(cell.text()).toContain("3 failing");
    expect(cell.attributes("aria-label")).toBe("3 failing scores: Tone, Grounded");
  });

  it("keeps the aggregate labels when no score details are present", async () => {
    const wrapper = mountCell({ quality: "issue" });
    const cell = wrapper.get('[data-test="discovery-quality-cell"]');
    expect(cell.text()).toBe("Issue");

    await wrapper.setProps({ quality: "multiple", issueCount: 3, issues: [] });
    expect(wrapper.get('[data-test="discovery-quality-cell"]').text()).toBe("Multiple (3)");
  });
});
