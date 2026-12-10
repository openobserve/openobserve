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
import { defineComponent, h, onBeforeUnmount, reactive, ref } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import store from "@/test/unit/helpers/store";
import i18n from "@/locales";
import { getManager, resetManager } from "@/lib/vue-shortcut-manager";
import { setRuntimeHandle } from "@/composables/assistant/runtimeHandle";
import type { AssistantRuntime } from "@/composables/assistant/runtime";
import {
  askLifecycle,
  registerLifecycleDialogs,
  resetLifecycleForTests,
  useLifecycleQuestion,
} from "@/composables/assistant/lifecycleQuestions";

vi.mock("@/services/config", () => ({
  default: { get_config_full: vi.fn(() => new Promise(() => {})) },
}));
vi.mock("@openobserve/browser-rum", () => ({
  openobserveRum: { setUser: vi.fn(), startView: vi.fn() },
}));
// A light host that registers the lifecycle dialogs, as the real one does through its child.
vi.mock("@/components/ai-assistant/shell/AssistantSidebarHost.vue", () => ({
  __esModule: true,
  default: defineComponent({
    setup() {
      onBeforeUnmount(registerLifecycleDialogs());
      return () => h("div", { "data-test": "assistant-sidebar-host" });
    },
  }),
}));
const signOutSaw = vi.hoisted(() => ({ asked: null as boolean | null }));
vi.mock("@/utils/assistant/assistantSignOut", () => ({
  // A running turn elsewhere makes the real sign-out ask; this records whether a dialog could show.
  assistantSignOut: vi.fn(async () => {
    const question = useLifecycleQuestion();
    const asked = askLifecycle({ kind: "sign_out", count: 1 });
    await vi.waitFor(() => expect(question.value).not.toBeNull()).catch(() => {});
    signOutSaw.asked = !!question.value;
    question.value?.answer("cancel");
    await asked;
    return "cancel";
  }),
}));

const orgSwitchSaw = vi.hoisted(() => ({ asked: null as boolean | null }));
vi.mock("@/composables/assistant", () => ({
  assistantLifecycle: {
    // A running turn makes the real switch ask; this records whether a dialog could show.
    onOrgSwitch: vi.fn(async () => {
      const question = useLifecycleQuestion();
      const asked = askLifecycle({ kind: "org_switch", count: 1, waiting: 0, org: "default" });
      await vi.waitFor(() => expect(question.value).not.toBeNull()).catch(() => {});
      orgSwitchSaw.asked = !!question.value;
      question.value?.answer("cancel");
      await asked;
      return "cancel";
    }),
  },
}));

import MainLayout from "./MainLayout.vue";

const StubDiv = defineComponent({ setup: () => () => h("div") });
const tagged = (test: string) =>
  defineComponent({ setup: () => () => h("div", { "data-test": test }) });

const gate = ref("ok");
const fakeRuntime = {
  store: {
    state: { shell: reactive({ placement: { kind: "hidden" }, windows: [], trayOrder: [] }) },
    anyContainerVisible: () => false,
  },
  capability: { gate },
} as unknown as AssistantRuntime;

let wrapper: VueWrapper | undefined;

const mountLayout = async () => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/", name: "home", component: tagged("home-page") }],
  });
  await router.push("/");
  wrapper = mount(MainLayout, {
    global: {
      plugins: [store, i18n, router],
      stubs: {
        AppHeader: StubDiv,
        ONavbar: StubDiv,
        // The test setup stubs it globally; these tests need the (mocked) loader.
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
  await flushPromises();
  return wrapper;
};

const hostShown = () => !!wrapper?.find('[data-test="assistant-sidebar-host"]').exists();

describe("MainLayout — openers that need the assistant hosts before idle", () => {
  beforeEach(() => {
    resetManager();
    resetLifecycleForTests();
    signOutSaw.asked = null;
    orgSwitchSaw.asked = null;
    gate.value = "ok";
    // Idle never comes in these tests.
    window.requestIdleCallback = () => 1;
    setRuntimeHandle(fakeRuntime);
  });

  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    setRuntimeHandle(null);
    resetManager();
    delete (window as Partial<Window>).requestIdleCallback;
  });

  it("the chat-history chord on Home's rail mounts the hosts and runs at once", async () => {
    const { registerHistoryTarget } = await import("@/composables/assistant/shortcuts");
    const run = vi.fn();
    const off = registerHistoryTarget({ el: () => document.body, priority: 2, run });
    try {
      await mountLayout();
      expect(hostShown()).toBe(false);
      getManager()!.getById("assistantHistory")!.handler();
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
      await flushPromises();
      expect(hostShown()).toBe(true);
      // The host binds the chords from now on.
      expect(getManager()!.getById("assistantHistory")).toBeUndefined();
    } finally {
      off();
    }
  });

  it("the new-chat chord mounts the hosts at once", async () => {
    await mountLayout();
    getManager()!.getById("assistantNewChat")!.handler();
    await vi.waitFor(() => expect(hostShown()).toBe(true));
  });

  it("binds no chord on a gate where the host binds none", async () => {
    gate.value = "not_entitled";
    await mountLayout();
    expect(getManager()!.getById("assistantHistory")).toBeUndefined();
    expect(hostShown()).toBe(false);
  });

  it("a sign-out before idle mounts the hosts first, so its question can show", async () => {
    const layout = await mountLayout();
    expect(hostShown()).toBe(false);
    await (layout.vm as unknown as { performSignout(): Promise<void> }).performSignout();
    expect(signOutSaw.asked).toBe(true);
    expect(hostShown()).toBe(true);
  });

  it("an org switch before idle mounts the hosts first, so its question can show", async () => {
    const layout = await mountLayout();
    const vm = layout.vm as unknown as {
      selectedOrg: { identifier: string };
      updateOrganization(): Promise<void>;
    };
    const before = store.state.selectedOrganization?.identifier;
    vm.selectedOrg = { identifier: `${before}-other` };
    await vm.updateOrganization();
    expect(orgSwitchSaw.asked).toBe(true);
    expect(hostShown()).toBe(true);
    // Cancel keeps the current org.
    expect(vm.selectedOrg.identifier).toBe(before);
  });
});
