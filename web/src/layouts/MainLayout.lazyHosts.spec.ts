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
import { setRuntimeHandle } from "@/composables/assistant/runtimeHandle";
import type { AssistantRuntime } from "@/composables/assistant/runtime";

vi.mock("@/utils/whenPageSettled", () => ({
  ASSISTANT_WAIT_MS: 0,
  whenPageSettled: (task: () => void) =>
    typeof window.requestIdleCallback === "function"
      ? window.requestIdleCallback(task)
      : setTimeout(task, 1500),
}));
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

const fakeShell = reactive({
  placement: { kind: "hidden" },
  windows: [] as unknown[],
});
const fakeRuntime = {
  store: {
    state: { shell: fakeShell },
    anyContainerVisible: () =>
      fakeShell.placement.kind !== "hidden" || fakeShell.windows.length > 0,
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
        AppHeader: StubDiv,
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

describe("MainLayout — assistant hosts wait for idle", () => {
  beforeEach(() => {
    idle = null;
    window.requestIdleCallback = (run) => {
      idle = () => run({} as IdleDeadline);
      return 1;
    };
    fakeShell.placement = { kind: "hidden" };
    fakeShell.windows = [];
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
    fakeShell.windows = [{ sid: "s1" }];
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

  it.each([
    [
      "a side panel",
      "placement",
      { placement: { kind: "sidebar" }, previousPlacement: null },
      true,
    ],
    ["a chat window", "windows", [{ sid: "a", state: "open" }], true],
    [
      "a closed panel",
      "placement",
      { placement: { kind: "hidden" }, previousPlacement: { kind: "sidebar" } },
      false,
    ],
  ])(
    "after a reload that left %s, mounts at once only if it was open",
    async (_name, key, value, shown) => {
      sessionStorage.setItem(`o2.assistant.${key}:user`, JSON.stringify(value));
      try {
        await mountAt("/logs");
        expect(hostShown()).toBe(shown);
      } finally {
        sessionStorage.removeItem(`o2.assistant.${key}:user`);
      }
    },
  );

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
