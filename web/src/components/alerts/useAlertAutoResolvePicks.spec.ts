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
import { autoresolveKeys } from "@/services/autoresolve.querykeys";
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
// Only suggested on this alert's incidents, so it does not start when the alert fires.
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

// What a save does: the plan, then the alert save request, then the plan's writes.
const save = async (alertId: string, org: string) =>
  picks.apply(alertId, org, await picks.prepare(alertId, org));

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
      ["s-suggested", "Suggested fix"],
    ]);
    expect(picks.selected).toEqual(["s1"]);
  });

  it("offers one only suggested on this alert's incidents, and links it to start on firing", async () => {
    service.addSavedTrigger.mockResolvedValue(axiosReply(SUGGESTED));
    await mountPicks();
    picks.pick(["s1", "s-suggested"]);
    expect(picks.selected).toEqual(["s1", "s-suggested"]);
    await picks.apply(ALERT, "default", await picks.prepare(ALERT, "default"));
    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-suggested", { alert_id: ALERT, kind: "alert" }],
    ]);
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
    await picks.apply("a-new", "default", await picks.prepare("", "default"));
    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-drain", { alert_id: "a-new", kind: "alert" }],
    ]);
  });

  it("moves the runners a pending pick replaces out when the alert starts opening incidents", async () => {
    await mountPicks();
    picks.pick(["s1", "s-scale"]);
    target.createsIncident = true;
    expect(picks.selected).toEqual(["s-scale"]);
    expect(picks.pending).toEqual({
      adds: [{ id: "s-scale", displaces: [{ id: "s1", triggerId: "t-here" }] }],
      removes: [],
    });
  });

  it("puts the replaced runner back when the new pick is unpicked, so a save writes nothing", async () => {
    await mountPicks({ createsIncident: true });
    picks.pick(["s1", "s-scale"]);
    expect(picks.selected).toEqual(["s-scale"]);
    picks.pick([]);
    expect(picks.selected).toEqual(["s1"]);
    expect(picks.changed).toBe(false);

    await save(ALERT, "default");
    expect(service.listSaved).toHaveBeenCalledTimes(1);
    expect(service.addSavedTrigger).not.toHaveBeenCalled();
    expect(service.removeSavedTrigger).not.toHaveBeenCalled();
  });

  it("cancels the replacement when the replaced runner is picked again", async () => {
    await mountPicks({ createsIncident: true });
    picks.pick(["s1", "s-scale"]);
    picks.pick(["s-scale", "s1"]);
    expect(picks.selected).toEqual(["s1"]);
    expect(picks.changed).toBe(false);
  });

  it("puts the replaced runners back when the alert stops opening incidents", async () => {
    service.addSavedTrigger.mockResolvedValue(axiosReply(SCALE));
    await mountPicks({ createsIncident: true });
    picks.pick(["s1", "s-scale"]);
    target.createsIncident = false;
    expect(picks.selected).toEqual(["s1", "s-scale"]);

    await save(ALERT, "default");
    expect(service.removeSavedTrigger).not.toHaveBeenCalled();
    expect(service.addSavedTrigger.mock.calls.map((call) => call[1])).toEqual(["s-scale"]);
  });

  it("re-picking a paused link only cancels its removal and never replaces the runner", async () => {
    saved = [
      RESTART,
      { ...SCALE, triggers: [autoresolveSavedTrigger({ id: "t-scale", enabled: false })] },
    ];
    await mountPicks({ createsIncident: true });
    picks.pick(["s1"]);
    expect(picks.selected).toEqual(["s1"]);
    picks.pick(["s1", "s-scale"]);
    expect(picks.selected).toEqual(["s1", "s-scale"]);
    expect(picks.pending).toEqual({ adds: [], removes: [] });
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

describe("useAlertAutoResolvePicks reaching", () => {
  it("shows a paused link as picked but does not count it as reaching anyone", async () => {
    saved = [{ ...SCALE, triggers: [autoresolveSavedTrigger({ id: "t-scale", enabled: false })] }];
    await mountPicks();
    expect(picks.selected).toEqual(["s-scale"]);
    expect(picks.reaching).toEqual([]);
  });

  it("counts an enabled link and a pending add as reaching", async () => {
    await mountPicks();
    picks.pick(["s1", "s-scale"]);
    expect(picks.reaching).toEqual(["s1", "s-scale"]);
  });

  it("does not count an enabled link picked for removal", async () => {
    await mountPicks();
    picks.pick([]);
    expect(picks.reaching).toEqual([]);
  });
});

describe("useAlertAutoResolvePicks pending picks", () => {
  it("has nothing pending until the person picks", async () => {
    await mountPicks();
    expect(picks.pending).toEqual({ adds: [], removes: [] });
    expect(picks.changed).toBe(false);
    expect(picks.change).toBeNull();
  });

  it("names the picks as one unsaved change, before and after", async () => {
    await mountPicks();
    picks.pick(["s-scale"]);
    expect(picks.pending).toEqual({
      adds: [{ id: "s-scale", displaces: [] }],
      removes: [{ id: "s1", triggerId: "t-here" }],
    });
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

  it("keeps a draft restored while the list loads, and counts it as a change", async () => {
    let release: () => void = () => undefined;
    service.listSaved.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve(axiosReply({ autoresolve: saved }));
        }),
    );
    await mountPicks();
    const draft = {
      adds: [{ id: "s-scale", displaces: [] }],
      removes: [{ id: "s1", triggerId: "t-here" }],
    };
    picks.restore(draft);
    expect(picks.pending).toEqual(draft);
    expect(picks.changed).toBe(true);

    release();
    await flushPromises();
    expect(picks.selected).toEqual(["s-scale"]);
    expect(picks.changed).toBe(true);
  });

  it("does not count or keep picks already in the asked state once the list is loaded", async () => {
    await mountPicks();
    picks.restore({
      adds: [{ id: "s1", displaces: [] }],
      removes: [{ id: "s-scale", triggerId: "t-gone" }],
    });
    expect(picks.changed).toBe(false);
    expect(picks.pending).toEqual({ adds: [], removes: [] });
  });

  it("drops a pick from the draft and the change together once it is made elsewhere", async () => {
    await mountPicks();
    picks.pick(["s1", "s-scale"]);
    expect(picks.changed).toBe(true);
    saved = saved.map((s) =>
      s.id === "s-scale" ? { ...s, triggers: [autoresolveSavedTrigger({ id: "t-scale" })] } : s,
    );
    await queryClient.invalidateQueries();
    await flushPromises();
    expect(picks.pending).toEqual({ adds: [], removes: [] });
    expect(picks.changed).toBe(false);
  });

  it("does not count picks for a real-time alert", async () => {
    await mountPicks();
    picks.pick(["s-scale"]);
    target.isRealTime = "true";
    expect(picks.changed).toBe(false);
  });
});

describe("useAlertAutoResolvePicks writes", () => {
  // A server that keeps the links, so the list read after a write holds them.
  beforeEach(() => {
    service.addSavedTrigger.mockImplementation(async (_org, id, body) => {
      saved = saved.map((s) =>
        s.id === id
          ? {
              ...s,
              triggers: [...s.triggers, autoresolveSavedTrigger({ id: `t-${id}`, ...body })],
            }
          : s,
      );
      return axiosReply(saved.find((s) => s.id === id)!);
    });
    service.removeSavedTrigger.mockImplementation(async (_org, id, triggerId) => {
      saved = saved.map((s) =>
        s.id === id ? { ...s, triggers: s.triggers.filter((l) => l.id !== triggerId) } : s,
      );
      return axiosReply(saved.find((s) => s.id === id)!);
    });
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

  it("writes nothing before the alert save of an alert that opens no incidents", async () => {
    await mountPicks();
    picks.pick(["s-scale", "s-drain"]);
    const plan = await picks.prepare(ALERT, "default");
    expect(service.removeSavedTrigger).not.toHaveBeenCalled();
    expect(service.addSavedTrigger).not.toHaveBeenCalled();

    await picks.apply(ALERT, "default", plan);
    expect(service.removeSavedTrigger.mock.calls).toEqual([["default", "s1", "t-here"]]);
    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-scale", { alert_id: ALERT, kind: "alert" }],
      ["default", "s-drain", { alert_id: ALERT, kind: "alert" }],
    ]);
    expect(picks.selected).toEqual(["s-scale", "s-drain"]);
    expect(picks.changed).toBe(false);
    expect(toast).not.toHaveBeenCalled();
  });

  it.each([
    ["an incident alert with two running links", true, true, 1],
    ["an alert that opens no incidents", false, true, 0],
    ["an incident alert whose second link is paused", true, false, 0],
  ])("unlinks before the alert save only for %s", async (_name, incident, enabled, early) => {
    saved = [
      RESTART,
      { ...SCALE, triggers: [autoresolveSavedTrigger({ id: "t-scale", enabled })] },
    ];
    await mountPicks({ createsIncident: incident });
    picks.pick(["s1"]);
    const plan = await picks.prepare(ALERT, "default");
    expect(service.removeSavedTrigger).toHaveBeenCalledTimes(early);
    expect(plan.unlinked.map((entry) => entry.id)).toEqual(early ? ["s-scale"] : []);

    await picks.apply(ALERT, "default", plan);
    expect(service.removeSavedTrigger.mock.calls).toEqual([["default", "s-scale", "t-scale"]]);
  });

  it("writes nothing when the alert save of a single replacement then fails", async () => {
    await mountPicks({ createsIncident: true });
    picks.pick(["s1", "s-scale"]);
    await picks.prepare(ALERT, "default");
    picks.abort();

    expect(service.removeSavedTrigger).not.toHaveBeenCalled();
    expect(service.addSavedTrigger).not.toHaveBeenCalled();
    expect(picks.selected).toEqual(["s-scale"]);
    expect(picks.changed).toBe(true);
    expect(picks.saving).toBe(false);
  });

  it("no longer holds an unlink written before an alert save that then fails", async () => {
    saved = [RESTART, { ...SCALE, triggers: [autoresolveSavedTrigger({ id: "t-scale" })] }];
    await mountPicks({ createsIncident: true });
    picks.pick(["s1"]);
    await picks.prepare(ALERT, "default");
    picks.abort();

    expect(service.removeSavedTrigger.mock.calls).toEqual([["default", "s-scale", "t-scale"]]);
    expect(picks.pending).toEqual({ adds: [], removes: [] });
    expect(picks.selected).toEqual(["s1"]);
    expect(picks.changed).toBe(false);
  });

  it("keeps a link someone attached again while it was picked for removal, and says so", async () => {
    await mountPicks();
    picks.pick([]);
    saved = saved.map((s) =>
      s.id === "s1" ? { ...s, triggers: [autoresolveSavedTrigger({ id: "t-again" })] } : s,
    );
    await save(ALERT, "default");

    expect(service.removeSavedTrigger).not.toHaveBeenCalled();
    expect(toast.mock.calls.map((call) => [call[0].variant, call[0].message])).toEqual([
      [
        "warning",
        "Someone else attached Restart payments pods to this alert again, so it was kept",
      ],
    ]);
    expect(picks.selected).toEqual(["s1"]);
    expect(picks.pending).toEqual({ adds: [], removes: [] });
  });

  it("reads the list afresh at save rather than joining a fetch already in flight", async () => {
    await mountPicks();
    picks.pick([]);
    const before = saved;
    let release: () => void = () => undefined;
    service.listSaved.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(axiosReply({ autoresolve: before }));
        }),
    );
    const reads = service.listSaved.mock.calls.length;
    void queryClient.invalidateQueries();
    await vi.waitFor(() => expect(service.listSaved).toHaveBeenCalledTimes(reads + 1));
    saved = saved.map((s) =>
      s.id === "s1" ? { ...s, triggers: [autoresolveSavedTrigger({ id: "t-again" })] } : s,
    );
    const plan = await picks.prepare(ALERT, "default");
    release();
    await picks.apply(ALERT, "default", plan);
    await flushPromises();

    expect(service.removeSavedTrigger).not.toHaveBeenCalled();
    expect(picks.selected).toEqual(["s1"]);
  });

  it("does not show a deleted link as selected when the list cannot be read after the save", async () => {
    await mountPicks();
    picks.pick([]);
    const plan = await picks.prepare(ALERT, "default");
    service.listSaved.mockRejectedValue(autoresolveRefusal(400, "Try again."));
    await picks.apply(ALERT, "default", plan);
    await flushPromises();

    expect(service.removeSavedTrigger.mock.calls).toEqual([["default", "s1", "t-here"]]);
    expect(picks.selected).toEqual([]);
    expect(picks.changed).toBe(false);
  });

  it("never unlinks a link someone else added while the form was open", async () => {
    await mountPicks();
    picks.pick(["s1", "s-scale"]);
    saved = saved.map((s) =>
      s.id === "s-drain" ? { ...s, triggers: [autoresolveSavedTrigger({ id: "t-drain" })] } : s,
    );
    await queryClient.invalidateQueries();
    await flushPromises();
    expect(picks.selected).toEqual(["s1", "s-drain", "s-scale"]);

    await save(ALERT, "default");
    expect(service.removeSavedTrigger).not.toHaveBeenCalled();
    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-scale", { alert_id: ALERT, kind: "alert" }],
    ]);
  });

  it("never unlinks a link newer than a restored draft", async () => {
    await mountPicks();
    picks.restore({ adds: [{ id: "s-scale", displaces: [] }], removes: [] });
    saved = saved.map((s) =>
      s.id === "s-drain" ? { ...s, triggers: [autoresolveSavedTrigger({ id: "t-drain" })] } : s,
    );
    await save(ALERT, "default");
    expect(service.removeSavedTrigger).not.toHaveBeenCalled();
  });

  it("leaves a paused link out of a replacement and never links it again", async () => {
    saved = [
      RESTART,
      { ...SCALE, triggers: [autoresolveSavedTrigger({ id: "t-scale", enabled: false })] },
      DRAIN,
    ];
    service.addSavedTrigger.mockRejectedValueOnce(
      autoresolveRefusal(409, "This alert already starts another AutoResolve."),
    );
    await mountPicks({ createsIncident: true });
    picks.pick(["s1", "s-scale", "s-drain"]);
    expect(picks.selected).toEqual(["s-scale", "s-drain"]);
    await save(ALERT, "default");

    expect(service.removeSavedTrigger.mock.calls).toEqual([["default", "s1", "t-here"]]);
    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-drain", { alert_id: ALERT, kind: "alert" }],
      ["default", "s1", { alert_id: ALERT, kind: "alert" }],
    ]);
  });

  it("puts back only what a refused replacement displaced, never what the person removed", async () => {
    saved = [
      RESTART,
      { ...SCALE, triggers: [autoresolveSavedTrigger({ id: "t-scale", enabled: false })] },
      DRAIN,
    ];
    service.addSavedTrigger.mockRejectedValueOnce(
      autoresolveRefusal(409, "This alert already starts another AutoResolve."),
    );
    await mountPicks({ createsIncident: true });
    picks.pick(["s1", "s-drain"]);
    await save(ALERT, "default");

    expect(service.removeSavedTrigger.mock.calls).toEqual([
      ["default", "s-scale", "t-scale"],
      ["default", "s1", "t-here"],
    ]);
    expect(service.addSavedTrigger.mock.calls.map((call) => call[1])).toEqual(["s-drain", "s1"]);
  });

  it("ignores a pick while a save is in flight", async () => {
    await mountPicks();
    picks.pick(["s1", "s-scale"]);
    const plan = await picks.prepare(ALERT, "default");
    expect(picks.saving).toBe(true);
    picks.pick(["s1", "s-scale", "s-drain"]);
    expect(picks.selected).toEqual(["s1", "s-scale"]);
    await picks.apply(ALERT, "default", plan);

    expect(picks.saving).toBe(false);
    expect(service.addSavedTrigger.mock.calls.map((call) => call[1])).toEqual(["s-scale"]);
    expect(picks.changed).toBe(false);
  });

  it("writes nothing and keeps the picks when the list cannot load at save", async () => {
    await mountPicks();
    picks.pick(["s-scale"]);
    service.listSaved.mockRejectedValue(autoresolveRefusal(403, "No access."));
    const plan = await picks.prepare(ALERT, "default");
    await picks.apply(ALERT, "default", plan);

    expect(service.addSavedTrigger).not.toHaveBeenCalled();
    expect(service.removeSavedTrigger).not.toHaveBeenCalled();
    expect(toast.mock.calls.map((call) => call[0].title)).toEqual([
      "Scale checkout workers was not attached to this alert",
      "Restart payments pods was not removed from this alert",
    ]);
    expect(picks.pending).toEqual({
      adds: [{ id: "s-scale", displaces: [] }],
      removes: [{ id: "s1", triggerId: "t-here" }],
    });
  });

  it("drops a deleted link from the list before the picks forget it", async () => {
    await mountPicks();
    picks.pick([]);
    await save(ALERT, "default");
    expect(picks.selected).toEqual([]);
    expect(picks.pending.removes).toEqual([]);
  });

  it("keeps a refused unlink picked for removal, so the next save tries it again", async () => {
    service.removeSavedTrigger.mockRejectedValueOnce(autoresolveRefusal(409, "It changed."));
    await mountPicks();
    picks.pick([]);
    await save(ALERT, "default");
    expect(picks.selected).toEqual([]);
    await save(ALERT, "default");
    expect(service.removeSavedTrigger).toHaveBeenCalledTimes(2);
    expect(picks.changed).toBe(false);
  });

  it("invalidates the list once for a save with several writes, and its mutations do not", async () => {
    await mountPicks();
    picks.pick(["s-scale", "s-drain"]);
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const refetch = vi.spyOn(queryClient, "refetchQueries");
    await save(ALERT, "default");

    expect(service.removeSavedTrigger).toHaveBeenCalledTimes(1);
    expect(service.addSavedTrigger).toHaveBeenCalledTimes(2);
    expect(invalidate.mock.calls.map((call) => call[0])).toEqual([
      { queryKey: autoresolveKeys.all("default") },
    ]);
    expect(refetch).not.toHaveBeenCalled();
    const metas = queryClient
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.options.meta);
    expect(metas).toHaveLength(3);
    for (const meta of metas) expect(meta).toEqual({ silentError: true });
  });

  it("invalidates once after early unlinks and once after the rest of the save", async () => {
    saved = [
      RESTART,
      autoresolveSaved({
        id: "s-two",
        triggers: [autoresolveSavedTrigger({ id: "t-two", kind: "alert", alert_id: ALERT })],
      }),
      SCALE,
    ];
    await mountPicks({ createsIncident: true });
    picks.pick(["s1", "s-two", "s-scale"]);
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const plan = await picks.prepare(ALERT, "default");
    expect(plan.unlinked.length).toBeGreaterThan(0);
    expect(invalidate).toHaveBeenCalledTimes(1);
    await picks.apply(ALERT, "default", plan);
    expect(invalidate).toHaveBeenCalledTimes(2);
  });

  it("makes no list read at save for a new alert", async () => {
    await mountPicks({ id: "" });
    picks.pick(["s-scale"]);
    service.listSaved.mockClear();
    const plan = await picks.prepare("", "default");
    expect(service.listSaved).not.toHaveBeenCalled();
    expect(plan.links.map((link) => link.id)).toEqual(["s-scale"]);
  });

  it("reads only the alert's links at save and leaves the full-list cache alone", async () => {
    await mountPicks();
    picks.pick(["s-scale"]);
    const cached = queryClient.getQueryData(autoresolveKeys.saved("default"));
    expect(cached).toEqual(saved);
    service.listSaved.mockClear();
    service.listSaved.mockImplementation(async () => axiosReply({ autoresolve: [RESTART] }));
    await picks.prepare(ALERT, "default");
    expect(service.listSaved.mock.calls).toEqual([["default", { alertId: ALERT }, true]]);
    expect(queryClient.getQueryData(autoresolveKeys.saved("default"))).toBe(cached);
  });

  it("links the picks of a new alert under the id its save returned", async () => {
    await mountPicks({ id: "" });
    picks.pick(["s-scale"]);
    await picks.apply("a-new", "default", await picks.prepare("", "default"));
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

  it("writes nothing for an alert the save turns real-time", async () => {
    await mountPicks();
    picks.pick(["s-scale"]);
    const plan = await picks.prepare(ALERT, "default", {
      createsIncident: false,
      isRealTime: true,
    });
    await picks.apply(ALERT, "default", plan);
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
    expect(picks.selected).toEqual(["s-scale"]);
  });
});
