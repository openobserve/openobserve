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

import { ref } from "vue";
import { mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import i18n from "@/locales";
import type { DependencyView, RuleKind } from "@/services/telemetry_advisor";
import AdvisorRuleDependencies from "./AdvisorRuleDependencies.vue";

vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));

const none: DependencyView = {
  window_days: 7,
  objects: [],
  hidden_objects: 0,
  collapsed_objects: 0,
  queries: [],
  hidden_queries: 0,
  unfiltered_queries: 0,
  disjoint_queries: 0,
  unparsed_queries: 0,
  queries_truncated: false,
  query_texts_missing: false,
  field_queries: {},
  stream_queries: 0,
  not_checked: ["anomaly_detection", "saved_views"],
};

const render = (kind: RuleKind, over: Partial<DependencyView> = {}) =>
  mount(AdvisorRuleDependencies, {
    props: { kind, dependencies: { ...none, ...over } },
    global: { plugins: [i18n], stubs: { OTable: true } },
  });

const text = (kind: RuleKind, over: Partial<DependencyView> = {}) => render(kind, over).text();

describe("AdvisorRuleDependencies", () => {
  it("answers No, with what was and was not checked, when nothing is affected", () => {
    const wrapper = render("stream");
    const out = wrapper.text();
    expect(out).toContain("Is anything using this metric?");
    expect(wrapper.get('[data-test="telemetry-advisor-rule-dependencies-none"]').text()).toBe(
      "No. We found nothing that uses it.",
    );
    expect(out).toContain(
      "We checked: dashboards, alerts, pipelines, and searches from the last 7 days",
    );
    expect(out).toContain(
      "We could not check: anomaly detection and saved views. Check these yourself before you drop it.",
    );
  });

  it("answers Yes and never No when something is affected", () => {
    const wrapper = render("field", { hidden_objects: 2 });
    expect(wrapper.text()).toContain("Is anything using this field?");
    expect(
      wrapper.get('[data-test="telemetry-advisor-rule-dependencies-warning"]').text(),
    ).toContain("Yes. Some dashboards, alerts or searches will see less data after you drop it.");
    expect(wrapper.find('[data-test="telemetry-advisor-rule-dependencies-none"]').exists()).toBe(
      false,
    );
  });

  it("closes the details by default and keeps the safety lines outside them", async () => {
    const wrapper = render("field", {
      hidden_objects: 2,
      queries_truncated: true,
      query_texts_missing: true,
    });
    const toggle = wrapper.get('[data-test="telemetry-advisor-rule-dependencies-details"]');
    const body = '[data-test="telemetry-advisor-rule-dependencies-details-body"]';
    expect(wrapper.find(body).exists()).toBe(false);
    expect(toggle.text()).toBe("Show details");
    const safety = wrapper.get('[data-test="telemetry-advisor-rule-dependencies-safety"]');
    expect(safety.text()).toContain("Only the most frequent searches were checked");
    expect(safety.text()).toContain("We could not check: anomaly detection and saved views");
    expect(wrapper.text()).not.toContain("We checked:");

    await toggle.trigger("click");
    expect(wrapper.find(body).exists()).toBe(true);
    expect(toggle.text()).toBe("Hide details");
    await wrapper.setProps({ dependencies: { ...none, hidden_objects: 3 } });
    expect(wrapper.find(body).exists()).toBe(false);
  });

  it("has no details when nothing is affected", () => {
    const wrapper = render("field");
    expect(wrapper.find('[data-test="telemetry-advisor-rule-dependencies-details"]').exists()).toBe(
      false,
    );
    expect(wrapper.text()).toContain("We checked:");
    expect(wrapper.text()).toContain("We could not check");
  });

  it("words rows in the plural", () => {
    expect(text("rows")).toContain("Is anything using these rows?");
    expect(text("rows")).toContain("No. We found nothing that uses them.");
    expect(text("rows")).toContain("before you drop them.");
    expect(text("rows", { unparsed_queries: 1 })).toContain(
      "Yes. Some dashboards, alerts or searches will see less data after you drop them.",
    );
  });
});
