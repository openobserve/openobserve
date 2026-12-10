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
import i18n from "@/locales";
import FeaturePreviewCard from "./FeaturePreviewCard.vue";

const loadOverrides = vi.hoisted(() => ({ queue: [] as Array<() => Promise<string>> }));
vi.mock("@/utils/featurePreviews", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/featurePreviews")>();
  return {
    ...actual,
    loadFeaturePreview: (...args: Parameters<typeof actual.loadFeaturePreview>) =>
      loadOverrides.queue.shift()?.() ?? actual.loadFeaturePreview(...args),
  };
});

vi.mock("@/composables/useTheme", async () => {
  const { ref } = await import("vue");
  const dark = ref(false);
  return { useTheme: () => ({ isDark: dark }) };
});

const label = '[data-test="enterprise-feature-preview-label"]';

async function mountCard(featureKey: string) {
  const wrapper = mount(FeaturePreviewCard, {
    props: { featureKey: featureKey as never },
    global: { plugins: [i18n] },
  });
  await flushPromises();
  return wrapper;
}

describe("FeaturePreviewCard", () => {
  it("plugs in the feature illustration with its caption, legend and hint", async () => {
    const wrapper = await mountCard("enterprise");
    expect(
      wrapper.find('[data-test="enterprise-feature-illustration-service-graph"]').exists(),
    ).toBe(true);
    expect(wrapper.find(label).text()).toBe("Illustration · click a service");
    const legend = wrapper.find('[data-test="enterprise-feature-preview-legend"]').text();
    for (const word of ["Healthy", "Degraded", "Failing", "Inferred dependency"]) {
      expect(legend).toContain(word);
    }
    expect(wrapper.find('[data-test="enterprise-feature-preview-image"]').exists()).toBe(false);
  });

  it("shows a bundled screenshot labelled as one, with no legend", async () => {
    const wrapper = await mountCard("queues");
    await vi.waitFor(() =>
      expect(wrapper.find('[data-test="enterprise-feature-preview-image"]').exists()).toBe(true),
    );
    expect(wrapper.find(label).text()).toBe("Screenshot");
    expect(wrapper.find('[data-test="enterprise-feature-preview-legend"]').exists()).toBe(false);
  });

  it("shows the interactive incidents illustration instead of a screenshot", async () => {
    const wrapper = await mountCard("incidents");
    expect(wrapper.find('[data-test="enterprise-feature-illustration-incidents"]').exists()).toBe(
      true,
    );
    expect(wrapper.find(label).text()).toBe("Illustration · click an incident");
    expect(wrapper.find('[data-test="enterprise-feature-preview-image"]').exists()).toBe(false);
  });

  it("keeps the category illustration for a feature with neither", async () => {
    const wrapper = await mountCard("cipherKeys");
    expect(wrapper.find('[data-test="enterprise-feature-preview-illustration"]').exists()).toBe(
      true,
    );
    expect(wrapper.find(label).text()).toBe("Illustration");
    expect(wrapper.find('[data-test="enterprise-feature-preview-legend-row"]').exists()).toBe(
      false,
    );
  });

  it("emits blog from the walkthrough link, and hides it without a post", async () => {
    const withPost = await mountCard("incidents");
    await withPost.find('[data-test="enterprise-feature-preview-blog"]').trigger("click");
    expect(withPost.emitted("blog")).toHaveLength(1);
    const without = await mountCard("enterprise");
    expect(without.find('[data-test="enterprise-feature-preview-blog"]').exists()).toBe(false);
  });

  it("keeps the screenshot of the current feature when a slower load for the previous one resolves late", async () => {
    let resolveSlow!: (url: string) => void;
    loadOverrides.queue.push(
      () => new Promise<string>((resolve) => (resolveSlow = resolve)),
      () => Promise.resolve("fast.png"),
    );
    const wrapper = mount(FeaturePreviewCard, {
      props: { featureKey: "queues" as never },
      global: { plugins: [i18n] },
    });
    await wrapper.setProps({ featureKey: "playground" as never });
    await flushPromises();
    resolveSlow("slow.png");
    await flushPromises();
    const image = wrapper.find('[data-test="enterprise-feature-preview-image"]');
    expect(image.attributes("src")).toBe("fast.png");
  });
});
