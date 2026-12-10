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
import IllustrationAnomalyDetection from "./IllustrationAnomalyDetection.vue";

const copy = enLocale.enterpriseFeature.lockedPage.illustration.anomalyDetection;
const badge = enLocale.components.badge.alertStatus;
const config = (id: string) => `[data-test="enterprise-feature-illustration-config-${id}"]`;
const detail = '[data-test="enterprise-feature-illustration-detail"]';
const flagged = '[data-test="enterprise-feature-illustration-flagged"]';

function mountAnomalies() {
  return mount(IllustrationAnomalyDetection, { global: { plugins: [i18n] } });
}

describe("IllustrationAnomalyDetection", () => {
  it("opens on the first config with its ongoing anomaly, readings and flagged points", () => {
    const wrapper = mountAnomalies();
    expect(wrapper.find(config("checkoutVolume")).attributes("aria-pressed")).toBe("true");
    const text = wrapper.find(detail).text();
    expect(text).toContain("checkout-request-volume");
    expect(text).toContain(copy.strip.ongoing);
    expect(text).toContain(copy.strip.actual);
    expect(text).toContain(copy.strip.expected);
    expect(text).toContain(copy.strip.change);
    expect(wrapper.findAll(flagged)).toHaveLength(2);
    expect(text).toContain(copy.series.anomaly);
  });

  it("lists three configs with their status tags", () => {
    const wrapper = mountAnomalies();
    const options = wrapper.findAll('[data-test^="enterprise-feature-illustration-config-"]');
    expect(options).toHaveLength(3);
    expect(options[0]!.text()).toContain(badge.ready);
    expect(options[2]!.text()).toContain(badge.training);
  });

  it("shows an in-range config with no flagged points", async () => {
    const wrapper = mountAnomalies();
    await wrapper.find(config("paymentsLatency")).trigger("click");
    expect(wrapper.find(config("paymentsLatency")).attributes("aria-pressed")).toBe("true");
    const text = wrapper.find(detail).text();
    expect(text).toContain(copy.strip.inRange);
    expect(text).toContain(copy.strip.noAnomalies);
    expect(wrapper.findAll(flagged)).toHaveLength(0);
    expect(wrapper.find(detail).text()).not.toContain(copy.series.anomaly);
  });

  it("shows an untrained config as learning, with no chart", async () => {
    const wrapper = mountAnomalies();
    await wrapper.find(config("ordersIngest")).trigger("click");
    const text = wrapper.find(detail).text();
    expect(text).toContain(copy.strip.learning);
    expect(text).toContain(copy.strip.learningText);
    expect(text).toContain(copy.noResults);
    expect(wrapper.find('[data-test="enterprise-feature-illustration-chart"]').exists()).toBe(
      false,
    );
  });

  it("shows the config facts the real detail view shows", () => {
    const text = mountAnomalies().find(detail).text();
    for (const label of [
      copy.streamName,
      copy.detectionFunction,
      copy.checkEvery,
      copy.lookBack,
      copy.lastTrained,
      copy.modelVersion,
    ]) {
      expect(text).toContain(label);
    }
    expect(text).toContain("60 Mins");
    expect(text).toContain("12 Hours");
  });

  it("makes every config a keyboard-reachable button", () => {
    const options = mountAnomalies().findAll(
      '[data-test^="enterprise-feature-illustration-config-"]',
    );
    for (const el of options) {
      expect(el.element.tagName).toBe("BUTTON");
      expect(el.attributes("disabled")).toBeUndefined();
    }
  });
});
