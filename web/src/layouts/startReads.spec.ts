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
import { flushPromises } from "@vue/test-utils";
import { configFullQuery } from "@/services/config.queries";
import { orgSettingsQuery } from "@/services/organizations.queries";

const api = vi.hoisted(() => ({
  list: vi.fn(),
  get_organization_settings: vi.fn(),
  get_config_full: vi.fn(),
}));
vi.mock("@/services/organizations", () => ({ default: api }));
vi.mock("@/services/config", () => ({ default: api }));

const ME = "me@example.com";
const orgs = (...list: { identifier: string; type: string }[]) => ({ data: { data: list } });
const mine = { identifier: "mine", type: "default" };
const team = { identifier: "team", type: "custom" };

// A page load starts with a fresh module, so each test does too.
let startLayoutReads: typeof import("./startReads").startLayoutReads;
let takeStartOrgList: typeof import("./startReads").takeStartOrgList;
let queryClient: typeof import("@/composables/query/queryClient").queryClient;
const loadPage = async () => {
  vi.resetModules();
  ({ startLayoutReads, takeStartOrgList } = await import("./startReads"));
  ({ queryClient } = await import("@/composables/query/queryClient"));
};

describe("startReads", () => {
  beforeEach(async () => {
    await loadPage();
    api.list.mockReset().mockResolvedValue(orgs(mine, team));
    api.get_organization_settings.mockReset().mockResolvedValue({ data: { data: {} } });
    api.get_config_full.mockReset().mockResolvedValue({ data: { version: "v1" } });
  });

  afterEach(() => {
    queryClient.clear();
    vi.useRealTimers();
  });

  it("reads the list, the settings and the config at the same time for an org in the URL", async () => {
    api.list.mockReturnValue(new Promise(() => {}));
    startLayoutReads(ME, "team");
    await Promise.resolve();
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(api.get_organization_settings).toHaveBeenCalledExactlyOnceWith("team");
    expect(api.get_config_full).toHaveBeenCalledExactlyOnceWith("team");
  });

  it("leaves MainLayout's own reads nothing to ask again", async () => {
    startLayoutReads(ME, "team");
    // One caller joins the request in flight, the other finds it answered.
    await queryClient.fetchQuery(orgSettingsQuery("team"));
    await flushPromises();
    await queryClient.fetchQuery(configFullQuery("team"));
    expect(api.get_organization_settings).toHaveBeenCalledTimes(1);
    expect(api.get_config_full).toHaveBeenCalledTimes(1);
  });

  it("reads the user's own default org once the list names it, when the URL names none", async () => {
    startLayoutReads(ME);
    expect(api.get_organization_settings).not.toHaveBeenCalled();
    await flushPromises();
    expect(api.get_organization_settings).toHaveBeenCalledExactlyOnceWith("mine");
    expect(api.get_config_full).toHaveBeenCalledExactlyOnceWith("mine");
  });

  it.each([
    ["two default orgs", orgs(mine, { identifier: "invited", type: "default" })],
    ["no default org", orgs(team, { identifier: "other", type: "custom" })],
    ["no org", orgs()],
    ["a body without a list", { data: {} }],
  ])("asks for no org when the list has %s", async (_, answer) => {
    api.list.mockResolvedValue(answer);
    startLayoutReads(ME);
    await flushPromises();
    expect(api.get_organization_settings).not.toHaveBeenCalled();
    expect(api.get_config_full).not.toHaveBeenCalled();
  });

  it("hands the list over once, so a later read asks the server", async () => {
    startLayoutReads(ME, "team");
    expect((await takeStartOrgList(ME))?.data.data).toEqual([mine, team]);
    expect(takeStartOrgList(ME)).toBeNull();
  });

  it("never hands the list to another user, nor an old one", async () => {
    startLayoutReads(ME, "team");
    expect(takeStartOrgList("other@example.com")).toBeNull();
    expect(takeStartOrgList(ME)).toBeNull();

    await loadPage();
    vi.useFakeTimers({ toFake: ["Date"] });
    startLayoutReads(ME, "team");
    await flushPromises();
    vi.setSystemTime(Date.now() + 31_000);
    expect(takeStartOrgList(ME)).toBeNull();
  });

  it("hands over a list that is still on its way, however long the layout took", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let answer!: (list: unknown) => void;
    api.list.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    startLayoutReads(ME, "team");
    vi.setSystemTime(Date.now() + 60_000);
    const request = takeStartOrgList(ME);
    answer(orgs(team));
    expect((await request)?.data.data).toEqual([team]);
  });

  it("reads nothing when the layout already asked for its own list", () => {
    expect(takeStartOrgList(ME)).toBeNull();
    startLayoutReads(ME, "team");
    expect(api.list).not.toHaveBeenCalled();
    expect(api.get_config_full).not.toHaveBeenCalled();
    expect(takeStartOrgList(ME)).toBeNull();
  });

  it("passes a failed list on to the layout, which handles it", async () => {
    const refused = { response: { status: 403 } };
    api.list.mockRejectedValue(refused);
    startLayoutReads(ME);
    await flushPromises();
    await expect(takeStartOrgList(ME)).rejects.toBe(refused);
    expect(api.get_organization_settings).not.toHaveBeenCalled();
  });
});
