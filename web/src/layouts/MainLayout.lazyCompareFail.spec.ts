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

import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import store from "@/test/unit/helpers/store";
import i18n from "@/locales";

vi.mock("@/services/config", () => ({
  default: { get_config_full: vi.fn(() => new Promise(() => {})) },
}));
vi.mock("@openobserve/browser-rum", () => ({
  openobserveRum: { setUser: vi.fn(), startView: vi.fn() },
}));
vi.mock("@/enterprise/components/ServiceVersions/VersionCompareDrawerHost.vue", () => {
  throw new Error("chunk failed");
});

import MainLayout from "./MainLayout.vue";

const StubDiv = defineComponent({ setup: () => () => h("div") });
const tagged = (test: string) =>
  defineComponent({ setup: () => () => h("div", { "data-test": test }) });

describe("MainLayout — a failed version compare host chunk", () => {
  let wrapper: VueWrapper | undefined;

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
  });

  it("reaches the app error handler and the page keeps working", async () => {
    const errorHandler = vi.fn();
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/traces", component: tagged("traces-page") },
        { path: "/logs", component: tagged("logs-page") },
      ],
    });
    await router.push("/traces");
    wrapper = mount(MainLayout, {
      global: {
        plugins: [store, i18n, router],
        config: { errorHandler },
        stubs: {
          AppHeader: StubDiv,
          ONavbar: StubDiv,
          AssistantSkipLink: StubDiv,
          HomeReturnBar: StubDiv,
          WebinarBanner: StubDiv,
          AnnouncementBanner: StubDiv,
          ShortcutCheatsheet: StubDiv,
          CommunitySlackInvite: StubDiv,
          ThemeSwitcher: StubDiv,
          PredefinedThemes: StubDiv,
          SlackIcon: StubDiv,
          ManagementIcon: StubDiv,
          ODialog: StubDiv,
          PaidOverageConsentDialog: StubDiv,
        },
      },
    });
    (wrapper.vm as unknown as { isLoading: boolean }).isLoading = true;
    await flushPromises();
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Nothing loads the host before a compare link.
    expect(errorHandler).not.toHaveBeenCalled();
    await router.push("/traces?cmp=v1&cmpSvc=checkout");
    await vi.waitFor(() =>
      expect(
        errorHandler.mock.calls.some(([, , info]) =>
          String(info).includes("async component loader"),
        ),
      ).toBe(true),
    );
    expect(wrapper.find('[data-test="traces-page"]').exists()).toBe(true);
    await router.push("/logs");
    await flushPromises();
    expect(wrapper.find('[data-test="logs-page"]').exists()).toBe(true);
  });
});
