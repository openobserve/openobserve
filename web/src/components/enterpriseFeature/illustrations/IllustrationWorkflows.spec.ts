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
import enLocale from "@/locales/languages/en-US.json";
import IllustrationWorkflows from "./IllustrationWorkflows.vue";

const copy = enLocale.enterpriseFeature.lockedPage.illustration.workflows;
const step = (id: string) => `[data-test="enterprise-feature-illustration-step-${id}"]`;
const panel = (id: string) => `[data-test="enterprise-feature-illustration-panel-${id}"]`;
const detail = '[data-test="enterprise-feature-illustration-detail"]';

function mountWorkflows() {
  return mount(IllustrationWorkflows, { global: { plugins: [i18n] } });
}

describe("IllustrationWorkflows", () => {
  it("lists the five step types in chain order and opens on the trigger", () => {
    const wrapper = mountWorkflows();
    const options = wrapper.findAll('[data-test^="enterprise-feature-illustration-step-"]');
    expect(options).toHaveLength(5);
    const titles = [
      copy.step.trigger.title,
      copy.step.function.title,
      copy.step.condition.title,
      copy.step.branch.title,
      copy.step.destination.title,
    ];
    titles.forEach((title, index) => expect(options[index]!.text()).toContain(title));
    expect(wrapper.find(step("trigger")).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(panel("trigger")).text()).toContain(copy.trigger.field.alertName.ref);
    expect(wrapper.find(detail).text()).toContain(copy.step.trigger.desc);
  });

  it("shows the function step's settings when it is selected", async () => {
    const wrapper = mountWorkflows();
    await wrapper.find(step("function")).trigger("click");
    expect(wrapper.find(step("function")).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(step("trigger")).attributes("aria-pressed")).toBe("false");
    expect(wrapper.find(panel("function")).text()).toContain(copy.function.name);
    expect(wrapper.find('[data-test="enterprise-feature-illustration-code"]').text()).toContain(
      "row.meta.processed = true;",
    );
  });

  it("shows the condition rule", async () => {
    const wrapper = mountWorkflows();
    await wrapper.find(step("condition")).trigger("click");
    const rule = wrapper.find('[data-test="enterprise-feature-illustration-rule"]').text();
    expect(rule).toContain(copy.condition.field);
    expect(rule).toContain(copy.condition.operator);
    expect(rule).toContain(copy.condition.value);
  });

  it("shows a branch path and the everything-else row", async () => {
    const wrapper = mountWorkflows();
    await wrapper.find(step("branch")).trigger("click");
    expect(wrapper.find(panel("branch")).text()).toContain(copy.branch.pathName);
    expect(wrapper.find('[data-test="enterprise-feature-illustration-else"]').text()).toContain(
      copy.branch.elseTitle,
    );
  });

  it("shows the destination's method, URL and headers", async () => {
    const wrapper = mountWorkflows();
    await wrapper.find(step("destination")).trigger("click");
    const text = wrapper.find(panel("destination")).text();
    expect(text).toContain(copy.destination.name);
    expect(text).toContain(copy.destination.method);
    expect(text).toContain(copy.destination.url);
    expect(text).toContain(copy.destination.headerNames);
  });

  it("makes every step a focusable button", () => {
    const wrapper = mountWorkflows();
    const buttons = wrapper.findAll("button");
    expect(buttons).toHaveLength(5);
    expect(buttons.every((b) => b.attributes("disabled") === undefined)).toBe(true);
    expect(wrapper.find(`[role="group"][aria-label="${copy.listTitle}"]`).exists()).toBe(true);
    expect(wrapper.find('[role="listbox"]').exists()).toBe(false);
  });
});
