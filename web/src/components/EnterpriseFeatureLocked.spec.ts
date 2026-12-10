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

import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import { createStore } from "vuex";
import i18n from "@/locales";
import enLocale from "@/locales/languages/en-US.json";
import { fullConfigLoad, markFullConfigLoaded } from "@/composables/useFullConfigLoad";

vi.mock("@/aws-exports", () => ({
  default: { isCloud: "false", isEnterprise: "false" },
}));

const track = vi.hoisted(() => vi.fn());
vi.mock("@/services/product_analytics", () => ({ default: { track } }));

const copyToClipboard = vi.hoisted(() => vi.fn());
vi.mock("@/utils/clipboard", () => ({ copyToClipboard }));

import config from "@/aws-exports";
import EnterpriseFeatureLocked from "@/components/EnterpriseFeatureLocked.vue";
import {
  ALL_FEATURE_KEYS,
  checkFeatureAccess,
  getFeatureContent,
} from "@/utils/enterpriseFeatures";

const blank = { template: "<div />" };

let aiSectionKeys: string[] = [...ALL_FEATURE_KEYS];

function buildRouter() {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "home", component: blank },
      {
        path: "/ai",
        component: blank,
        meta: { lockedRouteName: "aiFeatureLocked", lockedFeatureKeys: aiSectionKeys },
        children: [{ path: "locked", name: "aiFeatureLocked", component: blank }],
      },
      { path: "/enterprise-locked", name: "enterpriseFeatureLocked", component: blank },
      { path: "/enterprise-features", name: "enterpriseFeatures", component: blank },
    ],
  });
}

async function mountPage(
  query: Record<string, string>,
  state: Record<string, unknown> = { currentuser: { role: "root" } },
  routeName = "enterpriseFeatureLocked",
  stubPreview = true,
) {
  const router = buildRouter();
  const store = createStore({ state: { zoConfig: {}, theme: "light", userInfo: {}, ...state } });
  await router.push({ name: routeName, query });
  await router.isReady();
  const push = vi.spyOn(router, "push");
  const replace = vi.spyOn(router, "replace");
  const wrapper = mount(EnterpriseFeatureLocked, {
    global: {
      plugins: [i18n, router, store],
      stubs: {
        OPageLayout: {
          props: ["title", "icon"],
          template:
            '<div :data-title="title" :data-icon="icon"><slot name="title-trail" /><slot /></div>',
        },
        ...(stubPreview
          ? {
              FeaturePreviewCard: {
                emits: ["blog"],
                template: '<button data-test="preview-stub" @click="$emit(\'blog\')" />',
              },
            }
          : {}),
      },
    },
  });
  await flushPromises();
  return { wrapper, router, push, replace, store };
}

const byTest = (wrapper: VueWrapper, id: string) => wrapper.find(`[data-test="${id}"]`);

let openSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  (config as any).isCloud = "false";
  (config as any).isEnterprise = "false";
  track.mockClear();
  copyToClipboard.mockClear();
  openSpy = vi.spyOn(window, "open").mockReturnValue(null);
  aiSectionKeys = [...ALL_FEATURE_KEYS];
  fullConfigLoad.loadedOrg = "";
  fullConfigLoad.failedOrg = "";
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("EnterpriseFeatureLocked, admin on an open-source build", () => {
  it("shows the feature name, chips, pitch and benefits from the registry", async () => {
    const { wrapper } = await mountPage({ feature: "incidents" });
    const content = getFeatureContent("incidents");
    expect(wrapper.find("[data-title]").attributes("data-title")).toBe("Incidents");
    expect(wrapper.find("[data-icon]").attributes("data-icon")).toBe(content.icon);
    expect(byTest(wrapper, "enterprise-feature-locked-headline").text()).toBe(
      enLocale.enterpriseFeature.pitch.incidents,
    );
    for (const chip of ["enterprise", "beta", "ha"]) {
      expect(byTest(wrapper, `enterprise-feature-locked-chip-${chip}`).exists()).toBe(true);
    }
    expect(wrapper.findAll('[data-test="enterprise-feature-locked-benefit"]')).toHaveLength(3);
    expect(byTest(wrapper, "enterprise-feature-locked-not-included").text()).toBe(
      "Not included in this edition",
    );
    expect(byTest(wrapper, "preview-stub").exists()).toBe(true);
  });

  it("renders the interactive illustration of the feature inside the real preview card", async () => {
    const { wrapper } = await mountPage(
      { feature: "incidents" },
      { currentuser: { role: "root" } },
      "enterpriseFeatureLocked",
      false,
    );
    expect(
      byTest(wrapper, "enterprise-feature-preview")
        .find('[data-test="enterprise-feature-illustration-incidents"]')
        .exists(),
    ).toBe(true);
  });

  it("shows only the Enterprise chip for a feature that is neither beta nor high availability", async () => {
    const { wrapper } = await mountPage({ feature: "cipherKeys" });
    expect(byTest(wrapper, "enterprise-feature-locked-chip-enterprise").exists()).toBe(true);
    expect(byTest(wrapper, "enterprise-feature-locked-chip-beta").exists()).toBe(false);
    expect(byTest(wrapper, "enterprise-feature-locked-chip-ha").exists()).toBe(false);
  });

  it("shows one download button, three numbered steps and one install guide link", async () => {
    const { wrapper } = await mountPage({ feature: "incidents" });
    const downloads = wrapper
      .findAll("button, [role=button]")
      .filter((b) => b.text().includes("Download Enterprise"));
    expect(downloads).toHaveLength(1);
    const steps = wrapper.findAll('[data-test="enterprise-feature-locked-step"]');
    expect(steps).toHaveLength(3);
    expect(steps.flatMap((step) => step.findAll("button"))).toHaveLength(1);
    expect(steps[1].find('[data-test="enterprise-feature-locked-install-guide"]').exists()).toBe(
      true,
    );
    expect(steps[2].text()).toContain("Incidents and the other Enterprise features");
    const price = byTest(wrapper, "enterprise-feature-locked-free-tier").text();
    expect(price).toContain("Free");
    expect(price).toContain("up to 50 GB per day");
    expect(byTest(wrapper, "enterprise-feature-locked-steps").text()).toBe("Three steps");
    expect(byTest(wrapper, "enterprise-feature-locked-pricing").text()).toBe("Pricing above 50 GB");
  });

  it("lists the three switch benefits beside the steps and labels the siblings as also unlocked", async () => {
    const { wrapper } = await mountPage({ feature: "incidents" });
    const benefits = wrapper.findAll('[data-test="enterprise-feature-locked-switch-benefit"]');
    expect(benefits.map((b) => b.text())).toEqual([
      expect.stringContaining("Free up to 50 GB per day"),
      expect.stringContaining("Keeps your existing data"),
      expect.stringContaining("Stays in your environment"),
    ]);
    expect(byTest(wrapper, "enterprise-feature-locked-also-in").text()).toContain("Also unlocked");
  });

  it("gives each benefit its own icon, the check icon by default", async () => {
    const service = await mountPage({ feature: "enterprise" });
    const icons = service.wrapper
      .findAll('[data-test^="enterprise-feature-locked-benefit-icon-"]')
      .map((el) =>
        el.attributes("data-test")!.replace("enterprise-feature-locked-benefit-icon-", ""),
      );
    expect(icons).toEqual(getFeatureContent("enterprise").benefitIcons);
    expect(new Set(icons).size).toBe(3);
    const other = await mountPage({ feature: "cipherKeys" });
    expect(
      other.wrapper.findAll('[data-test="enterprise-feature-locked-benefit-icon-check"]'),
    ).toHaveLength(3);
  });

  it("opens the blog post from the preview and tracks it as blog", async () => {
    const { wrapper } = await mountPage({ feature: "incidents" });
    await byTest(wrapper, "preview-stub").trigger("click");
    expect(openSpy).toHaveBeenLastCalledWith(
      "https://openobserve.ai/blog/incident-correlation/",
      "_blank",
      "noopener",
    );
    expect(track).toHaveBeenCalledWith("enterprise_locked_cta_clicked", {
      feature: "incidents",
      cta: "blog",
    });
  });

  it("offers the install steps and a download link tagged with the feature", async () => {
    const { wrapper } = await mountPage({ feature: "incidents" });
    expect(byTest(wrapper, "enterprise-feature-locked-steps").exists()).toBe(true);
    expect(byTest(wrapper, "enterprise-feature-locked-ask-admin").exists()).toBe(false);
    await byTest(wrapper, "enterprise-feature-locked-download").trigger("click");
    expect(openSpy).toHaveBeenCalledWith(
      "https://o2.ws/download_resources?utm_source=oss_app&utm_content=incidents",
      "_blank",
      "noopener",
    );
    expect(track).toHaveBeenCalledWith("enterprise_locked_cta_clicked", {
      feature: "incidents",
      cta: "download",
    });
    const downloadClicks = track.mock.calls.filter(([, props]) => props?.cta === "download");
    expect(downloadClicks).toHaveLength(1);
  });

  it("tracks the install guide, docs and catalog clicks with their own cta names", async () => {
    const { wrapper, push } = await mountPage({ feature: "incidents" });
    await byTest(wrapper, "enterprise-feature-locked-install-guide").trigger("click");
    expect(openSpy).toHaveBeenLastCalledWith(
      "https://o2.ws/ent_install_guide",
      "_blank",
      "noopener",
    );
    await byTest(wrapper, "enterprise-feature-locked-docs").trigger("click");
    expect(openSpy).toHaveBeenLastCalledWith(
      "https://openobserve.ai/docs/user-guide/analytics/incidents/",
      "_blank",
      "noopener",
    );
    await byTest(wrapper, "enterprise-feature-locked-see-all").trigger("click");
    expect(push).toHaveBeenCalledWith({
      name: "enterpriseFeatures",
      query: expect.objectContaining({ from: "incidents" }),
    });
    const ctas = track.mock.calls
      .filter(([event]) => event === "enterprise_locked_cta_clicked")
      .map(([, props]) => props.cta);
    expect(ctas).toEqual(["install_guide", "docs", "catalog"]);
  });

  it("hides the docs link for a feature with no docs page", async () => {
    const { wrapper } = await mountPage({ feature: "passwordPolicy" });
    expect(byTest(wrapper, "enterprise-feature-locked-docs").exists()).toBe(false);
  });

  it("lists up to six siblings of the same category, never itself, each opening its own page", async () => {
    const { wrapper, push } = await mountPage({ feature: "incidents" });
    const chips = wrapper.findAll('[data-test^="enterprise-feature-locked-sibling-"]');
    expect(chips.length).toBeGreaterThan(0);
    expect(chips.length).toBeLessThanOrEqual(6);
    expect(byTest(wrapper, "enterprise-feature-locked-sibling-incidents").exists()).toBe(false);
    await chips[0].trigger("click");
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "enterpriseFeatureLocked",
        query: expect.objectContaining({ source: "sibling" }),
      }),
    );
  });

  it("keeps sibling navigation inside the section when its rail lists the sibling", async () => {
    const { wrapper, push, router } = await mountPage(
      { feature: "incidents" },
      { currentuser: { role: "root" } },
      "aiFeatureLocked",
    );
    await wrapper.findAll('[data-test^="enterprise-feature-locked-sibling-"]')[0].trigger("click");
    await flushPromises();
    expect(push).toHaveBeenCalledWith(expect.objectContaining({ name: "aiFeatureLocked" }));
    expect(router.currentRoute.value.name).toBe("aiFeatureLocked");
  });

  it("opens a sibling the section's rail does not list on the top-level page", async () => {
    aiSectionKeys = ["nodes"];
    const { wrapper, push, router } = await mountPage(
      { feature: "incidents" },
      { currentuser: { role: "root" } },
      "aiFeatureLocked",
    );
    await wrapper.findAll('[data-test^="enterprise-feature-locked-sibling-"]')[0].trigger("click");
    await flushPromises();
    expect(push).toHaveBeenCalledWith(expect.objectContaining({ name: "enterpriseFeatureLocked" }));
    expect(router.currentRoute.value.name).toBe("enterpriseFeatureLocked");
  });
});

const viewed = () =>
  track.mock.calls
    .filter(([event]) => event === "enterprise_locked_page_viewed")
    .map(([, props]) => props);

describe("EnterpriseFeatureLocked, analytics", () => {
  it("tracks one view with the click source", async () => {
    await mountPage({ feature: "incidents", source: "nav" });
    expect(track).toHaveBeenCalledTimes(1);
    expect(track).toHaveBeenCalledWith("enterprise_locked_page_viewed", {
      feature: "incidents",
      source: "nav",
    });
  });

  it.each(["nav", "rail", "hub", "ai", "catalog", "sibling", "dialog", "direct"])(
    "accepts the %s source",
    async (source) => {
      await mountPage({ feature: "incidents", source });
      expect(viewed()).toEqual([{ feature: "incidents", source }]);
    },
  );

  it("calls a bare visit or a route-guard redirect direct", async () => {
    await mountPage({ feature: "incidents" });
    expect(viewed()).toEqual([{ feature: "incidents", source: "direct" }]);
    track.mockClear();
    await mountPage({ feature: "incidents" });
    expect(viewed()).toEqual([{ feature: "incidents", source: "direct" }]);
  });

  it.each(["someone@example.com", "nav_rail", "route_guard"])(
    "ignores the source %s, so free text never reaches the event",
    async (source) => {
      await mountPage({ feature: "incidents", source });
      expect(viewed()).toEqual([{ feature: "incidents", source: "direct" }]);
    },
  );

  it("tracks a second view when the visitor moves to a sibling feature", async () => {
    const { wrapper, router } = await mountPage({
      feature: "incidents",
      source: "nav",
    });
    const chip = wrapper.find('[data-test^="enterprise-feature-locked-sibling-"]');
    const sibling = chip.attributes("data-test")!.replace("enterprise-feature-locked-sibling-", "");
    await chip.trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.query.feature).toBe(sibling);
    expect(viewed()).toEqual([
      { feature: "incidents", source: "nav" },
      { feature: sibling, source: "sibling" },
    ]);
  });

  it("tracks the view once the config that locks the feature arrives late", async () => {
    (config as any).isEnterprise = "true";
    const { store } = await mountPage({ feature: "rbac" });
    expect(viewed()).toEqual([]);
    store.state.zoConfig = { rbac_enabled: false };
    await flushPromises();
    expect(viewed()).toEqual([{ feature: "rbac", source: "direct" }]);
  });

  it("tracks the pricing and copy link clicks with their own cta names", async () => {
    const { wrapper } = await mountPage({ feature: "incidents" });
    await byTest(wrapper, "enterprise-feature-locked-pricing").trigger("click");
    const member = await mountPage({ feature: "incidents" }, { currentuser: { role: "member" } });
    await byTest(member.wrapper, "enterprise-feature-locked-copy-link").trigger("click");
    const ctas = track.mock.calls
      .filter(([event]) => event === "enterprise_locked_cta_clicked")
      .map(([, props]) => props);
    expect(ctas).toEqual([
      { feature: "incidents", cta: "pricing" },
      { feature: "incidents", cta: "copy_link" },
    ]);
  });

  it("sends nothing but the feature, the source and the cta", async () => {
    const { wrapper } = await mountPage({ feature: "incidents", org_identifier: "acme" });
    await byTest(wrapper, "enterprise-feature-locked-download").trigger("click");
    for (const [, props] of track.mock.calls) {
      expect(Object.keys(props).every((k) => ["feature", "source", "cta"].includes(k))).toBe(true);
    }
  });
});

describe("EnterpriseFeatureLocked, someone who cannot switch the install", () => {
  const member = { currentuser: { role: "member" } };

  it("asks for an administrator and offers a copy link instead of the download", async () => {
    const { wrapper } = await mountPage({ feature: "incidents" }, member);
    expect(byTest(wrapper, "enterprise-feature-locked-ask-admin").exists()).toBe(true);
    expect(byTest(wrapper, "enterprise-feature-locked-steps").exists()).toBe(false);
    expect(byTest(wrapper, "enterprise-feature-locked-download").exists()).toBe(false);
    // The pitch and benefits stay: only the action changes with the role.
    expect(wrapper.findAll('[data-test="enterprise-feature-locked-benefit"]')).toHaveLength(3);
    await byTest(wrapper, "enterprise-feature-locked-copy-link").trigger("click");
    expect(copyToClipboard).toHaveBeenCalledTimes(1);
    expect(copyToClipboard.mock.calls[0][0]).toContain("/enterprise-locked?feature=incidents");
  });

  it("keeps the org in the copied link, from the route or else the selected org", async () => {
    const fromRoute = await mountPage({ feature: "incidents", org_identifier: "acme" }, member);
    await byTest(fromRoute.wrapper, "enterprise-feature-locked-copy-link").trigger("click");
    expect(copyToClipboard.mock.calls[0][0]).toContain("org_identifier=acme");

    copyToClipboard.mockClear();
    const fromStore = await mountPage(
      { feature: "incidents" },
      { ...member, selectedOrganization: { identifier: "beta" } },
    );
    await byTest(fromStore.wrapper, "enterprise-feature-locked-copy-link").trigger("click");
    expect(copyToClipboard.mock.calls[0][0]).toContain("org_identifier=beta");
  });

  it("still links to the docs", async () => {
    const { wrapper } = await mountPage({ feature: "incidents" }, member);
    expect(byTest(wrapper, "enterprise-feature-locked-docs").exists()).toBe(true);
  });

  it("never lets a login role override an explicit is_org_admin false", async () => {
    markFullConfigLoaded("acme");
    const { wrapper } = await mountPage(
      { feature: "incidents" },
      {
        currentuser: { role: "admin" },
        selectedOrganization: { identifier: "acme" },
        zoConfig: { is_org_admin: false },
      },
    );
    expect(byTest(wrapper, "enterprise-feature-locked-ask-admin").exists()).toBe(true);
    expect(byTest(wrapper, "enterprise-feature-locked-steps").exists()).toBe(false);
  });

  it("treats a login admin role as an admin when the server sends no flag", async () => {
    const { wrapper } = await mountPage(
      { feature: "incidents" },
      { currentuser: { role: "admin" }, zoConfig: {} },
    );
    expect(byTest(wrapper, "enterprise-feature-locked-steps").exists()).toBe(true);
  });

  it("treats an explicit org-admin flag as an admin", async () => {
    markFullConfigLoaded("acme");
    const { wrapper } = await mountPage(
      { feature: "incidents" },
      {
        currentuser: { role: "member" },
        selectedOrganization: { identifier: "acme" },
        zoConfig: { is_org_admin: true },
      },
    );
    expect(byTest(wrapper, "enterprise-feature-locked-steps").exists()).toBe(true);
  });
});

describe("EnterpriseFeatureLocked, other editions and states", () => {
  it("keeps the Cloud call to action instead of the install steps", async () => {
    (config as any).isCloud = "true";
    const { wrapper } = await mountPage({ feature: "cipherKeys" });
    expect(byTest(wrapper, "enterprise-feature-locked-edition-cta").exists()).toBe(true);
    expect(byTest(wrapper, "enterprise-feature-locked-steps").exists()).toBe(false);
    expect(byTest(wrapper, "enterprise-feature-locked-edition-primary").text()).toBe(
      enLocale.about.enterprise_offer.cloud.primary_button_text,
    );
  });

  it("shows no install steps when the edition already offers a locked feature", async () => {
    (config as any).isEnterprise = "true";
    (config as any).isCloud = "false";
    const { wrapper } = await mountPage(
      { feature: "rbac" },
      { currentuser: { role: "root" }, zoConfig: { rbac_enabled: false } },
    );
    expect(byTest(wrapper, "enterprise-feature-locked-message").text()).toBe(
      enLocale.enterpriseFeature.rbacDisabled,
    );
    expect(byTest(wrapper, "enterprise-feature-locked-steps").exists()).toBe(false);
    expect(byTest(wrapper, "enterprise-feature-locked-edition-cta").exists()).toBe(false);
    expect(byTest(wrapper, "enterprise-feature-locked-ask-admin").exists()).toBe(false);
    expect(byTest(wrapper, "enterprise-feature-locked-pricing").exists()).toBe(false);
    expect(byTest(wrapper, "enterprise-feature-locked-not-included").exists()).toBe(false);
    expect(byTest(wrapper, "enterprise-feature-locked-see-all").exists()).toBe(true);
  });

  it("keeps the pricing link where an upgrade would help", async () => {
    (config as any).isCloud = "true";
    const { wrapper } = await mountPage({ feature: "cipherKeys" });
    expect(byTest(wrapper, "enterprise-feature-locked-pricing").exists()).toBe(true);
  });

  it("does not show the locked page for a feature the build already unlocks", async () => {
    (config as any).isEnterprise = "true";
    const { wrapper } = await mountPage({ feature: "cipherKeys" });
    expect(byTest(wrapper, "enterprise-feature-locked-headline").exists()).toBe(false);
    expect(byTest(wrapper, "enterprise-feature-locked-steps").exists()).toBe(false);
    expect(wrapper.text()).toContain(enLocale.enterpriseFeature.pitch.cipherKeys);
    expect(byTest(wrapper, "enterprise-feature-locked-not-active").text()).toBe(
      enLocale.enterpriseFeature.lockedPage.notActive,
    );
    expect(track).not.toHaveBeenCalled();
  });

  it("offers the catalog from the page for a feature the build already unlocks", async () => {
    (config as any).isEnterprise = "true";
    const { wrapper, push } = await mountPage({ feature: "cipherKeys" });
    const seeAll = byTest(wrapper, "enterprise-feature-locked-see-all");
    expect(seeAll.text()).toBe(enLocale.enterpriseFeature.lockedPage.seeAll);
    await seeAll.trigger("click");
    expect(push).toHaveBeenCalledWith({
      name: "enterpriseFeatures",
      query: expect.objectContaining({ from: "cipherKeys" }),
    });
  });

  it("offers an admin Contact sales before See all on a not-activated feature", async () => {
    (config as any).isEnterprise = "true";
    const { wrapper } = await mountPage({ feature: "cipherKeys" });
    const contact = byTest(wrapper, "enterprise-feature-locked-edition-contact");
    expect(contact.text()).toBe(enLocale.about.enterprise_offer.buttons.contact_sales);
    const ids = wrapper
      .findAll("button")
      .map((b) => b.attributes("data-test"))
      .filter((id) => id?.startsWith("enterprise-feature-locked-"));
    expect(ids.indexOf("enterprise-feature-locked-edition-contact")).toBeLessThan(
      ids.indexOf("enterprise-feature-locked-see-all"),
    );
    await contact.trigger("click");
    expect(openSpy).toHaveBeenCalledWith("https://o2.ws/contact_us", "_blank");
  });

  it("gives a non-admin no Contact sales button on a not-activated feature", async () => {
    (config as any).isEnterprise = "true";
    const { wrapper } = await mountPage(
      { feature: "cipherKeys" },
      { currentuser: { role: "member" } },
    );
    expect(byTest(wrapper, "enterprise-feature-locked-edition-contact").exists()).toBe(false);
    expect(byTest(wrapper, "enterprise-feature-locked-see-all").exists()).toBe(true);
  });

  it.each([{}, { feature: "notAFeature" }, { feature: "" }])(
    "redirects %j to the catalog instead of a blank page",
    async (query) => {
      const { replace } = await mountPage(query as Record<string, string>);
      expect(replace).toHaveBeenCalledWith(expect.objectContaining({ name: "enterpriseFeatures" }));
      expect(track).not.toHaveBeenCalled();
    },
  );

  // `nodes` is open on a self-hosted OSS build, so only the keys the OSS build locks get a locked page.
  const LOCKED_ON_OSS = ALL_FEATURE_KEYS.filter(
    (key) => !checkFeatureAccess(key, { isEnterprise: false, isCloud: false, rbac: true }).allowed,
  );

  it.each(LOCKED_ON_OSS)("renders a page for %s with its pitch as the headline", async (key) => {
    const { wrapper } = await mountPage({ feature: key });
    expect(byTest(wrapper, "enterprise-feature-locked-headline").text()).toBe(
      i18n.global.t(getFeatureContent(key).pitchKey),
    );
    expect(byTest(wrapper, "enterprise-feature-locked-steps").exists()).toBe(true);
  });

  it("does not offer a sibling the build already allows", async () => {
    const { wrapper } = await mountPage({ feature: "queryManagement" });
    // `nodes` shares the scale category but is open on a self-hosted open-source build.
    expect(byTest(wrapper, "enterprise-feature-locked-sibling-nodes").exists()).toBe(false);
    expect(byTest(wrapper, "enterprise-feature-locked-sibling-storageSettings").exists()).toBe(
      true,
    );
  });

  it("gives a showcase feature its page on open source and the minimal page on Enterprise", async () => {
    const oss = await mountPage({ feature: "auditTrail" });
    expect(byTest(oss.wrapper, "enterprise-feature-locked-headline").text()).toBe(
      enLocale.enterpriseFeature.pitch.auditTrail,
    );
    (config as any).isEnterprise = "true";
    const ent = await mountPage({ feature: "auditTrail" });
    expect(byTest(ent.wrapper, "enterprise-feature-locked-headline").exists()).toBe(false);
    expect(ent.wrapper.text()).toContain(enLocale.enterpriseFeature.pitch.auditTrail);
  });
});
