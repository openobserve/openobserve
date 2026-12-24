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
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h, reactive } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import store from "@/test/unit/helpers/store";
import i18n from "@/locales";
import { closeLockedPanel, openLockedPanel } from "@/components/ai-assistant/shell/shellHelpers";
import { setRuntimeHandle } from "@/composables/assistant/runtimeHandle";
import type { AssistantRuntime } from "@/composables/assistant/runtime";

vi.mock("@/services/config", () => ({
  default: { get_config_full: vi.fn(() => new Promise(() => {})) },
}));
vi.mock("@openobserve/browser-rum", () => ({
  openobserveRum: { setUser: vi.fn(), startView: vi.fn() },
}));

import MainLayout from "./MainLayout.vue";

const StubDiv = defineComponent({ setup: () => () => h("div") });
const tagged = (test: string) =>
  defineComponent({ setup: () => () => h("div", { "data-test": test }) });

const headerStub = defineComponent({
  name: "AppHeader",
  emits: ["warmUpAssistant"],
  setup: () => () => h("div"),
});

const fakeShell = reactive({
  placement: { kind: "hidden" },
  windows: [] as { sid: string; state: "open" | "minimised" }[],
  trayOrder: [] as string[],
});
const fakeRuntime = {
  store: {
    state: { shell: fakeShell },
    anyContainerVisible: () =>
      fakeShell.placement.kind !== "hidden" || fakeShell.windows.some((w) => w.state === "open"),
  },
} as unknown as AssistantRuntime;

let idle: (() => void) | null = null;
let wrapper: VueWrapper | undefined;

const mountAt = async (path: string) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "home", component: tagged("home-page") },
      { path: "/logs", name: "logs", component: tagged("logs-page") },
    ],
  });
  await router.push(path);
  wrapper = mount(MainLayout, {
    global: {
      plugins: [store, i18n, router],
      stubs: {
        AppHeader: headerStub,
        ONavbar: StubDiv,
        AssistantSidebarHost: tagged("assistant-sidebar-host"),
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
  await flushPromises();
  return { router, layout: wrapper };
};

const hostShown = () => !!wrapper?.find('[data-test="assistant-sidebar-host"]').exists();
const layerShown = () => !!wrapper?.find('[data-test="assistant-window-layer"]').exists();

// Without it a warm-up waits only for the idle moment, which these tests control.
Reflect.deleteProperty(globalThis, "PerformanceObserver");

describe("MainLayout — assistant hosts wait for idle", () => {
  beforeEach(() => {
    idle = null;
    window.requestIdleCallback = (run) => {
      idle = () => run({} as IdleDeadline);
      return 1;
    };
    fakeShell.placement = { kind: "hidden" };
    fakeShell.windows = [];
    fakeShell.trayOrder = [];
    closeLockedPanel();
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    setRuntimeHandle(null);
    delete (window as Partial<Window>).requestIdleCallback;
  });

  it("mounts neither host before idle, and both once the browser is idle", async () => {
    await mountAt("/logs");
    expect(hostShown()).toBe(false);
    expect(layerShown()).toBe(false);
    expect(idle).not.toBeNull();
    idle!();
    await flushPromises();
    expect(hostShown()).toBe(true);
    expect(layerShown()).toBe(true);
  });

  it("waits for the page's own downloads, although the browser is idle", async () => {
    vi.stubGlobal(
      "PerformanceObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.useFakeTimers();
    try {
      await mountAt("/logs");
      expect(idle).toBeNull();
      await vi.advanceTimersByTimeAsync(1000);
      expect(idle).not.toBeNull();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("falls back to a timer when the browser has no idle callback", async () => {
    vi.useFakeTimers();
    try {
      delete (window as Partial<Window>).requestIdleCallback;
      await mountAt("/logs");
      expect(hostShown()).toBe(false);
      await vi.advanceTimersByTimeAsync(1500);
      expect(hostShown()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("mounts at once when the header button or the shortcut opens the assistant before idle", async () => {
    setRuntimeHandle(fakeRuntime);
    await mountAt("/logs");
    expect(hostShown()).toBe(false);
    // Every opener (button, open chord, follow in thread, doors) goes through the store's placement.
    fakeShell.placement = { kind: "sidebar" };
    await flushPromises();
    expect(hostShown()).toBe(true);
    expect(layerShown()).toBe(true);
  });

  it("mounts at once when the runtime is built after the layout and has a chat open", async () => {
    await mountAt("/logs");
    fakeShell.windows = [{ sid: "s1", state: "open" }];
    setRuntimeHandle(fakeRuntime);
    await flushPromises();
    expect(layerShown()).toBe(true);
  });

  it("mounts at once after a reload that restores an open panel", async () => {
    fakeShell.placement = { kind: "sidebar" };
    setRuntimeHandle(fakeRuntime);
    await mountAt("/logs");
    expect(hostShown()).toBe(true);
    expect(layerShown()).toBe(true);
  });

  it("mounts at once for an assistant deep link", async () => {
    await mountAt("/logs?assistant=open");
    expect(hostShown()).toBe(true);
  });

  it("mounts when a link to the assistant arrives later, before idle", async () => {
    const { router } = await mountAt("/logs");
    expect(hostShown()).toBe(false);
    await router.push("/logs?assistant=explain&object=alert&ref=a1");
    await flushPromises();
    expect(hostShown()).toBe(true);
  });

  it("mounts at once when a door opens the locked panel, which says why the user cannot chat", async () => {
    setRuntimeHandle(fakeRuntime);
    await mountAt("/logs");
    expect(hostShown()).toBe(false);
    openLockedPanel(null);
    await flushPromises();
    expect(hostShown()).toBe(true);
  });

  it("mounts at once after a reload that restores only minimised chats", async () => {
    fakeShell.windows = [{ sid: "s1", state: "minimised" }];
    fakeShell.trayOrder = ["s1"];
    setRuntimeHandle(fakeRuntime);
    await mountAt("/logs");
    expect(layerShown()).toBe(true);
  });

  it("mounts ahead of the click when the user reaches for the header button", async () => {
    const { layout } = await mountAt("/logs");
    expect(hostShown()).toBe(false);
    layout.findComponent(headerStub).vm.$emit("warmUpAssistant");
    await flushPromises();
    expect(hostShown()).toBe(true);
  });

  it("starts no warm-up after the layout is gone", async () => {
    const disconnect = vi.fn();
    vi.stubGlobal(
      "PerformanceObserver",
      class {
        observe() {}
        disconnect = disconnect;
      },
    );
    vi.useFakeTimers();
    try {
      await mountAt("/logs");
      wrapper!.unmount();
      wrapper = undefined;
      expect(disconnect).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(idle).toBeNull();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the hosts mounted after the assistant closes", async () => {
    setRuntimeHandle(fakeRuntime);
    await mountAt("/logs");
    fakeShell.placement = { kind: "sidebar" };
    await flushPromises();
    fakeShell.placement = { kind: "hidden" };
    await flushPromises();
    expect(hostShown()).toBe(true);
  });
});
