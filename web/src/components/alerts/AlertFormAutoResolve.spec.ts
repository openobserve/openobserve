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
import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { dropdownStubs } from "@/test/unit/helpers/dropdownStubs";
import {
  autoresolveRefusal,
  autoresolveSummary,
  makeAutoResolveRouter,
  overlayStubs,
} from "@/test/unit/helpers/alertAutoResolve";
import { queryClient } from "@/composables/query/queryClient";
import OSelect from "@/lib/forms/Select/OSelect.vue";

vi.mock("@/aws-exports", async (importOriginal) => {
  const actual = (await importOriginal<{ default: Record<string, unknown> }>()).default;
  return { default: { ...actual, isEnterprise: "true" } };
});
// vi.mock is hoisted above the imports, so its factory has to load the helper itself.
vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { getSummary: vi.fn() } });
});
vi.mock("@/services/ai_toolsets", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { list: vi.fn() } });
});

import autoresolve, { type AutoResolveSaved } from "@/services/autoresolve";
import aiToolsets from "@/services/ai_toolsets";
import { autoresolveSaved, autoresolveSavedTrigger } from "@/test/unit/fixtures/autoresolveSaved";
import AlertFormAutoResolve from "./AlertFormAutoResolve.vue";

const service = vi.mocked(autoresolve);
const router = makeAutoResolveRouter();
const zoConfig = store.state.zoConfig;

const ALERT = { id: "a-5xx", name: "Gateway 5xx", creates_incident: false };
const RESTART = autoresolveSaved({ triggers: [autoresolveSavedTrigger({ id: "t-here" })] });
const SCALE = autoresolveSaved({
  id: "s-scale",
  name: "Scale checkout workers",
  goal: "Add checkout workers until the queue drains.",
});

const SECTION = '[data-test="alert-form-autoresolve"]';
const SAVE_FIRST = '[data-test="alert-form-autoresolve-save-first"]';
const BLOCK = '[data-test="alert-autoresolve-block"]';
const ADD = '[data-test="alert-form-autoresolve-add"]';
const TITLE = '[data-test="overlay-title"]';
const row = (id: string) => `[data-test="alert-autoresolve-row-${id}"]`;
const picker = (name: string) => `[data-test="alert-autoresolve-picker-${name}"]`;
const block = (name: string) => `[data-test="alert-autoresolve-block-${name}"]`;
const SWAP = '[data-test="alert-autoresolve-row-swap"]';
const CLUSTER_REFUSAL = "You need permission to make changes through the Cluster MCP.";

let wrapper: VueWrapper | undefined;
// What the server holds: a write changes these, and the next read answers with them.
let attached: AutoResolveSaved[] = [];
let saved: AutoResolveSaved[] = [];

const mountSection = async (
  alert: { id?: string; name?: string; creates_incident?: boolean } = ALERT,
  isRealTime: string | boolean = "false",
) => {
  wrapper = mount(AlertFormAutoResolve, {
    props: { alert, isRealTime },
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

beforeEach(() => {
  store.state.zoConfig = { ...zoConfig, autoresolve_enabled: true };
  service.getSummary.mockResolvedValue(axiosReply(autoresolveSummary()));
  service.listRuns.mockResolvedValue(axiosReply({ runs: [], total: 0 }));
  service.listSaved.mockImplementation(async (_org, filter) =>
    axiosReply({ autoresolve: filter?.alertId ? attached : saved }),
  );
  vi.mocked(aiToolsets.list).mockResolvedValue(
    axiosReply({
      toolsets: [
        { id: "c1", name: "Cluster" },
        { id: "c2", name: "github" },
      ],
      can_create: false,
    }),
  );
});

afterEach(() => {
  wrapper?.unmount();
  queryClient.clear();
  vi.resetAllMocks();
  store.state.zoConfig = zoConfig;
  attached = [];
  saved = [];
});

describe("AlertFormAutoResolve", () => {
  it("lists what is attached to a saved alert, read by the alert's id", async () => {
    attached = [RESTART];
    const w = await mountSection({ ...ALERT, creates_incident: true });

    expect(w.find('[data-test="alert-form-autoresolve-title"]').text()).toBe("AutoResolve");
    expect(w.find('[data-test="alert-form-autoresolve-saves-at-once"]').text()).toBe(
      "Changes here save at once",
    );
    expect(service.listSaved).toHaveBeenCalledWith("default", { alertId: "a-5xx" });
    expect(w.find(row("s1")).find(row("name")).text()).toBe("Restart payments pods");
    expect(w.find(row("s1")).find(row("starts")).text()).toContain(
      "Starts after the incident analysis",
    );
    expect(w.find(SAVE_FIRST).exists()).toBe(false);
  });

  it("Add saves the typed goal attached to the alert at once, and the new row appears", async () => {
    const created = autoresolveSaved({
      id: "s-new",
      name: "Gateway 5xx",
      triggers: [autoresolveSavedTrigger({ id: "t-new" })],
    });
    service.createSaved.mockImplementation(async () => {
      attached = [created];
      return axiosReply(created);
    });
    const w = await mountSection();
    expect(w.find(ADD).attributes("disabled")).toBeDefined();

    await w.find('[data-test="alert-autoresolve-add-goal"] textarea').setValue("Restart it");
    w.findComponent(OSelect).vm.$emit("update:modelValue", ["c1"]);
    await flushPromises();
    await w.find(ADD).trigger("click");
    await flushPromises();

    expect(service.createSaved.mock.calls[0][1]).toMatchObject({
      name: "Gateway 5xx",
      goal: "Restart it",
      connection_ids: ["c1"],
      triggers: [{ alert_id: "a-5xx", kind: "alert" }],
    });
    expect(w.find(row("s-new")).exists()).toBe(true);
  });

  it("with no Slack approvals channel, Add is offered and approvals are said to show on the run page", async () => {
    service.getSummary.mockResolvedValue(
      axiosReply(autoresolveSummary({ has_slack_channel: false })),
    );
    service.createSaved.mockResolvedValue(axiosReply(autoresolveSaved({ id: "s-new" })));
    const w = await mountSection();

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

  it("a saved one picked in the picker is attached at once", async () => {
    saved = [SCALE];
    service.addSavedTrigger.mockImplementation(async () => {
      attached = [{ ...SCALE, triggers: [autoresolveSavedTrigger({ id: "t-new" })] }];
      return axiosReply(attached[0]);
    });
    const w = await mountSection();
    expect(w.find(TITLE).exists()).toBe(false);

    await w.find('[data-test="alert-autoresolve-add-use-saved"]').trigger("click");
    expect(w.find(TITLE).text()).toBe("Use a saved AutoResolve");
    await w.find(picker("option-s-scale")).trigger("click");
    await w.find(picker("attach")).trigger("click");
    await flushPromises();

    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-scale", { alert_id: "a-5xx", kind: "alert" }],
    ]);
    expect(w.find(TITLE).exists()).toBe(false);
    expect(w.find(row("s-scale")).exists()).toBe(true);
  });

  it("a refused pick stays in the picker with the server's sentence", async () => {
    saved = [SCALE];
    service.addSavedTrigger.mockRejectedValue(
      autoresolveRefusal(403, "You cannot update this alert."),
    );
    const w = await mountSection();

    await w.find('[data-test="alert-autoresolve-add-use-saved"]').trigger("click");
    await w.find(picker("option-s-scale")).trigger("click");
    await w.find(picker("attach")).trigger("click");
    await flushPromises();

    expect(w.find(picker("refusal")).text()).toBe("You cannot update this alert.");
    expect(w.find(row("s-scale")).exists()).toBe(false);
  });

  it("a swap whose add is refused puts the old link back and stays in the picker", async () => {
    attached = [RESTART];
    saved = [RESTART, SCALE];
    const back = { ...RESTART, triggers: [autoresolveSavedTrigger({ id: "t-back" })] };
    service.removeSavedTrigger.mockImplementation(async () => {
      attached = [];
      return axiosReply({ ...RESTART, triggers: [] });
    });
    service.addSavedTrigger
      .mockRejectedValueOnce(autoresolveRefusal(403, CLUSTER_REFUSAL))
      .mockImplementationOnce(async () => {
        attached = [back];
        return axiosReply(back);
      });
    const w = await mountSection();

    await w.find(row("s1")).find(SWAP).trigger("click");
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
    expect(w.find(picker("refusal")).text()).toBe(CLUSTER_REFUSAL);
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

  it("a swap whose add and put-back are both refused shows the new one as not attached, with Retry", async () => {
    attached = [RESTART];
    saved = [RESTART, SCALE];
    service.removeSavedTrigger.mockImplementation(async () => {
      attached = [];
      return axiosReply({ ...RESTART, triggers: [] });
    });
    service.addSavedTrigger
      .mockRejectedValueOnce(autoresolveRefusal(403, CLUSTER_REFUSAL))
      .mockRejectedValueOnce(autoresolveRefusal(403, "You cannot update this alert."));
    const w = await mountSection();

    await w.find(row("s1")).find(SWAP).trigger("click");
    await w.find(picker("option-s-scale")).trigger("click");
    await w.find(picker("attach")).trigger("click");
    await flushPromises();

    expect(w.find(TITLE).exists()).toBe(false);
    expect(w.find(row("s1")).exists()).toBe(false);
    const failed = w.find(block("not-attached"));
    expect(failed.text()).toContain("Scale checkout workers");
    expect(failed.find(block("not-attached-refusal")).text()).toBe(CLUSTER_REFUSAL);

    service.addSavedTrigger.mockImplementation(async () => {
      attached = [{ ...SCALE, triggers: [autoresolveSavedTrigger({ id: "t-new" })] }];
      return axiosReply(attached[0]);
    });
    await w.find(block("retry")).trigger("click");
    await flushPromises();

    expect(w.find(block("not-attached")).exists()).toBe(false);
    expect(w.find(row("s-scale")).exists()).toBe(true);
  });

  it("Edit opens the saved AutoResolve with the alerts it starts from", async () => {
    attached = [RESTART];
    saved = [RESTART];
    const w = await mountSection();

    await w.find(row("s1")).find(row("edit")).trigger("click");
    await flushPromises();

    expect(w.find(TITLE).text()).toBe("Edit Restart payments pods");
    const startsFrom = w.find('[data-test="alert-form-autoresolve-starts-from"] input');
    expect((startsFrom.element as HTMLInputElement).value).toBe("Gateway 5xx");
  });

  it("an alert that is not saved yet reads the save-first line, with nothing to attach to", async () => {
    const w = await mountSection({ name: "Gateway 5xx" });

    expect(w.find(SAVE_FIRST).text()).toBe(
      "Pick an AutoResolve in Destinations. Once the alert is saved, you can edit or swap it here.",
    );
    expect(w.find(BLOCK).exists()).toBe(false);
    expect(w.find(ADD).exists()).toBe(false);
  });

  it.each(["true", "anomaly", "composite"])(
    "draws nothing for an alert of type %s",
    async (isRealTime) => {
      attached = [RESTART];
      const w = await mountSection(ALERT, isRealTime);

      expect(w.find(SECTION).exists()).toBe(false);
    },
  );

  it("follows the alert type as the form changes it", async () => {
    const w = await mountSection({});
    expect(w.find(SAVE_FIRST).exists()).toBe(true);

    await w.setProps({ isRealTime: "true" });
    expect(w.find(SECTION).exists()).toBe(false);

    await w.setProps({ isRealTime: "false" });
    expect(w.find(SAVE_FIRST).exists()).toBe(true);
  });

  it("draws nothing where AutoResolve is off, and reads nothing", async () => {
    store.state.zoConfig = { ...zoConfig, autoresolve_enabled: false };
    attached = [RESTART];
    const w = await mountSection();

    expect(w.find(SECTION).exists()).toBe(false);
    expect(service.listSaved).not.toHaveBeenCalled();
  });

  it("draws nothing for someone AutoResolve refuses", async () => {
    service.listSaved.mockRejectedValue(autoresolveRefusal(403, "Forbidden"));
    const w = await mountSection();

    expect(w.find(SECTION).exists()).toBe(false);
  });
});
