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
import type { Component } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { dropdownStubs } from "@/test/unit/helpers/dropdownStubs";
import {
  autoresolveRefusal,
  autoresolveRunRow,
  autoresolveSummary,
  makeAutoResolveRouter,
  overlayStubs,
} from "@/test/unit/helpers/alertAutoResolve";
import { queryClient } from "@/composables/query/queryClient";
import OSelect from "@/lib/forms/Select/OSelect.vue";

// vi.mock is hoisted above the imports, so its factory has to load the helper itself.
vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { getSummary: vi.fn() } });
});
vi.mock("@/services/ai_toolsets", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { list: vi.fn() } });
});
vi.mock("@/services/alerts", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { get_by_alert_id: vi.fn() } });
});

import autoresolve, {
  type AutoResolveRunRow,
  type AutoResolveSaved,
  type AutoResolveSummary,
} from "@/services/autoresolve";
import aiToolsets from "@/services/ai_toolsets";
import alerts from "@/services/alerts";
import { autoresolveSaved, autoresolveSavedTrigger } from "@/test/unit/fixtures/autoresolveSaved";
import SecurityDetectionAutoResolve from "@/components/security/SecurityDetectionAutoResolve.vue";
import AlertAutoResolveDrawer from "./AlertAutoResolveDrawer.vue";

const service = vi.mocked(autoresolve);
const router = makeAutoResolveRouter();

const ALERT = { id: "a-5xx", name: "Gateway 5xx", creates_incident: false };
const CLUSTER = { id: "c1", name: "Cluster" };
const HERE = autoresolveSavedTrigger({ id: "t-here" });
const P99 = autoresolveSavedTrigger({ id: "t-p99", alert_id: "a-p99", alert_name: "Latency p99" });
const RESTART = autoresolveSaved({ triggers: [HERE, P99] });
const SCALE = autoresolveSaved({
  id: "s-scale",
  name: "Scale checkout workers",
  goal: "Add checkout workers until the queue drains.",
});

const TITLE = '[data-test="overlay-title"]';
const SUBTITLE = '[data-test="overlay-subtitle"]';
const ADD = '[data-test="overlay-primary"]';
const row = (id: string) => `[data-test="alert-autoresolve-row-${id}"]`;
const inRow = (name: string) => `[data-test="alert-autoresolve-row-${name}"]`;
const picker = (name: string) => `[data-test="alert-autoresolve-picker-${name}"]`;
const block = (name: string) => `[data-test="alert-autoresolve-block-${name}"]`;

let wrapper: VueWrapper | undefined;
// What the server holds: a write changes these, and the next read answers with them.
let attached: AutoResolveSaved[] = [];
let saved: AutoResolveSaved[] = [];
// The runs on the alert, newest first, as a read without `autoresolve_id` lists them.
let alertRuns: AutoResolveRunRow[] = [];

const mountDrawer = async (
  alert: { id: string; name: string; creates_incident?: boolean } = ALERT,
  summary: Partial<AutoResolveSummary> = {},
  props: { start?: "list" | "triage"; canAct?: boolean } = {},
  component: Component = AlertAutoResolveDrawer,
) => {
  service.getSummary.mockResolvedValue(axiosReply(autoresolveSummary(summary)));
  service.listRuns.mockImplementation(async (_org, query) => {
    const runs = query.autoresolve_id ? [] : alertRuns.slice(0, query.page_size);
    return axiosReply({ runs, total: runs.length });
  });
  service.listSaved.mockImplementation(async (_org, filter) =>
    axiosReply({ autoresolve: filter?.alertId ? attached : saved }),
  );
  vi.mocked(aiToolsets.list).mockResolvedValue(
    axiosReply({ toolsets: [CLUSTER, { id: "c2", name: "github" }], can_create: false }),
  );
  wrapper = mount(component, {
    props: { open: true, alert, canAct: true, ...props },
    attachTo: document.body,
    global: {
      plugins: [i18n, store, router],
      provide: { store },
      stubs: { ...dropdownStubs, ...overlayStubs },
    },
  });
  await flushPromises();
  return wrapper;
};

afterEach(() => {
  wrapper?.unmount();
  queryClient.clear();
  vi.clearAllMocks();
  attached = [];
  saved = [];
  alertRuns = [];
});

describe("AlertAutoResolveDrawer", () => {
  it("lists what is attached to the alert, with the text box under it", async () => {
    attached = [RESTART];
    saved = [RESTART, SCALE];
    const w = await mountDrawer();

    expect(w.find(TITLE).text()).toBe("AutoResolve for Gateway 5xx");
    expect(w.find(SUBTITLE).text()).toBe("Changes here save at once");
    expect(service.listSaved).toHaveBeenCalledWith("default", { alertId: "a-5xx" });
    expect(w.find(block("count")).text()).toBe("Attached · 1");
    expect(w.find(row("s1")).find(inRow("name")).text()).toBe("Restart payments pods");
    expect(w.find(block("add-another")).text()).toBe("Add another");
    expect(w.find('[data-test="overlay-secondary"]').text()).toBe("Close");
    expect(w.find(ADD).text()).toBe("Add");
    expect(w.find(ADD).attributes("disabled")).toBeDefined();
  });

  it("Add saves the typed goal attached to the alert, and the new row appears", async () => {
    const created = autoresolveSaved({
      id: "s-new",
      name: "Gateway 5xx",
      triggers: [autoresolveSavedTrigger({ id: "t-new" })],
    });
    service.createSaved.mockImplementation(async () => {
      attached = [created];
      return axiosReply(created);
    });
    const w = await mountDrawer();
    expect(w.find(block("count")).exists()).toBe(false);

    await w.find('[data-test="alert-autoresolve-add-goal"] textarea').setValue("Restart it");
    // Two MCPs and no last choice: Add waits for one.
    expect(w.find(ADD).attributes("disabled")).toBeDefined();
    w.findComponent(OSelect).vm.$emit("update:modelValue", ["c1"]);
    await flushPromises();
    expect(w.find(ADD).attributes("disabled")).toBeUndefined();

    await w.find(ADD).trigger("click");
    await flushPromises();

    expect(service.createSaved.mock.calls[0][1]).toMatchObject({
      name: "Gateway 5xx",
      goal: "Restart it",
      connection_ids: ["c1"],
      triggers: [{ alert_id: "a-5xx", kind: "alert" }],
    });
    expect(w.find(block("count")).text()).toBe("Attached · 1");
    expect(w.find(row("s-new")).exists()).toBe(true);
  });

  it("with Slack approval off, Add is offered and approvals are said to show on the run page", async () => {
    service.createSaved.mockResolvedValue(axiosReply(autoresolveSaved({ id: "s-new" })));
    const w = await mountDrawer(ALERT, { slack_approval_available: false });

    expect(w.find('[data-test="alert-autoresolve-add-approval"]').text()).toBe(
      "Approvals show on the run page in OpenObserve. Set up Slack to get them in Slack too.",
    );
    await w.find('[data-test="alert-autoresolve-add-goal"] textarea').setValue("Restart it");
    w.findComponent(OSelect).vm.$emit("update:modelValue", ["c1"]);
    await flushPromises();
    expect(w.find(ADD).attributes("disabled")).toBeUndefined();

    await w.find(ADD).trigger("click");
    await flushPromises();

    expect(service.createSaved.mock.calls[0][1]).toMatchObject({
      goal: "Restart it",
      triggers: [{ alert_id: "a-5xx", kind: "alert" }],
    });
  });

  it("Close asks the parent to close it", async () => {
    const w = await mountDrawer();

    await w.find('[data-test="overlay-secondary"]').trigger("click");

    expect(w.emitted("update:open")).toEqual([[false]]);
  });

  it("a saved one picked in the picker is attached at once", async () => {
    saved = [SCALE];
    service.addSavedTrigger.mockImplementation(async () => {
      attached = [{ ...SCALE, triggers: [autoresolveSavedTrigger({ id: "t-new" })] }];
      return axiosReply(attached[0]);
    });
    const w = await mountDrawer();

    await w.find('[data-test="alert-autoresolve-add-use-saved"]').trigger("click");
    expect(w.find(TITLE).text()).toBe("Use a saved AutoResolve");
    expect(w.find(SUBTITLE).text()).toBe("for Gateway 5xx");
    expect(w.find(ADD).exists()).toBe(false);

    await w.find(picker("option-s-scale")).trigger("click");
    await w.find(picker("attach")).trigger("click");
    await flushPromises();

    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-scale", { alert_id: "a-5xx", kind: "alert" }],
    ]);
    expect(w.find(TITLE).text()).toBe("AutoResolve for Gateway 5xx");
    expect(w.find(row("s-scale")).exists()).toBe(true);
  });

  const OTHER = { id: "a-other", name: "Disk full", creates_incident: false };
  it.each([
    [
      "another alert's picker",
      async (w: VueWrapper) => {
        await w.setProps({ alert: OTHER });
        await flushPromises();
        await w.find('[data-test="alert-autoresolve-add-use-saved"]').trigger("click");
      },
    ],
    [
      "its alert's picker, reopened after another alert,",
      async (w: VueWrapper) => {
        await w.setProps({ alert: OTHER });
        await flushPromises();
        await w.setProps({ alert: ALERT });
        await flushPromises();
        await w.find('[data-test="alert-autoresolve-add-use-saved"]').trigger("click");
      },
    ],
    [
      "its alert's picker in another org",
      async (w: VueWrapper) => {
        const org = store.state.selectedOrganization;
        store.commit("setSelectedOrganization", { ...org, identifier: "other" });
        await flushPromises();
        await w.find('[data-test="alert-autoresolve-add-use-saved"]').trigger("click");
      },
    ],
  ])("a pick that lands while %s is open leaves that picker open", async (_shown, reach) => {
    saved = [SCALE];
    let finish: (view: unknown) => void = () => {};
    service.addSavedTrigger.mockImplementationOnce(() => new Promise((ok) => (finish = ok)));
    const org = store.state.selectedOrganization;
    const w = await mountDrawer();
    await w.find('[data-test="alert-autoresolve-add-use-saved"]').trigger("click");
    await w.find(picker("option-s-scale")).trigger("click");
    await w.find(picker("attach")).trigger("click");
    try {
      await reach(w);
      finish(axiosReply(SCALE));
      await flushPromises();

      expect(w.find(picker("option-s-scale")).exists()).toBe(true);
    } finally {
      store.commit("setSelectedOrganization", org);
    }
  });

  it("a refused pick stays in the picker with the server's sentence", async () => {
    saved = [SCALE];
    service.addSavedTrigger.mockRejectedValue(
      autoresolveRefusal(403, "You cannot update this alert."),
    );
    const w = await mountDrawer();

    await w.find('[data-test="alert-autoresolve-add-use-saved"]').trigger("click");
    await w.find(picker("option-s-scale")).trigger("click");
    await w.find(picker("attach")).trigger("click");
    await flushPromises();

    expect(w.find(picker("refusal")).text()).toBe("You cannot update this alert.");
    expect(w.find(TITLE).text()).toBe("Use a saved AutoResolve");
  });

  it("the picker's Cancel returns to the list with the typed text kept", async () => {
    saved = [SCALE];
    const w = await mountDrawer();
    const goal = '[data-test="alert-autoresolve-add-goal"] textarea';
    await w.find(goal).setValue("Restart it");

    await w.find('[data-test="alert-autoresolve-add-use-saved"]').trigger("click");
    await w.find(picker("cancel")).trigger("click");

    expect(w.find(TITLE).text()).toBe("AutoResolve for Gateway 5xx");
    expect((w.find(goal).element as HTMLTextAreaElement).value).toBe("Restart it");
  });

  it("a swap removes the old link once, then adds the new one once", async () => {
    attached = [RESTART];
    saved = [RESTART, SCALE];
    service.removeSavedTrigger.mockImplementation(async () => {
      attached = [];
      return axiosReply({ ...RESTART, triggers: [P99] });
    });
    service.addSavedTrigger.mockImplementation(async () => {
      attached = [{ ...SCALE, triggers: [autoresolveSavedTrigger({ id: "t-new" })] }];
      return axiosReply(attached[0]);
    });
    const w = await mountDrawer();

    await w.find(row("s1")).find(inRow("swap")).trigger("click");
    expect(w.find(TITLE).text()).toBe("Swap Restart payments pods");
    expect(w.find(SUBTITLE).text()).toBe("for Gateway 5xx");
    expect(w.findAll(picker("name")).map((name) => name.text())).toEqual([
      "Scale checkout workers",
    ]);

    await w.find(picker("option-s-scale")).trigger("click");
    await w.find(picker("attach")).trigger("click");
    await flushPromises();

    expect(service.removeSavedTrigger.mock.calls).toEqual([["default", "s1", "t-here"]]);
    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-scale", { alert_id: "a-5xx", kind: "alert" }],
    ]);
    expect(service.removeSavedTrigger.mock.invocationCallOrder[0]).toBeLessThan(
      service.addSavedTrigger.mock.invocationCallOrder[0],
    );
    expect(w.find(TITLE).text()).toBe("AutoResolve for Gateway 5xx");
    expect(w.find(row("s1")).exists()).toBe(false);
    expect(w.find(row("s-scale")).exists()).toBe(true);
    expect(w.find(block("not-attached")).exists()).toBe(false);
  });

  it("a swap whose add is refused puts the old link back and stays in the picker", async () => {
    attached = [RESTART];
    saved = [RESTART, SCALE];
    const back = { ...RESTART, triggers: [P99, autoresolveSavedTrigger({ id: "t-back" })] };
    service.removeSavedTrigger.mockImplementation(async () => {
      attached = [];
      return axiosReply({ ...RESTART, triggers: [P99] });
    });
    service.addSavedTrigger
      .mockRejectedValueOnce(
        autoresolveRefusal(403, "You need permission to make changes through the Cluster MCP."),
      )
      .mockImplementationOnce(async () => {
        attached = [back];
        return axiosReply(back);
      });
    const w = await mountDrawer();

    await w.find(row("s1")).find(inRow("swap")).trigger("click");
    await w.find(picker("option-s-scale")).trigger("click");
    await w.find(picker("attach")).trigger("click");
    await flushPromises();

    expect(service.removeSavedTrigger.mock.calls).toEqual([["default", "s1", "t-here"]]);
    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-scale", { alert_id: "a-5xx", kind: "alert" }],
      ["default", "s1", { alert_id: "a-5xx", kind: "alert" }],
    ]);
    expect(service.removeSavedTrigger.mock.invocationCallOrder[0]).toBeLessThan(
      service.addSavedTrigger.mock.invocationCallOrder[0],
    );
    expect(w.find(TITLE).text()).toBe("Swap Restart payments pods");
    expect(w.find(picker("refusal")).text()).toBe(
      "You need permission to make changes through the Cluster MCP.",
    );
    expect(w.find(block("not-attached")).exists()).toBe(false);

    service.addSavedTrigger.mockImplementation(async () => {
      attached = [{ ...SCALE, triggers: [autoresolveSavedTrigger({ id: "t-new" })] }];
      return axiosReply(attached[0]);
    });
    await w.find(picker("attach")).trigger("click");
    await flushPromises();

    expect(service.removeSavedTrigger.mock.calls[1]).toEqual(["default", "s1", "t-back"]);
    expect(w.find(row("s-scale")).exists()).toBe(true);
  });

  it("a swap whose add and put-back are both refused shows the new one as not attached, with Retry, holds Close while it writes, and keeps it for that alert through another alert and an unmount, one write at a time, until any attach", async () => {
    attached = [RESTART];
    saved = [RESTART, SCALE];
    service.removeSavedTrigger.mockImplementation(async () => {
      attached = [];
      return axiosReply({ ...RESTART, triggers: [P99] });
    });
    let refuse: (err: unknown) => void = () => {};
    service.addSavedTrigger
      .mockImplementationOnce(() => new Promise((_ok, no) => (refuse = no)))
      .mockRejectedValueOnce(autoresolveRefusal(403, "You cannot update this alert."));
    const w = await mountDrawer();

    await w.find(row("s1")).find(inRow("swap")).trigger("click");
    await w.find(picker("option-s-scale")).trigger("click");
    await w.find(picker("attach")).trigger("click");
    await flushPromises();
    // Closed mid-swap, its failure would show on, and Retry attach to, the next alert opened.
    w.findComponent({ name: "ODrawer" }).vm.$emit("update:open", false);
    expect(w.emitted("update:open")).toBeUndefined();
    refuse(autoresolveRefusal(403, "You need permission to make changes through the Cluster MCP."));
    await flushPromises();

    expect(w.find(TITLE).text()).toBe("AutoResolve for Gateway 5xx");
    expect(w.find(row("s1")).exists()).toBe(false);
    const failed = w.find(block("not-attached"));
    expect(failed.text()).toContain("Scale checkout workers");
    expect(failed.text()).toContain("Not attached");
    expect(failed.find(block("not-attached-refusal")).text()).toBe(
      "You need permission to make changes through the Cluster MCP.",
    );

    // A Retry still writing when another alert opens: its refusal and Retry stay with this alert.
    service.addSavedTrigger.mockImplementationOnce(() => new Promise((_ok, no) => (refuse = no)));
    await w.find(block("retry")).trigger("click");
    await flushPromises();
    await w.setProps({ alert: { id: "a-other", name: "Disk full" } });
    await flushPromises();
    expect(w.find(block("not-attached")).exists()).toBe(false);
    w.unmount();
    refuse(autoresolveRefusal(403, "You cannot update this alert."));
    await flushPromises();

    expect(service.addSavedTrigger.mock.calls[2]).toEqual([
      "default",
      "s-scale",
      { alert_id: "a-5xx", kind: "alert" },
    ]);
    const back = await mountDrawer();
    // Kept per alert outside the drawer: a failure landing after unmount returns with its alert.
    expect(back.find(block("not-attached-refusal")).text()).toBe("You cannot update this alert.");

    // The unmounted drawer's write settled, so its lock is gone too.
    expect(back.find(block("retry")).attributes("disabled")).toBeUndefined();
    service.addSavedTrigger.mockImplementationOnce(() => new Promise((_ok, no) => (refuse = no)));
    await back.find(block("retry")).trigger("click");
    const other = await mountDrawer();
    expect(other.find(block("retry")).attributes("disabled")).toBeDefined();
    other.findComponent({ name: "AlertAutoResolveBlock" }).vm.$emit("retry");
    await flushPromises();
    expect(service.addSavedTrigger).toHaveBeenCalledTimes(4);
    refuse(autoresolveRefusal(403, "You cannot update this alert."));
    await flushPromises();

    expect(other.find(block("retry")).attributes("disabled")).toBeUndefined();
    // An attach through the add box ends the failed swap too: its Retry would add a second one.
    const created = autoresolveSaved({
      id: "s-new",
      name: "Gateway 5xx",
      triggers: [autoresolveSavedTrigger({ id: "t-new" })],
    });
    service.createSaved.mockImplementation(async () => {
      attached = [created];
      return axiosReply(created);
    });
    await other.find('[data-test="alert-autoresolve-add-goal"] textarea').setValue("Restart it");
    other.findComponent(OSelect).vm.$emit("update:modelValue", ["c1"]);
    await flushPromises();
    await other.find(ADD).trigger("click");
    await flushPromises();
    expect(other.find(block("not-attached")).exists()).toBe(false);
    expect(other.find(row("s-new")).find(inRow("remove")).attributes("disabled")).toBeUndefined();
    back.unmount();
  });

  it.each([
    [
      "its pick attached: it ends",
      false,
      [{ ...SCALE, triggers: [autoresolveSavedTrigger({ id: "t-new" })] }],
      false,
    ],
    ["another on an alert that opens incidents: it ends", true, [RESTART], false],
    ["another on an alert that opens none: it stays", false, [RESTART], true],
    [
      "only a paused one on an alert that opens incidents: it stays",
      true,
      [{ ...RESTART, triggers: [{ ...HERE, enabled: false }] }],
      true,
    ],
  ])("a failed swap's Retry, on a fresh read with %s", async (_case, incidents, now, stays) => {
    attached = [RESTART];
    saved = [RESTART, SCALE];
    service.removeSavedTrigger.mockImplementation(async () => {
      attached = [];
      return axiosReply(RESTART);
    });
    service.addSavedTrigger.mockRejectedValue(
      autoresolveRefusal(403, "You cannot update this alert."),
    );
    const w = await mountDrawer({ ...ALERT, creates_incident: incidents });
    await w.find(row("s1")).find(inRow("swap")).trigger("click");
    await w.find(picker("option-s-scale")).trigger("click");
    await w.find(picker("attach")).trigger("click");
    await flushPromises();
    expect(w.find(block("not-attached")).exists()).toBe(true);

    attached = now;
    await queryClient.invalidateQueries();
    await flushPromises();
    expect(w.find(block("not-attached")).exists()).toBe(stays);
  });

  it.each([
    ["an enabled AutoResolve runs only it", true],
    ["only a paused AutoResolve can add another", false],
  ])("the Response tab of a detection with %s, with runs on its cases", async (_case, enabled) => {
    // Another alert id: the earlier rows leave a failed swap on this one.
    attached = [{ ...RESTART, triggers: [{ ...HERE, alert_id: "d-1", enabled }, P99] }];
    const w = await mountDrawer(
      { id: "d-1", name: "Brute force", creates_incident: true },
      {},
      {},
      SecurityDetectionAutoResolve,
    );
    const useSaved = w.findAll('[data-test="alert-autoresolve-add-use-saved"]');
    expect(useSaved).toHaveLength(enabled ? 0 : 1);
    expect(w.find('[data-test="security-detection-autoresolve-add"]').exists()).toBe(!enabled);
    await Promise.all(useSaved.map((link) => link.trigger("click")));
    expect(w.find('[data-test="alert-autoresolve-picker"]').exists()).toBe(!enabled);
    expect(w.find('[data-test="security-detection-autoresolve-runs"]').exists()).toBe(true);
  });

  it("a swap whose remove is refused changes nothing and stays in the picker", async () => {
    attached = [RESTART];
    saved = [RESTART, SCALE];
    service.removeSavedTrigger.mockRejectedValue(
      autoresolveRefusal(403, "You cannot update this alert."),
    );
    const w = await mountDrawer();

    await w.find(row("s1")).find(inRow("swap")).trigger("click");
    await w.find(picker("option-s-scale")).trigger("click");
    await w.find(picker("attach")).trigger("click");
    await flushPromises();

    expect(service.addSavedTrigger).not.toHaveBeenCalled();
    expect(w.find(picker("refusal")).text()).toBe("You cannot update this alert.");
  });

  it("a pick on an alert that already runs one is swapped in: one remove, then one add", async () => {
    attached = [RESTART];
    saved = [RESTART, SCALE];
    service.removeSavedTrigger.mockImplementation(async () => {
      attached = [];
      return axiosReply({ ...RESTART, triggers: [P99] });
    });
    service.addSavedTrigger.mockImplementation(async () => {
      attached = [{ ...SCALE, triggers: [autoresolveSavedTrigger({ id: "t-new" })] }];
      return axiosReply(attached[0]);
    });
    const w = await mountDrawer({ ...ALERT, creates_incident: true });

    await w.find('[data-test="alert-autoresolve-add-use-saved"]').trigger("click");
    expect(w.find(TITLE).text()).toBe("Use a saved AutoResolve");
    await w.find(picker("option-s-scale")).trigger("click");
    expect(w.find(picker("attach")).exists()).toBe(false);
    await w.find(picker("swap-instead")).trigger("click");
    await flushPromises();

    expect(service.removeSavedTrigger.mock.calls).toEqual([["default", "s1", "t-here"]]);
    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-scale", { alert_id: "a-5xx", kind: "alert" }],
    ]);
    expect(service.removeSavedTrigger.mock.invocationCallOrder[0]).toBeLessThan(
      service.addSavedTrigger.mock.invocationCallOrder[0],
    );
    expect(w.find(TITLE).text()).toBe("AutoResolve for Gateway 5xx");
    expect(w.find(row("s1")).exists()).toBe(false);
    expect(w.find(row("s-scale")).exists()).toBe(true);
  });

  it("Swap instead whose add is refused puts the old link back and stays in the picker", async () => {
    attached = [RESTART];
    saved = [RESTART, SCALE];
    service.removeSavedTrigger.mockImplementation(async () => {
      attached = [];
      return axiosReply({ ...RESTART, triggers: [P99] });
    });
    service.addSavedTrigger
      .mockRejectedValueOnce(
        autoresolveRefusal(403, "You need permission to make changes through the Cluster MCP."),
      )
      .mockImplementationOnce(async () => {
        attached = [RESTART];
        return axiosReply(RESTART);
      });
    const w = await mountDrawer({ ...ALERT, creates_incident: true });

    await w.find('[data-test="alert-autoresolve-add-use-saved"]').trigger("click");
    await w.find(picker("option-s-scale")).trigger("click");
    await w.find(picker("swap-instead")).trigger("click");
    await flushPromises();

    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-scale", { alert_id: "a-5xx", kind: "alert" }],
      ["default", "s1", { alert_id: "a-5xx", kind: "alert" }],
    ]);
    expect(w.find(TITLE).text()).toBe("Use a saved AutoResolve");
    expect(w.find(picker("refusal")).text()).toBe(
      "You need permission to make changes through the Cluster MCP.",
    );
    expect(w.find(block("not-attached")).exists()).toBe(false);
  });

  it("Swap instead stays on the alert it began on when another alert opens mid-write", async () => {
    attached = [RESTART];
    saved = [RESTART];
    let finish: (view: unknown) => void = () => {};
    service.createSaved.mockImplementationOnce(() => new Promise((ok) => (finish = ok)));
    service.removeSavedTrigger.mockResolvedValue(axiosReply(RESTART));
    service.addSavedTrigger.mockResolvedValue(axiosReply(SCALE));
    const w = await mountDrawer({ ...ALERT, creates_incident: true });
    await w.find('[data-test="alert-autoresolve-add-goal"] textarea').setValue("Drain it");
    w.findComponent(OSelect).vm.$emit("update:modelValue", ["c1"]);
    await flushPromises();
    await w.find('[data-test="alert-autoresolve-add-swap-instead"]').trigger("click");
    await w.setProps({ alert: { id: "a-other", name: "Disk full", creates_incident: true } });
    finish(axiosReply(SCALE));
    await flushPromises();

    expect(service.addSavedTrigger.mock.calls[0][2]).toEqual({ alert_id: "a-5xx", kind: "alert" });
  });

  const NEW = autoresolveSaved({ id: "s-new", name: "Drain the checkout queue" });
  it.each([
    [
      "the picker",
      SCALE,
      async (w: VueWrapper) => {
        await w.find('[data-test="alert-autoresolve-add-use-saved"]').trigger("click");
        await w.find(picker("option-s-scale")).trigger("click");
        await w.find(picker("swap-instead")).trigger("click");
      },
    ],
    [
      "the add box",
      NEW,
      async (w: VueWrapper) => {
        await w.find('[data-test="alert-autoresolve-add-goal"] textarea').setValue("Drain it");
        w.findComponent(OSelect).vm.$emit("update:modelValue", ["c1"]);
        await flushPromises();
        await w.find('[data-test="alert-autoresolve-add-swap-instead"]').trigger("click");
      },
    ],
  ])(
    "Swap instead from %s whose add and put-back are both refused, across an org switch, leaves the pick as not attached, with Retry",
    async (_from, pick, swapInstead) => {
      attached = [RESTART];
      saved = [RESTART, SCALE];
      service.createSaved.mockResolvedValue(axiosReply(NEW));
      let removed: () => void = () => {};
      service.removeSavedTrigger.mockImplementation(
        () =>
          new Promise((ok) => (removed = () => ok(axiosReply({ ...RESTART, triggers: [P99] })))),
      );
      service.addSavedTrigger
        .mockRejectedValueOnce(
          autoresolveRefusal(403, "You need permission to make changes through the Cluster MCP."),
        )
        .mockRejectedValueOnce(autoresolveRefusal(403, "You cannot update this alert."));
      const w = await mountDrawer({ ...ALERT, creates_incident: true });

      await swapInstead(w);
      await flushPromises();
      const org = store.state.selectedOrganization;
      store.commit("setSelectedOrganization", { ...org, identifier: "other" });
      await flushPromises();
      attached = [];
      removed();
      await flushPromises();
      store.commit("setSelectedOrganization", org);
      await flushPromises();

      expect(service.addSavedTrigger.mock.calls.map(([to]) => to)).toEqual(["default", "default"]);
      expect(w.find(TITLE).text()).toBe("AutoResolve for Gateway 5xx");
      expect(w.find(block("not-attached")).text()).toContain(pick.name);
      expect(w.find(block("not-attached-refusal")).text()).toBe(
        "You need permission to make changes through the Cluster MCP.",
      );
      // The pick is what Retry attaches, so the add box keeps the one it saved.
      expect(service.deleteSaved).not.toHaveBeenCalled();

      service.addSavedTrigger.mockImplementation(async () => {
        attached = [{ ...pick, triggers: [autoresolveSavedTrigger({ id: "t-new" })] }];
        return axiosReply(attached[0]);
      });
      await w.find(block("retry")).trigger("click");
      await flushPromises();

      expect(service.removeSavedTrigger).toHaveBeenCalledTimes(1);
      expect(service.addSavedTrigger).toHaveBeenCalledTimes(3);
      expect(service.addSavedTrigger.mock.calls[2][1]).toBe(pick.id);
      expect(w.find(block("not-attached")).exists()).toBe(false);
      expect(w.find(row(pick.id)).exists()).toBe(true);
    },
  );

  it("a pick the server refuses with its one-AutoResolve sentence stays in the picker", async () => {
    saved = [SCALE];
    const sentence =
      "Restart payments pods already starts when this alert fires. An alert that opens incidents can start only one AutoResolve.";
    service.addSavedTrigger.mockRejectedValue(autoresolveRefusal(409, sentence));
    const w = await mountDrawer({ ...ALERT, creates_incident: true });

    await w.find('[data-test="alert-autoresolve-add-use-saved"]').trigger("click");
    await w.find(picker("option-s-scale")).trigger("click");
    await w.find(picker("attach")).trigger("click");
    await flushPromises();

    expect(service.removeSavedTrigger).not.toHaveBeenCalled();
    expect(w.find(picker("refusal")).text()).toBe(sentence);
  });

  it("Edit shows the alerts it starts from and the impact, saves, and returns to the list", async () => {
    attached = [RESTART];
    saved = [RESTART];
    const goal = "Restart the deployment, then check that errors fall.";
    service.updateSaved.mockImplementation(async () => {
      attached = [{ ...RESTART, goal }];
      return axiosReply(attached[0]);
    });
    const w = await mountDrawer();

    await w.find(row("s1")).find(inRow("edit")).trigger("click");
    await flushPromises();

    expect(w.find(TITLE).text()).toBe("Edit Restart payments pods");
    expect(w.find(SUBTITLE).text()).toBe("Starts from 2 alerts");
    const startsFrom = w.find('[data-test="alert-autoresolve-drawer-starts-from"]');
    expect((startsFrom.find("input").element as HTMLInputElement).value).toBe(
      "Gateway 5xx, Latency p99",
    );
    expect(startsFrom.text()).toContain("Add or remove alerts on the AutoResolve page.");
    expect(w.find('[data-test="autoresolve-saved-form-impact"]').exists()).toBe(false);

    await w.find('[data-test="autoresolve-saved-form-goal"] textarea').setValue(goal);
    expect(w.find('[data-test="autoresolve-saved-form-impact"]').text()).toContain(
      "Save changes the goal on 2 alerts: Gateway 5xx and Latency p99.",
    );

    await w.find("form").trigger("submit");
    await vi.waitFor(() => expect(service.updateSaved).toHaveBeenCalled());
    await flushPromises();

    expect(service.updateSaved.mock.calls).toEqual([
      ["default", "s1", { name: "Restart payments pods", goal, connection_ids: ["c1"] }],
    ]);
    expect(w.find(TITLE).text()).toBe("AutoResolve for Gateway 5xx");
    expect(w.find("form").exists()).toBe(false);
  });

  it("Edit counts an alert the person cannot see among the alerts it starts from", async () => {
    const unseen = autoresolveSavedTrigger({
      id: "t-unseen",
      alert_id: "a-unseen",
      alert_name: null,
      alert_enabled: null,
      alert_hidden: true,
    });
    attached = [{ ...RESTART, triggers: [HERE, P99, unseen] }];
    saved = attached;
    const w = await mountDrawer();

    await w.find(row("s1")).find(inRow("edit")).trigger("click");
    await flushPromises();

    expect(w.find(SUBTITLE).text()).toBe("Starts from 3 alerts");
    const startsFrom = w.find('[data-test="alert-autoresolve-drawer-starts-from"] input');
    expect((startsFrom.element as HTMLInputElement).value).toBe(
      "Gateway 5xx, Latency p99 and 1 alert you cannot see",
    );
  });

  it("opened from the alert list, it reads whether the alert opens incidents", async () => {
    attached = [RESTART];
    vi.mocked(alerts.get_by_alert_id).mockResolvedValue(
      axiosReply({ id: "a-5xx", name: "Gateway 5xx", creates_incident: true }),
    );
    const w = await mountDrawer({ id: "a-5xx", name: "Gateway 5xx" });

    expect(alerts.get_by_alert_id).toHaveBeenCalledWith("default", "a-5xx", undefined, {
      silentForbidden: true,
    });
    expect(w.find(row("s1")).find(inRow("starts")).text()).toContain(
      "Starts after the incident analysis",
    );
  });

  it("someone who may not change the alert sees the rows without the text box or Add", async () => {
    attached = [RESTART];
    const w = await mountDrawer();
    await w.setProps({ canAct: false });

    expect(w.find(row("s1")).exists()).toBe(true);
    expect(w.find('[data-test="alert-autoresolve-add"]').exists()).toBe(false);
    expect(w.find(ADD).exists()).toBe(false);
  });

  describe("runs on the alert", () => {
    const runRow = (id: string) => `[data-test="autoresolve-run-list-row-${id}"]`;
    const EMPTY = '[data-test="autoresolve-run-list-empty"]';

    it("lists the alert's runs of any age, whoever started them, and opens one", async () => {
      alertRuns = [
        autoresolveRunRow({
          id: "r-2",
          goal: "Find why Gateway 5xx fired",
          state: "investigating",
        }),
        autoresolveRunRow({
          id: "r-1",
          trigger: {
            kind: "person",
            label: "Started by ana@example.com",
            by: "ana@example.com",
            alert_id: null,
          },
        }),
      ];
      const push = vi.spyOn(router, "push");
      const w = await mountDrawer();

      expect(service.listRuns).toHaveBeenCalledWith("default", {
        alert_id: "a-5xx",
        from_us: 0,
        page: 1,
        page_size: 5,
      });
      expect(w.find('[data-test="autoresolve-run-list"] h4').text()).toBe("Runs on this alert");
      expect(w.find(runRow("r-2")).text()).toContain("Investigating");
      expect(w.find(runRow("r-2")).text()).toContain("Find why Gateway 5xx fired");
      expect(w.find(runRow("r-2")).text()).toContain("Started by the alert Gateway 5xx");
      expect(w.find(runRow("r-1")).text()).toContain("Started by ana@example.com");
      expect(w.find(EMPTY).exists()).toBe(false);

      await w.find('[data-test="autoresolve-run-list-open-r-1"]').trigger("click");
      expect(push).toHaveBeenCalledWith({
        name: "autoresolveRun",
        params: { id: "r-1" },
        query: { org_identifier: "default" },
      });
    });

    it("says so when the alert has no runs", async () => {
      const w = await mountDrawer();

      expect(w.find(EMPTY).text()).toBe("No runs on this alert yet.");
    });
  });

  describe("triage", () => {
    const TRIAGE = '[data-test="alert-autoresolve-drawer-triage"]';
    const GOAL = '[data-test="autoresolve-goal-box-input"] textarea';
    const START = '[data-test="autoresolve-goal-box-start"]';
    const PREFILLED = 'Find why the alert "Gateway 5xx" fired and fix the cause.';
    const goalText = (w: VueWrapper) => (w.find(GOAL).element as HTMLTextAreaElement).value;

    it("opens on the goal box with the alert's goal and the newest run's MCPs that still exist", async () => {
      alertRuns = [
        autoresolveRunRow({
          id: "r-new",
          connections: [
            { id: "c2", name: "github" },
            { id: "c-gone", name: "Old cluster" },
          ],
        }),
        autoresolveRunRow({ id: "r-old", connections: [CLUSTER] }),
      ];
      const w = await mountDrawer(ALERT, {}, { start: "triage" });

      expect(w.find(TITLE).text()).toBe("Triage Gateway 5xx with AutoResolve");
      expect(w.find(SUBTITLE).text()).toBe("");
      expect(service.listRuns).toHaveBeenCalledWith("default", {
        alert_id: "a-5xx",
        from_us: 0,
        page_size: 1,
      });
      expect(goalText(w)).toBe(PREFILLED);
      expect(w.findAllComponents(OSelect).at(-1)?.props("modelValue")).toEqual(["c2"]);
      expect(w.find(START).text()).toBe("Start");
      expect(w.find(ADD).exists()).toBe(false);
    });

    it("Start runs the goal on the alert, closes the drawer and opens the run", async () => {
      alertRuns = [autoresolveRunRow({ connections: [CLUSTER] })];
      service.startRun.mockResolvedValue(axiosReply({ run_id: "r-9" }));
      const push = vi.spyOn(router, "push");
      const w = await mountDrawer(ALERT, {}, { start: "triage" });

      await w.find(START).trigger("click");
      await flushPromises();

      expect(service.startRun.mock.calls).toEqual([
        ["default", { goal: PREFILLED, connection_ids: ["c1"], alert_id: "a-5xx" }],
      ]);
      expect(w.emitted("update:open")).toEqual([[false]]);
      expect(push).toHaveBeenCalledWith({
        name: "autoresolveRun",
        params: { id: "r-9" },
        query: { org_identifier: "default" },
      });
    });

    it("a refused start stays open with the server's sentence under the box", async () => {
      alertRuns = [autoresolveRunRow({ connections: [CLUSTER] })];
      service.startRun.mockRejectedValue(autoresolveRefusal(404, "Alert not found."));
      const push = vi.spyOn(router, "push");
      const w = await mountDrawer(ALERT, {}, { start: "triage" });

      await w.find(START).trigger("click");
      await flushPromises();

      expect(w.find('[data-test="autoresolve-goal-box-error"]').text()).toBe("Alert not found.");
      expect(w.find(TITLE).text()).toBe("Triage Gateway 5xx with AutoResolve");
      expect(w.emitted("update:open")).toBeUndefined();
      expect(push).not.toHaveBeenCalled();
    });

    it("the list's Triage button opens the box, and Cancel returns with the draft kept", async () => {
      const w = await mountDrawer();
      expect(w.find(TITLE).text()).toBe("AutoResolve for Gateway 5xx");

      await w.find(TRIAGE).trigger("click");
      await flushPromises();
      expect(goalText(w)).toBe(PREFILLED);
      await w.find(GOAL).setValue("Roll back the gateway");

      await w.find('[data-test="autoresolve-goal-box-cancel"]').trigger("click");
      expect(w.find(TITLE).text()).toBe("AutoResolve for Gateway 5xx");
      expect(w.find(GOAL).exists()).toBe(false);

      await w.find(TRIAGE).trigger("click");
      await flushPromises();
      expect(goalText(w)).toBe("Roll back the gateway");
    });

    it("closing drops the draft, and it opens again on what it was asked for", async () => {
      const w = await mountDrawer(ALERT, {}, { start: "triage" });
      await w.find(GOAL).setValue("Roll back the gateway");

      await w.setProps({ open: false });
      await w.setProps({ open: true });
      await flushPromises();

      expect(w.find(TITLE).text()).toBe("Triage Gateway 5xx with AutoResolve");
      expect(goalText(w)).toBe(PREFILLED);
    });

    it("someone who may not change the alert is not offered Triage", async () => {
      alertRuns = [autoresolveRunRow()];
      const w = await mountDrawer(ALERT, {}, { canAct: false });

      expect(w.find('[data-test="autoresolve-run-list-row-r-1"]').exists()).toBe(true);
      expect(w.find(TRIAGE).exists()).toBe(false);
    });
  });
});
