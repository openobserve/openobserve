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

import { mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { computed, defineComponent, ref, nextTick } from "vue";

import { fakeFlow } from "@/components/starterPacks/starterPackTestFlow";
import { loadCatalogFixture } from "@/test/unit/helpers/starterPacksCatalog";

import { packById } from "./usePackCatalog";
import { resetStarterPackPopups } from "./useStarterPackPopup";
import { useHomePacks, type HomePacks, type HomePacksSurface } from "./useHomePacks";

loadCatalogFixture();

const fake = vi.hoisted(() => ({
  flow: null as any,
  flows: {} as Record<string, any>,
  saveBuiltIn: vi.fn(),
  hasUserData: null as any,
  hasUserStream: null as any,
  isFetching: null as any,
  noResources: null as any,
  resourcesWanted: null as null | (() => boolean),
  matcher: null as any,
}));
vi.mock("./useStarterPackFlow", () => ({
  useStarterPackFlow: (_org: string, pack: { id: string }) => fake.flows[pack.id] ?? fake.flow,
}));
vi.mock("./useStarterPackMatcher", () => ({ useStarterPackMatcher: () => fake.matcher }));
vi.mock("@/composables/useOrgHasUserData", () => ({
  useOrgHasUserData: () => ({
    hasUserData: fake.hasUserData,
    hasUserStream: fake.hasUserStream,
    isFetching: fake.isFetching,
    isUnknown: computed(() => fake.hasUserStream.value === undefined && !fake.isFetching.value),
  }),
}));
vi.mock("@/composables/useOrgResources", () => ({
  useOrgHasNoResources: (_org: string, wanted: () => boolean) => {
    fake.resourcesWanted = wanted;
    return { noResources: fake.noResources, mayBeEmpty: fake.noResources };
  },
}));
vi.mock("./useBrowserMatches", () => ({
  useBrowserMatches: () => ({ saveBuiltIn: fake.saveBuiltIn }),
}));

const home = (ids = ["kubernetes"], surface: HomePacksSurface = "section") => {
  let api!: HomePacks;
  mount(
    defineComponent({
      setup() {
        api = useHomePacks(
          "org",
          ids.map((id) => packById(id)!),
          () => true,
          surface,
        );
        return () => null;
      },
    }),
  );
  return api;
};

describe("useHomePacks", () => {
  beforeEach(() => {
    resetStarterPackPopups();
    fake.flow = fakeFlow();
    fake.flows = {};
    fake.hasUserData = ref<boolean | undefined>(true);
    fake.hasUserStream = ref<boolean | undefined>(true);
    fake.isFetching = ref(false);
    fake.noResources = ref(true);
    fake.saveBuiltIn.mockClear();
    fake.matcher = {
      state: ref("matched"),
      forbidden: ref(false),
      streams: ref([]),
      checkShared: vi.fn(),
      matchStep: () => 1,
    };
  });

  it("asks for an admin when a refused read also fails the match", () => {
    fake.flow.forbidden.value = true;
    fake.matcher.state.value = "error";
    const packs = home();
    expect(packs.items[0].view.value).toBe("forbidden");
    expect(packs.askAdmin.value).toBe(true);
  });

  it("asks for an admin when only the match's reads are refused", () => {
    fake.matcher.state.value = "error";
    fake.matcher.forbidden.value = true;
    const packs = home();
    expect(packs.items[0].view.value).toBe("forbidden");
    expect(packs.askAdmin.value).toBe(true);
  });

  it("still says error when a read fails for another reason", () => {
    fake.matcher.state.value = "error";
    expect(home().items[0].view.value).toBe("error");
  });

  it("saves no matches while the stream lists are refused, and saves them once they answer", async () => {
    fake.hasUserStream.value = undefined;
    fake.matcher.forbidden.value = true;
    home();
    expect(fake.saveBuiltIn).not.toHaveBeenCalled();
    fake.hasUserStream.value = true;
    await nextTick();
    expect(fake.saveBuiltIn.mock.lastCall![0].map(({ id }: { id: string }) => id)).toEqual([
      "kubernetes",
    ]);
  });

  it("saves every unfinished setup, one running elsewhere included", () => {
    fake.flows.kubernetes = fakeFlow({ interrupted: ref(true) });
    fake.flows.hosts = fakeFlow({ runningBy: ref("o@x") });
    home(["kubernetes", "hosts", "docker"]);
    const [, installed, interrupted] = fake.saveBuiltIn.mock.lastCall!;
    expect(installed).toEqual([]);
    expect(interrupted.map(({ packId }: { packId: string }) => packId)).toEqual([
      "kubernetes",
      "hosts",
    ]);
  });

  describe("an org that already has resources (B2, B4)", () => {
    beforeEach(() => {
      fake.noResources.value = false;
    });

    it("reads records on Home but matches nothing and leaves the saved matches alone", () => {
      const packs = home();
      expect(fake.flow.load).toHaveBeenCalledWith({ shared: true, recordOnly: true });
      expect(fake.matcher.checkShared).not.toHaveBeenCalled();
      expect(fake.saveBuiltIn).not.toHaveBeenCalled();
      expect(packs.loading.value).toBe(false);
    });

    it("still says a stopped setup on Home", () => {
      fake.flow = fakeFlow({ interrupted: ref(true) });
      const packs = home();
      expect(packs.notices.value.map((item) => item.pack.id)).toEqual(["kubernetes"]);
      expect(packs.labelShown.value).toBe(true);
    });

    it("previews nothing when another surface's check finds the match (A10)", async () => {
      fake.matcher.state.value = "none";
      home();
      home(["kubernetes"], "offer");
      fake.matcher.state.value = "matched";
      await nextTick();
      expect(fake.flow.loadPreview).not.toHaveBeenCalled();
      // The org's last resource goes, so Home now offers the pack and needs its counts.
      fake.noResources.value = true;
      await nextTick();
      expect(fake.flow.loadPreview).toHaveBeenCalled();
    });

    it("reads nothing for the offer beside a chat box", () => {
      home(["kubernetes"], "offer");
      expect(fake.flow.load).not.toHaveBeenCalled();
      expect(fake.matcher.checkShared).not.toHaveBeenCalled();
    });

    it("reads the whole record for rows in a conversation, which show its counts (B5)", () => {
      home(["kubernetes"], "rows");
      expect(fake.flow.load).toHaveBeenCalledWith({ shared: true, recordOnly: false });
    });
  });

  describe("an org whose own streams are listed before their stats arrive", () => {
    beforeEach(() => {
      fake.hasUserData.value = undefined;
    });

    it("offers the matched packs, as the assistant tab and Overview both read", () => {
      const packs = home();
      expect(packs.showSection.value).toBe(true);
      expect(packs.offered.value.map((item) => item.pack.id)).toEqual(["kubernetes"]);
    });

    it("asks for the org's resources, which the offer waits on", () => {
      home();
      expect(fake.resourcesWanted?.()).toBe(true);
      fake.hasUserStream.value = undefined;
      expect(fake.resourcesWanted?.()).toBe(false);
    });

    it("offers nothing once the org has resources", () => {
      fake.noResources.value = false;
      const packs = home();
      expect(packs.showSection.value).toBe(false);
      expect(packs.offerShown.value).toBe(false);
    });

    it("tells a member who may set up no pack that packs fit, not that access is missing", () => {
      fake.flow.forbidden.value = true;
      const packs = home();
      expect(packs.askAdmin.value).toBe(true);
      expect(packs.noAccess.value).toBe(false);
    });
  });

  describe("a member refused every pack read", () => {
    beforeEach(() => {
      fake.flow.forbidden.value = true;
      fake.noResources.value = false;
    });

    it("is told to ask an admin while the org's data cannot be read", () => {
      fake.hasUserData.value = undefined;
      fake.hasUserStream.value = undefined;
      const packs = home();
      expect(packs.askAdmin.value).toBe(true);
      expect(packs.noAccess.value).toBe(true);
      expect(packs.labelShown.value).toBe(true);
      expect(packs.offerShown.value).toBe(false);
    });

    it.each([
      ["have data and resources", true],
      ["be empty", false],
    ])("is told nothing in an org known to %s", (_what, known) => {
      fake.hasUserData.value = known;
      fake.hasUserStream.value = known;
      const packs = home();
      expect(packs.askAdmin.value).toBe(false);
      expect(packs.labelShown.value).toBe(false);
    });

    it("keeps the fits-your-data case apart", () => {
      fake.noResources.value = true;
      const packs = home();
      expect(packs.askAdmin.value).toBe(true);
      expect(packs.noAccess.value).toBe(false);
    });

    it("waits for the data check to finish", () => {
      fake.hasUserData.value = undefined;
      fake.hasUserStream.value = undefined;
      fake.isFetching.value = true;
      const packs = home();
      expect(packs.askAdmin.value).toBe(false);
      fake.isFetching.value = false;
      expect(packs.askAdmin.value).toBe(true);
    });

    it("is told nothing while any pack is readable", () => {
      fake.hasUserData.value = undefined;
      fake.hasUserStream.value = undefined;
      fake.flows.hosts = fakeFlow();
      const packs = home(["kubernetes", "hosts"]);
      expect(packs.askAdmin.value).toBe(false);
    });
  });
});
