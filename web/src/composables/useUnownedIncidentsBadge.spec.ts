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

import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { defineComponent, h, ref } from "vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { queryClient } from "@/composables/query/queryClient";
import { groupNavLinks } from "@/lib/core/Navbar/navGroups";
import type { NavItem } from "@/lib/core/Navbar/ONavbar.types";
import incidents from "@/services/incidents";
import { incidentKeys } from "@/services/incidents.querykeys";
import { raw } from "@/types/i18n";
import { useUnownedIncidentsBadge } from "./useUnownedIncidentsBadge";

vi.mock("@/services/incidents", () => ({ default: { getStats: vi.fn() } }));

const getStats = vi.mocked(incidents.getStats);
const link = (name: string, extra: Partial<NavItem> = {}): NavItem => ({
  title: raw(name),
  icon: "x",
  link: `/${name}`,
  name,
  ...extra,
});
const answer = (unowned_open?: number) =>
  getStats.mockResolvedValue({ data: { unowned_open } } as any);

async function badged(links: NavItem[], ready = true) {
  let out!: ReturnType<typeof useUnownedIncidentsBadge>;
  const wrapper = mount(
    defineComponent({
      setup() {
        out = useUnownedIncidentsBadge(ref(links), ref(ready));
        return () => h("div");
      },
    }),
    { global: { plugins: [store, i18n] } },
  );
  await flushPromises();
  return { out, wrapper };
}

describe("useUnownedIncidentsBadge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
  });

  it("puts the count and what it counts on Incidents, and the group tile takes both", async () => {
    answer(3);
    const { out, wrapper } = await badged([link("alertList"), link("incidentList")]);
    const badge = { badge: 3, badgeLabel: "3 open incidents without an owner" };
    expect(out.value[0].badge).toBeUndefined();
    expect(out.value[1]).toMatchObject(badge);
    const [tile] = groupNavLinks(out.value);
    expect(tile).toMatchObject({ type: "linkGroup", item: { name: "reliability", ...badge } });
    wrapper.unmount();
  });

  it("follows an owner change", async () => {
    answer(1);
    const { out, wrapper } = await badged([link("incidentList")]);
    expect(out.value[0].badgeLabel).toBe("1 open incident without an owner");
    answer(0);
    const org = store.state.selectedOrganization.identifier;
    await queryClient.invalidateQueries({ queryKey: incidentKeys.all(org) });
    await flushPromises();
    expect(out.value[0].badge).toBeUndefined();
    wrapper.unmount();
  });

  it.each([
    ["the menu is not ready", [link("incidentList")], false],
    ["there is no Incidents entry", [link("alertList")], true],
    ["the edition locks it", [link("incidentList", { locked: true })], true],
    ["the license locks it", [link("incidentList", { licenseLocked: true })], true],
  ])("does not ask while %s", async (_why, links, ready) => {
    answer(3);
    const { out, wrapper } = await badged(links, ready);
    expect(getStats).not.toHaveBeenCalled();
    expect(out.value).toEqual(links);
    wrapper.unmount();
  });

  it("shows nothing for a refusal or an older server, and a refusal is silent", async () => {
    answer(undefined);
    const older = await badged([link("incidentList")]);
    expect(older.out.value[0].badge).toBeUndefined();
    older.wrapper.unmount();
    queryClient.clear();
    getStats.mockRejectedValue({ response: { status: 403 } });
    const refused = await badged([link("incidentList")]);
    expect(refused.out.value[0].badge).toBeUndefined();
    expect(getStats).toHaveBeenLastCalledWith(expect.any(String), {
      silentForbidden: true,
      silentAuthzUnavailable: true,
    });
    refused.wrapper.unmount();
  });
});
