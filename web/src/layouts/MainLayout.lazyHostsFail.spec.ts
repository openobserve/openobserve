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
vi.mock("@/components/ai-assistant/shell/AssistantSidebarHost.vue", () => {
  throw new Error("chunk failed");
});

const signOut = vi.hoisted(() => vi.fn(async () => "cancel" as const));
vi.mock("@/utils/assistant/assistantSignOut", () => ({ assistantSignOut: signOut }));

import MainLayout from "./MainLayout.vue";

const StubDiv = defineComponent({ setup: () => () => h("div") });
const tagged = (test: string) =>
  defineComponent({ setup: () => () => h("div", { "data-test": test }) });

describe("MainLayout — a failed assistant host chunk", () => {
  let wrapper: VueWrapper | undefined;

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    delete (window as Partial<Window>).requestIdleCallback;
  });

  it("reaches the app error handler and the page keeps working", async () => {
    let idle: (() => void) | null = null;
    window.requestIdleCallback = (run) => {
      idle = () => run({} as IdleDeadline);
      return 1;
    };
    const errorHandler = vi.fn();
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/logs", component: tagged("logs-page") },
        { path: "/metrics", component: tagged("metrics-page") },
      ],
    });
    await router.push("/logs");
    wrapper = mount(MainLayout, {
      global: {
        plugins: [store, i18n, router],
        config: { errorHandler },
        stubs: {
          AppHeader: StubDiv,
          ONavbar: StubDiv,
          // The test setup stubs it globally; this test needs the real loader.
          AssistantSidebarHost: false,
          AssistantWindowLayer: tagged("assistant-window-layer"),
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
    // Nothing loads the host before idle.
    expect(errorHandler).not.toHaveBeenCalled();
    idle!();
    await vi.waitFor(() =>
      expect(
        errorHandler.mock.calls.some(([, , info]) =>
          String(info).includes("async component loader"),
        ),
      ).toBe(true),
    );
    expect(wrapper.find('[data-test="assistant-window-layer"]').exists()).toBe(true);
    await router.push("/metrics");
    await flushPromises();
    expect(wrapper.find('[data-test="metrics-page"]').exists()).toBe(true);
  });

  it("a sign-out before idle still goes ahead when the host chunk fails", async () => {
    window.requestIdleCallback = () => 1;
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/logs", component: tagged("logs-page") }],
    });
    await router.push("/logs");
    wrapper = mount(MainLayout, {
      global: {
        plugins: [store, i18n, router],
        config: { errorHandler: vi.fn() },
        stubs: {
          AppHeader: StubDiv,
          ONavbar: StubDiv,
          AssistantSidebarHost: false,
          AssistantWindowLayer: StubDiv,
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
    await flushPromises();
    await (wrapper.vm as unknown as { performSignout(): Promise<void> }).performSignout();
    expect(signOut).toHaveBeenCalledTimes(1);
  });
});
