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
import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import i18n from "@/locales";
import enLocale from "@/locales/languages/en-US.json";
import IllustrationCorrelation from "./IllustrationCorrelation.vue";

const copy = enLocale.enterpriseFeature.lockedPage.illustration.correlation;
const service = (id: string) => `[data-test="enterprise-feature-illustration-service-${id}"]`;
const tab = (id: string) => `[data-test="enterprise-feature-illustration-tab-${id}"]`;
const panel = (id: string) => `[data-test="enterprise-feature-illustration-panel-${id}"]`;

function mountCorrelation() {
  return mount(IllustrationCorrelation, { global: { plugins: [i18n] } });
}

describe("IllustrationCorrelation", () => {
  it("opens on the first service with its correlated logs", () => {
    const wrapper = mountCorrelation();
    expect(wrapper.find(service("checkout")).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(tab("logs")).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(panel("logs")).text()).toContain(copy.log.checkout.a);
    expect(wrapper.findAll('[data-test="enterprise-feature-illustration-log-row"]')).toHaveLength(
      3,
    );
  });

  it("lists three services with their health", () => {
    const wrapper = mountCorrelation();
    const options = wrapper.findAll('[data-test^="enterprise-feature-illustration-service-"]');
    expect(options).toHaveLength(3);
    expect(options[0]!.text()).toContain(copy.health.healthy);
    expect(options[2]!.text()).toContain(copy.health.critical);
  });

  it("names the selected service in the header and the correlation chips", async () => {
    const wrapper = mountCorrelation();
    await wrapper.find(service("payments")).trigger("click");
    const detail = wrapper.find('[data-test="enterprise-feature-illustration-detail"]');
    expect(detail.text()).toContain("Correlated streams - payments");
    expect(detail.text()).toContain(copy.correlatedBy);
    expect(detail.text()).toContain("k8s-namespace");
    expect(wrapper.find(panel("logs")).text()).toContain(copy.log.payments.a);
  });

  it("switches between the logs, metrics and traces tabs", async () => {
    const wrapper = mountCorrelation();
    await wrapper.find(tab("metrics")).trigger("click");
    expect(wrapper.findAll('[data-test="enterprise-feature-illustration-metric"]')).toHaveLength(3);
    expect(wrapper.find(panel("metrics")).text()).toContain("container_cpu_usage_seconds_total");
    await wrapper.find(tab("traces")).trigger("click");
    expect(wrapper.find(panel("traces")).text()).toContain(copy.tracesTitle);
    expect(wrapper.findAll('[data-test="enterprise-feature-illustration-trace-row"]')).toHaveLength(
      3,
    );
  });

  it("keeps the chosen tab when another service is selected", async () => {
    const wrapper = mountCorrelation();
    await wrapper.find(tab("traces")).trigger("click");
    await wrapper.find(service("frontend")).trigger("click");
    expect(wrapper.find(tab("traces")).attributes("aria-pressed")).toBe("true");
    expect(wrapper.find(panel("traces")).text()).toContain(copy.operation.frontend.a);
  });

  it("exposes services and tabs as keyboard-reachable buttons", () => {
    const wrapper = mountCorrelation();
    const controls = [
      ...wrapper.findAll('[data-test^="enterprise-feature-illustration-service-"]'),
      ...wrapper.findAll('[data-test^="enterprise-feature-illustration-tab-"]'),
    ];
    expect(controls).toHaveLength(6);
    for (const control of controls) expect(control.element.tagName).toBe("BUTTON");
  });
});
