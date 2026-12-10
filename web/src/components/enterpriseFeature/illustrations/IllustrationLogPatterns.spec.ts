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
import IllustrationLogPatterns from "./IllustrationLogPatterns.vue";

const copy = enLocale.enterpriseFeature.lockedPage.illustration.logPatterns;
const pattern = (id: string) => `[data-test="enterprise-feature-illustration-pattern-${id}"]`;
const slotTab = (index: number) => `[data-test="enterprise-feature-illustration-slot-${index}"]`;
const value = (v: string) => `[data-test="enterprise-feature-illustration-value-${v}"]`;
const applied = '[data-test="enterprise-feature-illustration-applied"]';
const values = '[data-test="enterprise-feature-illustration-values"]';

function mountPatterns() {
  return mount(IllustrationLogPatterns, { global: { plugins: [i18n] } });
}

describe("IllustrationLogPatterns", () => {
  it("opens on the first pattern with its count, share and wildcard values", () => {
    const wrapper = mountPatterns();
    const first = wrapper.find(pattern("upstreamTimeout"));
    expect(first.attributes("aria-pressed")).toBe("true");
    expect(first.text()).toContain("~12K");
    expect(first.text()).toContain("38.15%");
    expect(first.text()).toContain(copy.status.error);
    expect(wrapper.find(values).text()).toContain("10.0.4.12");
    expect(wrapper.find(applied).exists()).toBe(false);
  });

  it("lists four patterns and renders each wildcard as a typed chip", () => {
    const wrapper = mountPatterns();
    expect(wrapper.findAll('[data-test^="enterprise-feature-illustration-pattern-"]')).toHaveLength(
      4,
    );
    const template = wrapper.find(
      '[data-test="enterprise-feature-illustration-template-upstreamTimeout"]',
    );
    expect(template.text()).toBe("ERROR upstream ip timed out after num ms");
    expect(template.findAll('[data-test="enterprise-feature-illustration-wildcard"]')).toHaveLength(
      2,
    );
  });

  it("shows each value with its count and share of the slot", () => {
    const wrapper = mountPatterns();
    const row = wrapper.find(value("10.0.4.12"));
    expect(row.text()).toContain("5,100");
    expect(row.text()).toContain("41.1%");
    expect(wrapper.find(values).text()).toContain("12,400 occurrences");
  });

  it("switches the values when another pattern is selected", async () => {
    const wrapper = mountPatterns();
    await wrapper.find(pattern("cacheRefresh")).trigger("click");
    expect(wrapper.find(pattern("cacheRefresh")).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(values).text()).toContain("orders");
    expect(wrapper.find(values).text()).not.toContain("10.0.4.12");
  });

  it("switches between the variable slots of a pattern", async () => {
    const wrapper = mountPatterns();
    expect(wrapper.find(slotTab(0)).attributes("aria-pressed")).toBe("true");
    await wrapper.find(slotTab(1)).trigger("click");
    expect(wrapper.find(slotTab(1)).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(values).text()).toContain("5000");
    expect(wrapper.find(values).text()).toContain("num");
  });

  it("adds a clicked value to the query and clears it again on a second click", async () => {
    const wrapper = mountPatterns();
    await wrapper.find(value("10.0.4.17")).trigger("click");
    expect(wrapper.find(value("10.0.4.17")).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(applied).text()).toBe("match_all('10.0.4.17')");
    await wrapper.find(value("10.0.4.17")).trigger("click");
    expect(wrapper.find(applied).exists()).toBe(false);
  });

  it("drops the applied filter when the pattern changes", async () => {
    const wrapper = mountPatterns();
    await wrapper.find(value("10.0.4.17")).trigger("click");
    await wrapper.find(pattern("userSignIn")).trigger("click");
    expect(wrapper.find(applied).exists()).toBe(false);
  });

  it("keeps every control keyboard reachable as a button", () => {
    const wrapper = mountPatterns();
    const controls = wrapper.findAll("button");
    expect(controls.length).toBeGreaterThanOrEqual(10);
    controls.forEach((control) => expect(control.attributes("tabindex")).not.toBe("-1"));
  });
});
