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

import { describe, it, expect, vi, beforeEach } from "vitest";
import { gt } from "@/types/i18n";

vi.mock("@/services/settings", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      getSetting: vi.fn(),
      listSettings: vi.fn(),
      setOrgSetting: vi.fn(),
      deleteOrgSetting: vi.fn(),
    },
  });
});
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: vi.fn() }));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

import settings from "@/services/settings";
import analytics from "@/services/product_analytics";
import { toast } from "@/lib/feedback/Toast/useToast";
import { useHomeDashboard } from "@/composables/useHomeDashboard";
import { queryClient } from "@/composables/query/queryClient";
import { settingKeys } from "@/services/settings.querykeys";

const D = { dashboardId: "abc", folderId: "default", label: "Payments" };
const B = { dashboardId: "xyz", folderId: "f2", label: "Checkout" };
const C = { dashboardId: "c", folderId: "default", label: "Errors" };
// Its id stays hidden for the rest of this file once an unpin of it is refused.
const G = { dashboardId: "gone", folderId: "default", label: "Deleted" };

const deferred = () => {
  let resolve: (v: unknown) => void = () => {};
  const promise = new Promise((r) => (resolve = r));
  return { promise, resolve };
};

// A test changes these between a read and a save to play another admin, or an older bundle.
let stored: unknown;
let legacy: unknown;
const uiSettings = (list: unknown, single: unknown) => ({
  data: {
    ...(list === undefined ? {} : { home_dashboards: { setting_value: list } }),
    ...(single === undefined ? {} : { home_dashboard: { setting_value: single } }),
  },
});
const serve = (list?: unknown, single?: unknown) => {
  stored = list;
  legacy = single;
  vi.mocked(settings.listSettings).mockImplementation(
    async () => uiSettings(stored, legacy) as never,
  );
  vi.mocked(settings.setOrgSetting).mockImplementation(async (_org, key, value) => {
    if (key === "home_dashboards") stored = value;
    else legacy = value;
    return {} as never;
  });
};
const cachedPins = (org: string) =>
  queryClient.getQueryData<any>(settingKeys.category(org, "ui"))?.home_dashboards?.setting_value;
const tenPins = () =>
  Array.from({ length: 10 }, (_, i) => ({
    dashboardId: `d${i}`,
    folderId: "default",
    label: `D${i}`,
  }));

describe("useHomeDashboard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
    useHomeDashboard(gt).homeDashboards.value = []; // reset shared state
    serve();
  });

  describe("load", () => {
    it("reads the org's pin list in order, in the one request for its ui settings", async () => {
      serve([D, B]);
      const { load, homeDashboards } = useHomeDashboard(gt);
      await load("org1");
      expect(settings.listSettings).toHaveBeenCalledTimes(1);
      expect(settings.listSettings).toHaveBeenCalledWith("org1", undefined, "ui");
      expect(settings.getSetting).not.toHaveBeenCalled();
      expect(homeDashboards.value).toEqual([D, B]);
    });

    it("reads the pin an older version saved as a one-item list while no list exists", async () => {
      serve(undefined, D);
      const { load, homeDashboards } = useHomeDashboard(gt);
      await load("org1");
      expect(homeDashboards.value).toEqual([D]);
    });

    it.each([
      ["empty", []],
      ["holding other pins", [B]],
    ])("ignores the older pin once a list exists, %s", async (_case, list) => {
      serve(list, D);
      const { load, homeDashboards } = useHomeDashboard(gt);
      await load("org1");
      expect(homeDashboards.value).toEqual(list);
    });

    it("reads no pins when nothing is set", async () => {
      const { load, homeDashboards } = useHomeDashboard(gt);
      await load("org1");
      expect(homeDashboards.value).toEqual([]);
    });

    it("shows a dashboard listed twice once", async () => {
      serve([D, B, { ...D, label: "Again" }]);
      const { load, homeDashboards } = useHomeDashboard(gt);
      await load("org1");
      expect(homeDashboards.value).toEqual([D, B]);
    });

    it("a forced load that fails keeps the pins", async () => {
      const { load, homeDashboards } = useHomeDashboard(gt);
      homeDashboards.value = [D];
      vi.mocked(settings.listSettings).mockRejectedValue({ response: { status: 500 } });
      await load("org1", true);
      expect(homeDashboards.value).toEqual([D]);
    });
  });

  describe("pinHomeDashboard", () => {
    it("pinning a second dashboard keeps the first, and saves both in pin order", async () => {
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      await hd.pinHomeDashboard("org1", D);
      await hd.pinHomeDashboard("org1", B);
      expect(hd.isHome("abc")).toBe(true);
      expect(hd.isHome("xyz")).toBe(true);
      expect(stored).toEqual([D, B]);
      expect(settings.setOrgSetting).toHaveBeenLastCalledWith(
        "org1",
        "home_dashboards",
        [D, B],
        "ui",
        undefined,
        undefined,
      );
      expect(analytics.track).toHaveBeenCalledWith("home_dashboard_pinned");
    });

    it("shows the pin before the save answers", async () => {
      const { pinHomeDashboard, homeDashboards } = useHomeDashboard(gt);
      const p = pinHomeDashboard("org1", D);
      expect(homeDashboards.value).toEqual([D]);
      await p;
    });

    it("keeps the pin an older version saved, and never writes or deletes its key", async () => {
      serve(undefined, D);
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      await hd.pinHomeDashboard("org1", B);
      expect(stored).toEqual([D, B]);
      expect(legacy).toEqual(D);
      expect(hd.homeDashboards.value).toEqual([D, B]);
      expect(settings.deleteOrgSetting).not.toHaveBeenCalled();
    });

    it("adds to the list on the server, so a pin another admin added meanwhile survives", async () => {
      serve([D]);
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      stored = [D, C];
      await hd.pinHomeDashboard("org1", B);
      expect(stored).toEqual([D, C, B]);
      expect(hd.homeDashboards.value).toEqual([D, C, B]);
    });

    it("two quick pins both land", async () => {
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      await Promise.all([hd.pinHomeDashboard("org1", D), hd.pinHomeDashboard("org1", B)]);
      expect(stored).toEqual([D, B]);
      expect(hd.homeDashboards.value).toEqual([D, B]);
    });

    it("a queued pin builds on the list the pin before it saved, which another node may not serve yet", async () => {
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      vi.mocked(settings.listSettings).mockResolvedValue(uiSettings(undefined, undefined) as never);
      await Promise.all([hd.pinHomeDashboard("org1", D), hd.pinHomeDashboard("org1", B)]);
      expect(stored).toEqual([D, B]);
      expect(hd.homeDashboards.value).toEqual([D, B]);
      expect(settings.listSettings).toHaveBeenCalledTimes(2); // the load and the first pin
    });

    it("drops only its own pin and toasts when the save fails", async () => {
      serve([C]);
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      vi.mocked(settings.setOrgSetting).mockRejectedValueOnce({ response: { status: 500 } });
      await hd.pinHomeDashboard("org1", D);
      expect(hd.homeDashboards.value).toEqual([C]);
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
      expect(analytics.track).not.toHaveBeenCalled();
    });

    it("shows a permission message on 403", async () => {
      const { pinHomeDashboard, homeDashboards } = useHomeDashboard(gt);
      vi.mocked(settings.setOrgSetting).mockRejectedValueOnce({ response: { status: 403 } });
      await pinHomeDashboard("org1", D);
      expect(homeDashboards.value).toEqual([]);
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({
          variant: "error",
          message: expect.stringMatching(/permission/i),
        }),
      );
    });

    it("never saves a list it could not read", async () => {
      const { pinHomeDashboard } = useHomeDashboard(gt);
      vi.mocked(settings.listSettings).mockRejectedValueOnce({ response: { status: 403 } });
      await pinHomeDashboard("org1", D);
      expect(settings.setOrgSetting).not.toHaveBeenCalled();
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    });

    it("refuses a pin past the limit with a toast and no request", async () => {
      const { pinHomeDashboard, homeDashboards } = useHomeDashboard(gt);
      homeDashboards.value = tenPins();
      await pinHomeDashboard("org1", D);
      expect(homeDashboards.value).toEqual(tenPins());
      expect(settings.listSettings).not.toHaveBeenCalled();
      expect(settings.setOrgSetting).not.toHaveBeenCalled();
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("10") }),
      );
    });

    it("refuses a pin when the saved list is full, though this tab shows fewer", async () => {
      serve(tenPins().slice(0, 9));
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      stored = tenPins();
      await hd.pinHomeDashboard("org1", D);
      expect(settings.setOrgSetting).not.toHaveBeenCalled();
      expect(stored).toEqual(tenPins());
      expect(hd.isHome("abc")).toBe(false);
      expect(toast).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("10") }),
      );
      expect(analytics.track).not.toHaveBeenCalled();
    });

    it("no-ops (no API call, no ref change) when org is falsy", async () => {
      const { pinHomeDashboard, homeDashboards } = useHomeDashboard(gt);
      await pinHomeDashboard("", D);
      expect(settings.setOrgSetting).not.toHaveBeenCalled();
      expect(homeDashboards.value).toEqual([]); // no optimistic flash
    });
  });

  describe("unpinHomeDashboard", () => {
    it("removes only that dashboard, at once, and saves the rest", async () => {
      serve([D, B]);
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      const p = hd.unpinHomeDashboard("org1", "abc");
      expect(hd.homeDashboards.value).toEqual([B]); // optimistic
      await p;
      expect(stored).toEqual([B]);
      expect(settings.deleteOrgSetting).not.toHaveBeenCalled();
    });

    it("puts the pin back in its place and toasts when the save fails", async () => {
      serve([D, B]);
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      vi.mocked(settings.setOrgSetting).mockRejectedValueOnce({ response: { status: 500 } });
      await hd.unpinHomeDashboard("org1", "abc");
      expect(hd.homeDashboards.value).toEqual([D, B]);
      expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    });

    it("unpinning a pin the server already dropped saves nothing and shows no error", async () => {
      serve([D, B]);
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      stored = [B];
      await hd.unpinHomeDashboard("org1", "abc");
      expect(settings.setOrgSetting).not.toHaveBeenCalled();
      expect(hd.homeDashboards.value).toEqual([B]);
      expect(toast).not.toHaveBeenCalled();
    });

    it("no-ops when org is falsy", async () => {
      const { unpinHomeDashboard, homeDashboards } = useHomeDashboard(gt);
      homeDashboards.value = [D];
      await unpinHomeDashboard("", "abc");
      expect(settings.setOrgSetting).not.toHaveBeenCalled();
      expect(homeDashboards.value).toEqual([D]);
    });
  });

  it("isHome reflects every pin", () => {
    const { isHome, homeDashboards } = useHomeDashboard(gt);
    homeDashboards.value = [D, B];
    expect(isHome("abc")).toBe(true);
    expect(isHome("xyz")).toBe(true);
    expect(isHome("other")).toBe(false);
  });

  describe("upkeep after a delete or move", () => {
    it("drops only the deleted dashboards' pins, without a toast", async () => {
      serve([D, B, C]);
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      await hd.forgetHomeDashboards("org1", ["abc", "c", "not-pinned"]);
      expect(stored).toEqual([B]);
      expect(hd.homeDashboards.value).toEqual([B]);
      expect(toast).not.toHaveBeenCalled();
    });

    it("keeps the deleted pins off screen when the save is refused", async () => {
      serve([G, B]);
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      vi.mocked(settings.setOrgSetting).mockRejectedValueOnce({ response: { status: 403 } });
      await hd.forgetHomeDashboards("org1", ["gone"]);
      expect(hd.homeDashboards.value).toEqual([B]);
      expect(settings.setOrgSetting).toHaveBeenCalledWith(
        "org1",
        "home_dashboards",
        [B],
        "ui",
        undefined,
        { silentForbidden: true },
      );
      expect(toast).not.toHaveBeenCalled();
    });

    it("a deleted dashboard's pin stays off screen on later reads, though its removal could not be saved", async () => {
      serve([G, B]);
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      vi.mocked(settings.setOrgSetting).mockRejectedValue({ response: { status: 403 } });
      await hd.forgetHomeDashboards("org1", ["gone"]);
      await hd.load("org1", true);
      expect(stored).toEqual([G, B]);
      expect(hd.homeDashboards.value).toEqual([B]);
      expect(hd.isHome("gone")).toBe(false);
    });

    it("pinning a deleted dashboard's id again shows it, though its earlier removal could not be saved", async () => {
      // Its own id, because a refused unpin hides that id for the rest of this file.
      const R = { dashboardId: "restored", folderId: "default", label: "Restored" };
      serve([R, B]);
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      vi.mocked(settings.setOrgSetting).mockRejectedValueOnce({ response: { status: 403 } });
      await hd.forgetHomeDashboards("org1", ["restored"]);
      expect(hd.homeDashboards.value).toEqual([B]);

      await hd.pinHomeDashboard("org1", R);

      expect(stored).toEqual([R, B]);
      expect(hd.homeDashboards.value).toEqual([R, B]);
      expect(hd.isHome("restored")).toBe(true);
    });

    it("saves nothing when none of the deleted dashboards is pinned", async () => {
      serve([D]);
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      await hd.forgetHomeDashboards("org1", ["other"]);
      expect(settings.setOrgSetting).not.toHaveBeenCalled();
    });

    it("drops the pin of a deleted dashboard that only the saved list holds", async () => {
      serve([D]);
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      stored = [D, B];
      await hd.forgetHomeDashboards("org1", ["xyz"]);
      expect(stored).toEqual([D]);
      expect(hd.homeDashboards.value).toEqual([D]);
    });

    it("points only the moved pins at their new folder", async () => {
      serve([D, B]);
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      await hd.moveHomeDashboards("org1", ["abc", "not-pinned"], "f9");
      expect(stored).toEqual([{ ...D, folderId: "f9" }, B]);
      expect(hd.homeDashboards.value).toEqual([{ ...D, folderId: "f9" }, B]);
    });

    it("moves a pin that only the saved list holds", async () => {
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      stored = [B];
      await hd.moveHomeDashboards("org1", ["xyz"], "f9");
      expect(stored).toEqual([{ ...B, folderId: "f9" }]);
      expect(hd.homeDashboards.value).toEqual([{ ...B, folderId: "f9" }]);
    });
  });

  describe("updateLabel", () => {
    it("renames only that pin and persists it quietly", async () => {
      serve([D, B]);
      const hd = useHomeDashboard(gt);
      await hd.load("org1");
      hd.updateLabel("org1", "abc", "Renamed");
      expect(hd.homeDashboards.value[0].label).toBe("Renamed");
      await vi.waitFor(() => expect(stored).toEqual([{ ...D, label: "Renamed" }, B]));
      // Background sync the user never asked for, so its 403 must not reach the access boundary.
      expect(settings.setOrgSetting).toHaveBeenCalledWith(
        "org1",
        "home_dashboards",
        [{ ...D, label: "Renamed" }, B],
        "ui",
        undefined,
        { silentForbidden: true },
      );
    });

    it("does nothing when the label is unchanged", () => {
      const { updateLabel, homeDashboards } = useHomeDashboard(gt);
      homeDashboards.value = [{ ...D }];
      updateLabel("org1", "abc", D.label);
      expect(settings.setOrgSetting).not.toHaveBeenCalled();
    });
  });

  describe("per-org scoping", () => {
    it("an org switch drops the previous org's pins before the new one loads", async () => {
      const { load, homeDashboards, isLoadedFor } = useHomeDashboard(gt);
      serve([D]);
      await load("switch-a");
      expect(homeDashboards.value).toEqual([D]);
      expect(isLoadedFor("switch-a")).toBe(true);

      const b = deferred();
      vi.mocked(settings.listSettings).mockReturnValueOnce(b.promise as never);
      const pending = load("switch-b");
      expect(homeDashboards.value).toEqual([]);
      expect(isLoadedFor("switch-b")).toBe(false);
      b.resolve({ data: {} });
      await pending;
      expect(isLoadedFor("switch-b")).toBe(true);
    });

    it("a pin saved while the boot read is pending survives that read's late answer", async () => {
      const { load, pinHomeDashboard, homeDashboards } = useHomeDashboard(gt);
      const read = deferred();
      vi.mocked(settings.listSettings).mockReturnValueOnce(read.promise as never);
      const loading = load("pin-race");
      await pinHomeDashboard("pin-race", D);
      read.resolve({ data: {} });
      await loading;
      expect(homeDashboards.value).toEqual([D]);
      expect(cachedPins("pin-race")).toEqual([D]);
    });

    it("a read answered while a pin change is unsaved does not undo it", async () => {
      const hd = useHomeDashboard(gt);
      serve([D]);
      await hd.load("unsaved");
      const save = deferred();
      vi.mocked(settings.setOrgSetting).mockImplementationOnce(async (_o, _k, value) => {
        await save.promise;
        stored = value;
        return {} as never;
      });
      const moving = hd.moveHomeDashboards("unsaved", ["abc"], "f9");
      await hd.load("unsaved", true);
      expect(hd.homeDashboards.value).toEqual([{ ...D, folderId: "f9" }]);
      save.resolve(undefined);
      await moving;
      expect(hd.homeDashboards.value).toEqual([{ ...D, folderId: "f9" }]);
    });

    it("a read sent before a save lands but answered after it changes neither the screen nor the cache", async () => {
      const hd = useHomeDashboard(gt);
      serve([D, B]);
      await hd.load("late-read");
      const save = deferred();
      vi.mocked(settings.setOrgSetting).mockImplementationOnce(async (_o, _k, value) => {
        await save.promise;
        stored = value;
        return {} as never;
      });
      const unpinning = hd.unpinHomeDashboard("late-read", "abc");
      await vi.waitFor(() => expect(settings.setOrgSetting).toHaveBeenCalled());
      const read = deferred();
      vi.mocked(settings.listSettings).mockReturnValueOnce(read.promise as never);
      const loading = hd.load("late-read", true);
      save.resolve(undefined);
      await unpinning;
      read.resolve(uiSettings([D, B], undefined));
      await loading;
      expect(hd.homeDashboards.value).toEqual([B]);
      expect(cachedPins("late-read")).toEqual([B]);
    });

    it("a save still running for the previous org does not hold back the new org's pins", async () => {
      const hd = useHomeDashboard(gt);
      serve([D]);
      await hd.load("switch-from");
      const save = deferred();
      vi.mocked(settings.setOrgSetting).mockImplementationOnce(async (_o, _k, value) => {
        await save.promise;
        stored = value;
        return {} as never;
      });
      hd.updateLabel("switch-from", "abc", "Renamed");
      await vi.waitFor(() => expect(settings.setOrgSetting).toHaveBeenCalled());
      vi.mocked(settings.listSettings).mockResolvedValueOnce(uiSettings([B], undefined) as never);
      await hd.load("switch-to");
      expect(hd.homeDashboards.value).toEqual([B]);
      save.resolve(undefined);
      await vi.waitFor(() => expect(stored).toEqual([{ ...D, label: "Renamed" }]));
      expect(hd.homeDashboards.value).toEqual([B]);
      expect(hd.isLoadedFor("switch-to")).toBe(true);
    });

    it("a save for the previous org that settles during the new org's read keeps that read", async () => {
      const hd = useHomeDashboard(gt);
      serve([D]);
      await hd.load("settle-from");
      const save = deferred();
      vi.mocked(settings.setOrgSetting).mockImplementationOnce(async (_o, _k, value) => {
        await save.promise;
        stored = value;
        return {} as never;
      });
      hd.updateLabel("settle-from", "abc", "Renamed");
      await vi.waitFor(() => expect(settings.setOrgSetting).toHaveBeenCalled());
      const read = deferred();
      vi.mocked(settings.listSettings).mockImplementationOnce(() => read.promise as never);
      const loading = hd.load("settle-to");
      save.resolve(undefined);
      await vi.waitFor(() => expect(stored).toEqual([{ ...D, label: "Renamed" }]));
      read.resolve(uiSettings([B], undefined));
      await loading;
      expect(hd.homeDashboards.value).toEqual([B]);
    });

    it("a late answer for an earlier org never lands on the current one", async () => {
      const { load, homeDashboards, isLoadedFor } = useHomeDashboard(gt);
      const a = deferred();
      vi.mocked(settings.listSettings).mockReturnValueOnce(a.promise as never);
      const first = load("late-a");
      vi.mocked(settings.listSettings).mockResolvedValueOnce({ data: {} } as never);
      await load("late-b");
      a.resolve(uiSettings([D], undefined));
      await first;
      expect(homeDashboards.value).toEqual([]);
      expect(isLoadedFor("late-a")).toBe(false);
      expect(isLoadedFor("late-b")).toBe(true);
    });
  });
});
