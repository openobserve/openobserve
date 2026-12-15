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
import { defineComponent, h, ref } from "vue";
import { describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import store from "@/test/unit/helpers/store";
import { raw } from "@/types/i18n";
import type { Banner } from "@/composables/useAnnouncementBanners";

const banners = ref<Banner[]>([]);

vi.mock("@/composables/useAnnouncementBanners", () => ({
  useAnnouncementBanners: () => ({
    banners,
    dismiss: vi.fn(),
    start: vi.fn(),
    serverNowMs: () => 0,
  }),
}));
// The bar's chunk fails to load, as it does offline or after a deploy renamed it.
vi.mock("./AnnouncementBar.vue", () => {
  throw new Error("chunk load failed");
});

import AnnouncementBanner from "./AnnouncementBanner.vue";

describe("AnnouncementBanner when the bar chunk fails to load", () => {
  it("reports the error and leaves the rest of the page in place", async () => {
    banners.value = [
      {
        id: "notice-1",
        message: raw("Maintenance tonight."),
        variant: "info",
        dismissible: true,
        ctas: [],
      },
    ];
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/", component: { template: "<div />" } }],
    });
    const errorHandler = vi.fn();
    const Page = defineComponent({
      setup: () => () => [h(AnnouncementBanner), h("main", { "data-test": "page-body" }, "Page")],
    });
    const wrapper = mount(Page, { global: { plugins: [store, router], config: { errorHandler } } });
    await flushPromises();

    await vi.waitFor(() => expect(errorHandler).toHaveBeenCalled());
    expect(errorHandler.mock.calls[0][2]).toBe("async component loader");
    expect(wrapper.get('[data-test="page-body"]').text()).toBe("Page");
    expect(wrapper.get('[data-test="announcement-banner-plain-notice-1"]').text()).toContain(
      "Maintenance tonight.",
    );
    wrapper.unmount();
  });
});
