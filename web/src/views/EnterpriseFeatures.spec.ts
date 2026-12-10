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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import { createStore } from "vuex";
import i18n from "@/locales";
import enLocale from "@/locales/languages/en-US.json";

vi.mock("@/aws-exports", () => ({
  default: { isCloud: "false", isEnterprise: "false" },
}));

vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

import config from "@/aws-exports";
import EnterpriseFeatures from "@/views/EnterpriseFeatures.vue";
import {
  ALL_FEATURE_KEYS,
  FEATURE_CATEGORIES,
  FEATURE_DOCS_BASE_URL,
  buildFeatureGateContext,
  featureKeysInCategory,
  featureDocsUrl,
  offeredFeatureKeys,
} from "@/utils/enterpriseFeatures";

const blank = { template: "<div />" };

async function mountCatalog(
  query: Record<string, string> = {},
  zoConfig: object = {},
  currentuser: object = { role: "root" },
) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "home", component: blank },
      { path: "/enterprise-features", name: "enterpriseFeatures", component: blank },
      { path: "/enterprise-locked", name: "enterpriseFeatureLocked", component: blank },
    ],
  });
  const store = createStore({
    state: { zoConfig, theme: "light", userInfo: {}, currentuser },
  });
  await router.push({ name: "enterpriseFeatures", query });
  await router.isReady();
  const push = vi.spyOn(router, "push");
  const wrapper = mount(EnterpriseFeatures, {
    global: {
      plugins: [i18n, router, store],
      stubs: { OPageLayout: { template: "<div><slot /></div>" } },
    },
  });
  await flushPromises();
  return { wrapper, push };
}

const card = (wrapper: ReturnType<typeof mount>, key: string) =>
  wrapper.find(`[data-test="enterprise-features-item-${key}"]`);

const originalScrollIntoView = Element.prototype.scrollIntoView;

beforeEach(() => {
  (config as any).isCloud = "false";
  (config as any).isEnterprise = "false";
  vi.spyOn(window, "open").mockReturnValue(null);
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  vi.restoreAllMocks();
  Element.prototype.scrollIntoView = originalScrollIntoView;
});

describe("EnterpriseFeatures catalog", () => {
  const offered = (zoConfig: object = {}) => offeredFeatureKeys(buildFeatureGateContext(zoConfig));

  it("draws one column per category and one card per offered feature, from the registry", async () => {
    const { wrapper } = await mountCatalog();
    const columns = wrapper.findAll('[data-test="enterprise-features-columns"] section');
    const populated = FEATURE_CATEGORIES.filter((category) =>
      featureKeysInCategory(category).some((k) => offered().includes(k)),
    );
    expect(columns).toHaveLength(populated.length);
    populated.forEach((category, index) => {
      const ids = columns[index]
        .findAll('[data-test^="enterprise-features-item-"]')
        .map((el) => el.attributes("data-test")!.replace("enterprise-features-item-", ""));
      expect(ids).toEqual(featureKeysInCategory(category).filter((k) => offered().includes(k)));
    });
    expect(wrapper.findAll('[data-test^="enterprise-features-item-"]')).toHaveLength(
      offered().length,
    );
  });

  it("also lists a feature this build already allows", async () => {
    const { wrapper } = await mountCatalog();
    // `nodes` is open on a self-hosted open-source build.
    expect(ALL_FEATURE_KEYS).toContain("nodes");
    expect(card(wrapper, "nodes").exists()).toBe(true);
    expect(card(wrapper, "incidents").exists()).toBe(true);
  });

  it("lists the showcase features that have no in-app lock, and rate limiting", async () => {
    const { wrapper } = await mountCatalog();
    for (const key of [
      "federatedSearch",
      "auditTrail",
      "metricsDownsampling",
      "rateLimiting",
      "sreAgent",
    ]) {
      expect(card(wrapper, key).exists()).toBe(true);
    }
  });

  it("lists every feature on an Enterprise build and shows no empty state", async () => {
    (config as any).isEnterprise = "true";
    const { wrapper } = await mountCatalog();
    expect(wrapper.findAll('[data-test^="enterprise-features-item-"]')).toHaveLength(
      ALL_FEATURE_KEYS.length,
    );
    expect(wrapper.find('[data-test="enterprise-features-empty"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="enterprise-features-columns"]').exists()).toBe(true);
  });

  it("lists RBAC on an Enterprise build where it is switched off", async () => {
    (config as any).isEnterprise = "true";
    const { wrapper } = await mountCatalog({}, { rbac_enabled: false });
    expect(card(wrapper, "rbac").exists()).toBe(true);
  });

  it("hides the features Cloud never offers on a Cloud build", async () => {
    (config as any).isCloud = "true";
    const { wrapper } = await mountCatalog();
    expect(wrapper.findAll('[data-test^="enterprise-features-item-"]')).toHaveLength(
      offered().length,
    );
    expect(card(wrapper, "cipherKeys").exists()).toBe(false);
  });

  it("opens the in-product page of a locked feature, not its docs, when its card is clicked", async () => {
    const { wrapper, push } = await mountCatalog();
    await card(wrapper, "incidents").trigger("click");
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "enterpriseFeatureLocked",
        query: expect.objectContaining({ feature: "incidents", source: "catalog" }),
      }),
    );
    expect(window.open).not.toHaveBeenCalled();
  });

  it("opens the docs in a new tab for a feature this build already allows", async () => {
    const { wrapper, push } = await mountCatalog();
    await card(wrapper, "nodes").trigger("click");
    expect(window.open).toHaveBeenCalledWith(featureDocsUrl("nodes"), "_blank");
    expect(push).not.toHaveBeenCalled();
    expect(wrapper.find('[data-test="enterprise-features-external-link-nodes"]').exists()).toBe(
      true,
    );
    expect(wrapper.find('[data-test="enterprise-features-external-link-incidents"]').exists()).toBe(
      false,
    );
  });

  it("opens the in-product page for an allowed feature that has no docs page", async () => {
    (config as any).isEnterprise = "true";
    expect(featureDocsUrl("passwordPolicy")).toBeUndefined();
    const { wrapper, push } = await mountCatalog();
    vi.mocked(window.open).mockClear();
    await card(wrapper, "passwordPolicy").trigger("click");
    expect(window.open).not.toHaveBeenCalled();
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "enterpriseFeatureLocked",
        query: expect.objectContaining({ feature: "passwordPolicy", source: "catalog" }),
      }),
    );
  });

  it("says it runs in your own environment and drops the completely free wording", async () => {
    const { wrapper } = await mountCatalog();
    const banner = wrapper.get('[data-test="enterprise-features-banner"]').text();
    expect(banner).toContain("Runs in your own environment. Free up to 50 GB per day.");
    expect(banner.toLowerCase()).not.toContain("completely free");
    expect(JSON.stringify(enLocale.about.enterprise_offer).toLowerCase()).not.toContain(
      "completely free",
    );
  });

  it("points the footer at the feature pages and opens the docs from a button", async () => {
    const { wrapper } = await mountCatalog();
    expect(wrapper.text()).toContain(enLocale.enterpriseFeature.docsFooter);
    const link = wrapper.get('[data-test="enterprise-features-docs-link"]');
    expect(link.element.tagName).toBe("BUTTON");
    await link.trigger("click");
    expect(window.open).toHaveBeenCalledWith(FEATURE_DOCS_BASE_URL, "_blank");
  });

  it("draws a column header for every category on an Enterprise build", async () => {
    (config as any).isEnterprise = "true";
    const { wrapper } = await mountCatalog();
    expect(wrapper.findAll('[data-test="enterprise-features-columns"] section')).toHaveLength(
      FEATURE_CATEGORIES.length,
    );
  });

  it("shows the download and learn more buttons to an admin on open source", async () => {
    const { wrapper } = await mountCatalog();
    expect(wrapper.find('[data-test="enterprise-features-primary-btn"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="enterprise-features-learn-more-btn"]').exists()).toBe(true);
  });

  it("hides the download button from a non-admin on open source, as the locked page does", async () => {
    const { wrapper } = await mountCatalog({}, {}, { role: "member" });
    expect(wrapper.find('[data-test="enterprise-features-primary-btn"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="enterprise-features-learn-more-btn"]').exists()).toBe(true);
  });

  it("keeps the license buttons for a non-admin on an Enterprise build", async () => {
    (config as any).isEnterprise = "true";
    const { wrapper } = await mountCatalog({}, { license_expiry: 1893456000 }, { role: "member" });
    expect(wrapper.find('[data-test="enterprise-features-primary-btn"]').exists()).toBe(true);
    expect(wrapper.find('[data-test="enterprise-features-contact-btn"]').exists()).toBe(true);
  });
});

describe("EnterpriseFeatures catalog, opened from a feature", () => {
  it("shows the context strip and highlights the origin card with a You are here label", async () => {
    const { wrapper } = await mountCatalog({ from: "incidents" });
    expect(wrapper.get('[data-test="enterprise-features-from-strip"]').text()).toContain(
      "You opened this from Incidents. It is highlighted below.",
    );
    expect(card(wrapper, "incidents").classes()).toContain("border-accent");
    expect(wrapper.find('[data-test="enterprise-features-you-are-here"]').text()).toBe(
      "You are here",
    );
    expect(card(wrapper, "workflows").classes()).not.toContain("border-accent");
  });

  it("scrolls the origin card into view", async () => {
    await mountCatalog({ from: "incidents" });
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledTimes(1);
  });

  it("links back to the feature's own page", async () => {
    const { wrapper, push } = await mountCatalog({ from: "incidents" });
    await wrapper.get('[data-test="enterprise-features-from-back"]').trigger("click");
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "enterpriseFeatureLocked",
        query: expect.objectContaining({ feature: "incidents" }),
      }),
    );
  });

  it("shows the strip for a feature this build allows but does not activate", async () => {
    const { wrapper } = await mountCatalog({ from: "nodes" });
    expect(wrapper.find('[data-test="enterprise-features-from-strip"]').exists()).toBe(true);
  });

  it("shows no strip for a feature the edition does not offer", async () => {
    (config as any).isCloud = "true";
    const { wrapper } = await mountCatalog({ from: "cipherKeys" });
    expect(wrapper.find('[data-test="enterprise-features-from-strip"]').exists()).toBe(false);
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  });

  it("ignores a from value that is not a feature", async () => {
    const { wrapper } = await mountCatalog({ from: "nonsense" });
    expect(wrapper.find('[data-test="enterprise-features-from-strip"]').exists()).toBe(false);
    expect(wrapper.find('[data-test="enterprise-features-you-are-here"]').exists()).toBe(false);
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled();
  });
});
