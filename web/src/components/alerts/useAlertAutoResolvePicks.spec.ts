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
import { defineComponent, reactive } from "vue";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { autoresolveRefusal, autoresolveSummary } from "@/test/unit/helpers/alertAutoResolve";
import { queryClient } from "@/composables/query/queryClient";
import config from "@/aws-exports";

vi.mock("@/aws-exports", async (importOriginal) => {
  const actual = (await importOriginal<{ default: Record<string, unknown> }>()).default;
  return { default: { ...actual, isEnterprise: "true", isCloud: "false" } };
});
vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { getSummary: vi.fn() } });
});
const toast = vi.hoisted(() => vi.fn());
vi.mock("@/lib/feedback/Toast/useToast", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/feedback/Toast/useToast")>()),
  toast,
}));

import autoresolve, { type AutoResolveSaved } from "@/services/autoresolve";
import { autoresolveSaved, autoresolveSavedTrigger } from "@/test/unit/fixtures/autoresolveSaved";
import {
  useAlertAutoResolvePicks,
  type AlertAutoResolvePickTarget,
  type AlertAutoResolvePicks,
} from "./useAlertAutoResolvePicks";

const service = vi.mocked(autoresolve);
const zoConfig = store.state.zoConfig;

const ALERT = "a-5xx";
// RESTART starts from the alert when it fires; SCALE and DRAIN start from nothing yet.
const RESTART = autoresolveSaved({ triggers: [autoresolveSavedTrigger({ id: "t-here" })] });
const SCALE = autoresolveSaved({ id: "s-scale", name: "Scale checkout workers" });
const DRAIN = autoresolveSaved({ id: "s-drain", name: "Drain the queue" });
// Only suggested on this alert's incidents: not a pick of the Destinations field.
const SUGGESTED = autoresolveSaved({
  id: "s-suggested",
  name: "Suggested fix",
  triggers: [autoresolveSavedTrigger({ id: "t-inc", kind: "incident" })],
});
// Runs through an MCP the person may not change through.
const FOREIGN = autoresolveSaved({
  id: "s-foreign",
  name: "Foreign fix",
  connections: [{ id: "c9", name: "Payments" }],
});

let saved: AutoResolveSaved[] = [];
let picks: AlertAutoResolvePicks;
let target: AlertAutoResolvePickTarget;
let wrapper: VueWrapper | undefined;

const mountPicks = async (alert: Partial<AlertAutoResolvePickTarget> = {}) => {
  target = reactive({ id: ALERT, createsIncident: false, isRealTime: "false", ...alert });
  const Harness = defineComponent({
    setup() {
      picks = useAlertAutoResolvePicks(() => target);
      return () => null;
    },
  });
  wrapper = mount(Harness, { global: { plugins: [i18n, store], provide: { store } } });
  await flushPromises();
};

beforeEach(() => {
  store.state.zoConfig = { ...zoConfig, autoresolve_enabled: true };
  saved = [RESTART, SCALE, DRAIN, SUGGESTED, FOREIGN];
  service.getSummary.mockResolvedValue(axiosReply(autoresolveSummary()));
  service.listSaved.mockImplementation(async () => axiosReply({ autoresolve: saved }));
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = undefined;
  queryClient.clear();
  vi.resetAllMocks();
  store.state.zoConfig = zoConfig;
});

describe("useAlertAutoResolvePicks gate", () => {
  it("offers the group for a scheduled alert while AutoResolve is on", async () => {
    await mountPicks();
    expect(picks.shown).toBe(true);
  });

  it.each([["true"], ["anomaly"], ["composite"]])("hides it for a %s alert", async (type) => {
    await mountPicks({ isRealTime: type });
    expect(picks.shown).toBe(false);
    expect(picks.selected).toEqual([]);
  });

  it("hides it while AutoResolve is off", async () => {
    store.state.zoConfig = { ...zoConfig, autoresolve_enabled: false };
    await mountPicks();
    expect(picks.shown).toBe(false);
    expect(service.listSaved).not.toHaveBeenCalled();
  });

  it("hides it on a build without AutoResolve", async () => {
    config.isEnterprise = "false";
    try {
      await mountPicks();
      expect(picks.shown).toBe(false);
    } finally {
      config.isEnterprise = "true";
    }
  });
});

describe("useAlertAutoResolvePicks options and selection", () => {
  it("gives each option the saved AutoResolve's goal as its second line", async () => {
    await mountPicks();
    expect(picks.options[0]).toEqual({
      label: "Restart payments pods",
      value: "s1",
      detail: "Restart the payments pods that are crash-looping",
    });
  });

  it("offers what is linked and what the person may attach, and selects the firing links", async () => {
    await mountPicks();
    expect(picks.options.map((o) => [o.value, o.label])).toEqual([
      ["s1", "Restart payments pods"],
      ["s-scale", "Scale checkout workers"],
      ["s-drain", "Drain the queue"],
    ]);
    expect(picks.selected).toEqual(["s1"]);
  });

  it("selects nothing for an alert that is not saved yet", async () => {
    await mountPicks({ id: "" });
    expect(picks.selected).toEqual([]);
    expect(picks.options.map((o) => o.value)).toEqual(["s1", "s-scale", "s-drain", "s-suggested"]);
  });

  it("holds a pick as a diff over the links", async () => {
    await mountPicks();
    picks.pick(["s-scale"]);
    expect(picks.selected).toEqual(["s-scale"]);
    picks.pick(["s1", "s-scale", "s-drain"]);
    expect(picks.selected).toEqual(["s1", "s-scale", "s-drain"]);
  });

  it("shows a link made elsewhere, such as the AutoResolve section, through the shared list", async () => {
    await mountPicks();
    saved = [RESTART, { ...SCALE, triggers: [autoresolveSavedTrigger({ id: "t-new" })] }];
    await queryClient.invalidateQueries();
    await flushPromises();
    expect(picks.selected).toEqual(["s1", "s-scale"]);
  });

  it("keeps an alert that opens incidents to one pick: the new pick replaces the old", async () => {
    await mountPicks({ createsIncident: true });
    picks.pick(["s1", "s-scale"]);
    expect(picks.selected).toEqual(["s-scale"]);
    picks.pick(["s-scale", "s-drain"]);
    expect(picks.selected).toEqual(["s-drain"]);
  });

  it("keeps the latest pick only once the alert starts opening incidents", async () => {
    await mountPicks({ id: "" });
    picks.pick(["s-scale", "s-drain"]);
    target.createsIncident = true;
    expect(picks.selected).toEqual(["s-drain"]);

    service.addSavedTrigger.mockResolvedValue(axiosReply(DRAIN));
    await picks.apply("a-new", "default");
    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-drain", { alert_id: "a-new", kind: "alert" }],
    ]);
  });

  it("leaves the links an incident alert already holds when nothing new is picked", async () => {
    saved = [RESTART, { ...SCALE, triggers: [autoresolveSavedTrigger({ id: "t-scale" })] }];
    await mountPicks({ createsIncident: true });
    expect(picks.selected).toEqual(["s1", "s-scale"]);
    picks.pick(["s1", "s-scale"]);
    expect(picks.selected).toEqual(["s1", "s-scale"]);
  });

  it("lets an alert that opens no incidents start several", async () => {
    await mountPicks();
    picks.pick(["s1", "s-scale"]);
    expect(picks.selected).toEqual(["s1", "s-scale"]);
  });
});

describe("useAlertAutoResolvePicks pending picks", () => {
  it("has nothing pending until the person picks", async () => {
    await mountPicks();
    expect(picks.pending).toEqual({ added: [], removed: [] });
    expect(picks.changed).toBe(false);
    expect(picks.change).toBeNull();
  });

  it("names the picks as one unsaved change, before and after", async () => {
    await mountPicks();
    picks.pick(["s-scale"]);
    expect(picks.pending).toEqual({ added: ["s-scale"], removed: ["s1"] });
    expect(picks.change).toEqual({
      path: "autoresolves",
      before: ["Restart payments pods"],
      after: ["Scale checkout workers"],
    });
  });

  it("is unchanged again when the picks come back to the links", async () => {
    await mountPicks();
    picks.pick([]);
    picks.pick(["s1"]);
    expect(picks.changed).toBe(false);
  });

  it("drops the pending picks on discard and puts them back on restore", async () => {
    await mountPicks();
    picks.pick(["s-scale"]);
    const pending = { ...picks.pending };
    picks.discard();
    expect(picks.selected).toEqual(["s1"]);
    expect(picks.changed).toBe(false);
    picks.restore(pending);
    expect(picks.selected).toEqual(["s-scale"]);
  });
});

// What a save does: unlinks, then the alert save request, then links.
const save = async (alertId: string, org: string) =>
  picks.apply(alertId, org, await picks.unlinkDropped(alertId, org));

describe("useAlertAutoResolvePicks writes", () => {
  beforeEach(() => {
    service.addSavedTrigger.mockImplementation(async (_org, id) =>
      axiosReply(saved.find((s) => s.id === id)!),
    );
    service.removeSavedTrigger.mockImplementation(async (_org, id) =>
      axiosReply(saved.find((s) => s.id === id)!),
    );
  });

  it("writes the links and unlinks to the org the alert was saved in", async () => {
    await mountPicks();
    picks.pick(["s-scale"]);
    await save(ALERT, "org-b");

    expect(service.removeSavedTrigger.mock.calls).toEqual([["org-b", "s1", "t-here"]]);
    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["org-b", "s-scale", { alert_id: ALERT, kind: "alert" }],
    ]);
  });

  it("never rejects when something outside the link calls throws, and toasts once more", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await mountPicks();
    picks.pick(["s1", "s-scale"]);
    service.addSavedTrigger.mockRejectedValue(new Error("refused"));
    toast.mockImplementationOnce(() => {
      throw new Error("toast failed");
    });
    await expect(picks.apply(ALERT, "default")).resolves.toBeUndefined();
    expect(error).toHaveBeenCalled();
    expect(toast).toHaveBeenCalledTimes(2);
  });

  it("never rejects an unlink when something outside the unlink calls throws", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await mountPicks();
    picks.pick([]);
    service.removeSavedTrigger.mockRejectedValue(new Error("refused"));
    toast.mockImplementationOnce(() => {
      throw new Error("toast failed");
    });
    await expect(picks.unlinkDropped(ALERT, "default")).resolves.toEqual([]);
    expect(error).toHaveBeenCalled();
    expect(toast.mock.calls[1][0]).toMatchObject({
      title: "Restart payments pods was not removed from this alert",
    });
  });

  it("unlinks the dropped ones before the alert save and links the new ones only after it", async () => {
    await mountPicks();
    picks.pick(["s-scale", "s-drain"]);
    expect(await picks.unlinkDropped(ALERT, "default")).toEqual(["s1"]);
    expect(service.removeSavedTrigger.mock.calls).toEqual([["default", "s1", "t-here"]]);
    expect(service.addSavedTrigger).not.toHaveBeenCalled();

    await picks.apply(ALERT, "default", ["s1"]);
    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-scale", { alert_id: ALERT, kind: "alert" }],
      ["default", "s-drain", { alert_id: ALERT, kind: "alert" }],
    ]);
    expect(service.removeSavedTrigger).toHaveBeenCalledTimes(1);
    expect(toast).not.toHaveBeenCalled();
  });

  it("frees an alert turned to open incidents from its second AutoResolve before it saves", async () => {
    saved = [RESTART, { ...SCALE, triggers: [autoresolveSavedTrigger({ id: "t-scale" })] }];
    await mountPicks();
    target.createsIncident = true;
    picks.pick(["s1"]);
    expect(picks.selected).toEqual(["s1"]);

    expect(await picks.unlinkDropped(ALERT, "default")).toEqual(["s-scale"]);
    expect(service.removeSavedTrigger.mock.calls).toEqual([["default", "s-scale", "t-scale"]]);
  });

  it("leaves the unlinked ones unlinked when the alert save then fails", async () => {
    await mountPicks();
    picks.pick(["s-scale"]);
    await picks.unlinkDropped(ALERT, "default");
    saved = [autoresolveSaved(), SCALE, DRAIN];
    await queryClient.invalidateQueries();
    await flushPromises();

    expect(picks.selected).toEqual(["s-scale"]);
    await picks.unlinkDropped(ALERT, "default");
    expect(service.removeSavedTrigger).toHaveBeenCalledTimes(1);
    expect(service.addSavedTrigger).not.toHaveBeenCalled();
  });

  it("keeps a refused unlink picked for removal, so the next save tries it again", async () => {
    service.removeSavedTrigger.mockRejectedValueOnce(autoresolveRefusal(409, "It changed."));
    await mountPicks();
    picks.pick([]);
    expect(await picks.unlinkDropped(ALERT, "default")).toEqual([]);
    expect(picks.selected).toEqual([]);
    expect(await picks.unlinkDropped(ALERT, "default")).toEqual(["s1"]);
    expect(service.removeSavedTrigger).toHaveBeenCalledTimes(2);
  });

  it("links the picks of a new alert under the id its save returned", async () => {
    await mountPicks({ id: "" });
    picks.pick(["s-scale"]);
    await picks.apply("a-new", "default");
    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-scale", { alert_id: "a-new", kind: "alert" }],
    ]);
    expect(service.removeSavedTrigger).not.toHaveBeenCalled();
  });

  it("writes nothing when nothing changed", async () => {
    await mountPicks();
    await save(ALERT, "default");
    expect(service.addSavedTrigger).not.toHaveBeenCalled();
    expect(service.removeSavedTrigger).not.toHaveBeenCalled();
  });

  it("names a refused link and says why, and still writes the others", async () => {
    service.addSavedTrigger.mockRejectedValueOnce(
      autoresolveRefusal(403, "You cannot update this alert."),
    );
    await mountPicks();
    picks.pick(["s1", "s-scale", "s-drain"]);
    await save(ALERT, "default");

    expect(service.addSavedTrigger).toHaveBeenCalledTimes(2);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0][0]).toMatchObject({
      variant: "error",
      title: "Scale checkout workers was not attached to this alert",
      message: "You cannot update this alert.",
      timeout: 0,
    });
  });

  it("names a refused unlink", async () => {
    service.removeSavedTrigger.mockRejectedValueOnce(autoresolveRefusal(409, "It changed."));
    await mountPicks();
    picks.pick([]);
    await save(ALERT, "default");
    expect(toast.mock.calls[0][0]).toMatchObject({
      title: "Restart payments pods was not removed from this alert",
      message: "It changed.",
    });
  });

  it("puts back the replaced one when an incident alert's replacement is refused", async () => {
    service.addSavedTrigger.mockRejectedValueOnce(
      autoresolveRefusal(409, "This alert already starts another AutoResolve."),
    );
    await mountPicks({ createsIncident: true });
    picks.pick(["s1", "s-scale"]);
    await save(ALERT, "default");

    expect(service.removeSavedTrigger.mock.calls).toEqual([["default", "s1", "t-here"]]);
    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-scale", { alert_id: ALERT, kind: "alert" }],
      ["default", "s1", { alert_id: ALERT, kind: "alert" }],
    ]);
    expect(toast).toHaveBeenCalledTimes(1);
  });
});
