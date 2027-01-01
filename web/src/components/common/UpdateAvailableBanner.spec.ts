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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount, type VueWrapper } from "@vue/test-utils";
import { createStore } from "vuex";
import i18n from "@/locales";
import UpdateAvailableBanner from "./UpdateAvailableBanner.vue";

let wrapper: VueWrapper | undefined;

const mountBanner = (zoConfig: Record<string, unknown>) => {
  const store = createStore({ state: { zoConfig } });
  wrapper = mount(UpdateAvailableBanner, {
    global: { plugins: [store, i18n] },
  });
  return { wrapper, store };
};

beforeEach(() => {
  sessionStorage.clear();
  vi.restoreAllMocks();
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
});

describe("UpdateAvailableBanner", () => {
  it("stays hidden when no update is available", () => {
    const { wrapper } = mountBanner({ version: "v0.15.0" });
    expect(wrapper.find('[data-test="update-available-banner"]').exists()).toBe(false);
  });

  it("stays hidden when the release URL is unsafe", () => {
    const { wrapper } = mountBanner({
      version: "v0.15.0",
      available_update: {
        latest_version: "v0.16.0",
        release_url: "javascript:alert(1)",
      },
    });
    expect(wrapper.find('[data-test="update-available-banner"]').exists()).toBe(false);
  });

  it("shows the version and opens the release URL safely", async () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    const { wrapper } = mountBanner({
      version: "v0.15.0",
      available_update: {
        latest_version: "v0.16.0",
        release_url: "https://github.com/openobserve/openobserve/releases/tag/v0.16.0",
      },
    });

    const banner = wrapper.get('[data-test="update-available-banner"]');
    expect(banner.text()).toContain("v0.16.0");
    expect(banner.text()).toContain("v0.15.0");

    await wrapper.get('[data-test="update-available-banner-view"]').trigger("click");
    expect(openSpy).toHaveBeenCalledWith(
      "https://github.com/openobserve/openobserve/releases/tag/v0.16.0",
      "_blank",
      "noopener,noreferrer",
    );
  });

  it("dismisses only the current version and persists in sessionStorage", async () => {
    const { wrapper } = mountBanner({
      version: "v0.15.0",
      available_update: {
        latest_version: "v0.16.0",
        release_url: "https://github.com/openobserve/openobserve/releases/tag/v0.16.0",
      },
    });

    await wrapper.get('[data-test="update-available-banner-dismiss"]').trigger("click");
    expect(wrapper.find('[data-test="update-available-banner"]').exists()).toBe(false);
    expect(sessionStorage.getItem("o2_dismissed_update_version")).toBe("v0.16.0");

    wrapper.unmount();

    const { wrapper: sameVersion } = mountBanner({
      version: "v0.15.0",
      available_update: {
        latest_version: "v0.16.0",
        release_url: "https://github.com/openobserve/openobserve/releases/tag/v0.16.0",
      },
    });
    expect(sameVersion.find('[data-test="update-available-banner"]').exists()).toBe(false);
    sameVersion.unmount();

    const { wrapper: newerVersion } = mountBanner({
      version: "v0.15.0",
      available_update: {
        latest_version: "v0.17.0",
        release_url: "https://github.com/openobserve/openobserve/releases/tag/v0.17.0",
      },
    });
    expect(newerVersion.find('[data-test="update-available-banner"]').exists()).toBe(true);
    expect(newerVersion.text()).toContain("v0.17.0");
  });
});
