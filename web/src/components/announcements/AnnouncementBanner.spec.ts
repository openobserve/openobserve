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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import store from "@/test/unit/helpers/store";
import { raw } from "@/types/i18n";
import type { Banner } from "@/composables/useAnnouncementBanners";

const NOW_MS = 1_770_000_000_000;
const banners = ref<Banner[]>([]);
const dismiss = vi.hoisted(() => vi.fn());

vi.mock("@/composables/useAnnouncementBanners", () => ({
  useAnnouncementBanners: () => ({
    banners,
    dismiss,
    start: vi.fn(),
    serverNowMs: () => NOW_MS,
  }),
}));

import AnnouncementBanner from "./AnnouncementBanner.vue";
import AnnouncementBar from "./AnnouncementBar.vue";

const downtimeBanner = (url: string): Banner => ({
  id: "downtime:dt-1:1",
  message: raw("Kafka upgrade is active."),
  variant: "warning",
  ends_at: (NOW_MS + 20 * 60_000) * 1000,
  dismissible: true,
  ctas: [{ text: raw("View downtimes"), url }],
});

const mountBanner = async (errorHandler?: () => void) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", component: { template: "<div />" } },
      { path: "/downtimes", name: "downtimes", component: { template: "<div />" } },
    ],
  });
  await router.push("/");
  await router.isReady();
  const wrapper = mount(AnnouncementBanner, {
    global: { plugins: [store, router], config: { errorHandler } },
  });
  await flushPromises();
  // The bar is an async component, so it shows a few ticks after the banners arrive.
  if (banners.value.length)
    await vi.waitFor(() =>
      expect(
        wrapper.find(".announcement-message, [data-test^='announcement-banner-body-']").exists(),
      ).toBe(true),
    );
  return { wrapper, router };
};

describe("AnnouncementBanner", () => {
  beforeEach(() => {
    store.state.selectedOrganization = {
      ...store.state.selectedOrganization,
      identifier: "acme",
    };
  });

  afterEach(() => {
    banners.value = [];
  });

  it("opens an in-app link in place, on the current org", async () => {
    banners.value = [downtimeBanner("/web/downtimes?status=active&scope=all")];
    const { wrapper, router } = await mountBanner();

    const cta = wrapper.get('[data-test="announcement-banner-cta-downtime:dt-1:1-0"]');
    expect(cta.attributes("target")).toBeUndefined();
    await cta.trigger("click");
    await flushPromises();

    expect(router.currentRoute.value.path).toBe("/downtimes");
    expect(router.currentRoute.value.query).toEqual({
      status: "active",
      scope: "all",
      org_identifier: "acme",
    });
  });

  it("keeps an external link in a new tab", async () => {
    banners.value = [downtimeBanner("https://status.example.com/incident")];
    const { wrapper } = await mountBanner();

    const cta = wrapper.get('[data-test="announcement-banner-cta-downtime:dt-1:1-0"]');
    expect(cta.attributes("href")).toBe("https://status.example.com/incident");
    expect(cta.attributes("target")).toBe("_blank");
  });

  it("keeps the notice as it is when a button in it fails", async () => {
    banners.value = [downtimeBanner("/web/downtimes")];
    const errorHandler = vi.fn();
    const { wrapper } = await mountBanner(errorHandler);
    dismiss.mockImplementationOnce(() => {
      throw new Error("a bug in the click");
    });
    await wrapper.get('[data-test="announcement-banner-dismiss-downtime:dt-1:1"]').trigger("click");
    expect(errorHandler).toHaveBeenCalled();
    expect(wrapper.findComponent(AnnouncementBar).exists()).toBe(true);
  });

  it("renders a plain banner's markdown once the bar loads", async () => {
    banners.value = [
      {
        id: "notice-1",
        message: raw("Read **this** first."),
        variant: "info",
        dismissible: false,
        ctas: [],
      },
    ];
    const { wrapper } = await mountBanner();

    expect(wrapper.get(".announcement-message").html()).toContain("<strong>this</strong>");
  });

  it("stacks the countdown under the message on a phone", async () => {
    banners.value = [downtimeBanner("/web/downtimes")];
    const { wrapper } = await mountBanner();

    const body = wrapper.get('[data-test="announcement-banner-body-downtime:dt-1:1"]');
    expect(body.classes()).toContain("max-sm:flex-col");
    expect(body.text()).toContain("Kafka upgrade is active.");
    expect(body.find('[data-test="announcement-banner-countdown-downtime:dt-1:1"]').exists()).toBe(
      true,
    );
  });
});
