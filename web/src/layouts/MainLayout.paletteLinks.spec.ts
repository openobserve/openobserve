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
import { mount, flushPromises, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h, ref } from "vue";
import store from "@/test/unit/helpers/store";
import i18n from "@/locales";
import router from "@/test/unit/helpers/router";
import config from "@/aws-exports";
import type { NavItem } from "@/lib/core/Navbar/ONavbar.types";

vi.mock("@/services/config", () => ({
  default: { get_config_full: vi.fn(() => new Promise(() => {})) },
}));

vi.mock("@openobserve/browser-rum", () => ({
  openobserveRum: { setUser: vi.fn(), startView: vi.fn() },
}));

const access = vi.hoisted(() => ({ state: "yes" as "yes" | "locked" | "no" }));

vi.mock("@/composables/security/useSecurityAccess", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/composables/security/useSecurityAccess")>();
  return {
    ...original,
    useSecurityAccess: () => ({
      loaded: ref(true),
      failed: ref(false),
      canEnter: ref(access.state === "yes"),
      canOpen: ref(access.state !== "no"),
      licenseLocked: ref(access.state === "locked"),
      feature: ref(access.state === "locked" ? "locked" : "enabled"),
      canTriage: ref(true),
      canAuthor: ref(true),
      canAdmin: ref(true),
      retry: vi.fn(),
    }),
  };
});

import MainLayout from "./MainLayout.vue";

const Stub = defineComponent({ setup: () => () => h("div") });

const mountLayout = () =>
  mount(MainLayout, {
    global: {
      plugins: [store, i18n, router],
      stubs: {
        AppHeader: Stub,
        ONavbar: Stub,
        WebinarBanner: Stub,
        AnnouncementBanner: Stub,
        ShortcutCheatsheet: Stub,
        CommunitySlackInvite: Stub,
        ThemeSwitcher: Stub,
        PredefinedThemes: Stub,
        SlackIcon: Stub,
        ManagementIcon: Stub,
        ODialog: Stub,
        "router-view": Stub,
        HomeReturnBar: Stub,
        AssistantSidebarHost: Stub,
        AssistantWindowLayer: Stub,
        AssistantSkipLink: Stub,
      },
    },
  });

describe("MainLayout palette links", () => {
  let wrapper: VueWrapper | undefined;
  const original = { enterprise: config.isEnterprise, mode: store.state.solutionMode };
  afterEach(() => {
    wrapper?.unmount();
    wrapper = undefined;
    config.isEnterprise = original.enterprise;
    store.state.solutionMode = original.mode;
  });

  const linksOf = async (state: "yes" | "locked" | "no", mode: "observability" | "security") => {
    access.state = state;
    config.isEnterprise = "true";
    wrapper = mountLayout();
    await vi.waitFor(
      () => expect(wrapper!.findComponent({ name: "CommandPalette" }).exists()).toBe(true),
      { timeout: 10000 },
    );
    // The URL, not the store, picks the mode on a route change, so the mode is set once mounted.
    store.state.solutionMode = mode;
    await flushPromises();
    return wrapper.findComponent({ name: "CommandPalette" }).props("links") as NavItem[];
  };
  const names = (links: NavItem[]) => links.map((link) => link.name);

  it("hands the observability palette the Security rail too, after its own rows", async () => {
    const links = await linksOf("yes", "observability");
    const at = names(links).indexOf("securityOverview");
    expect(at).toBeGreaterThan(0);
    expect(names(links).slice(0, at)).not.toContain("securityEvents");
    expect(links.filter((link) => link.name.startsWith("security"))).toHaveLength(11);
    expect(links.some((link) => link.licenseLocked)).toBe(false);
  });

  it("hands the Security palette its own rail first and the observability rows after", async () => {
    const links = await linksOf("yes", "security");
    expect(names(links)[0]).toBe("securityOverview");
    expect(links.length).toBeGreaterThan(11);
  });

  it("marks the Security rows locked when the license locks Security, and drops them without access", async () => {
    const locked = await linksOf("locked", "observability");
    expect(
      locked.filter((link) => link.name.startsWith("security")).every((l) => l.licenseLocked),
    ).toBe(true);
    wrapper?.unmount();
    const none = await linksOf("no", "observability");
    expect(names(none).filter((name) => name.startsWith("security"))).toEqual([]);
  });
});
