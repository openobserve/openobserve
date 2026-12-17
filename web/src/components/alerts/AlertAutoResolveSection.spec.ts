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

// vi.mock is hoisted above the imports, so its factory has to load the helper itself.
vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { getSummary: vi.fn() } });
});

import autoresolve, {
  type AutoResolveSaved,
  type AutoResolveSummary,
} from "@/services/autoresolve";
import { autoresolveSaved, autoresolveSavedTrigger } from "@/test/unit/fixtures/autoresolveSaved";
import { raw } from "@/types/i18n";
import {
  holdAutoResolveNotSaved,
  noAlertAutoResolvePending,
  takeAutoResolveNotSaved,
  type AlertAutoResolvePending,
} from "@/utils/autoresolve/alertAutoResolve";
import AlertAutoResolveSection from "./AlertAutoResolveSection.vue";

const service = vi.mocked(autoresolve);
const router = makeAutoResolveRouter();

const GOAL = "Roll back the last deploy if the errors began after it.";
const REFUSAL = "Cluster was removed. Take it out of this AutoResolve or add it again.";
const ONE_MCP = { connections: [{ id: "c1", name: "Cluster", can_approve: true }] };
const SCALE = autoresolveSaved({
  id: "s-scale",
  name: "Scale checkout workers",
  goal: "Add checkout workers until the queue drains.",
});
const NAME = "Roll back last deploy";
const TYPED: AlertAutoResolvePending = {
  ...noAlertAutoResolvePending(),
  goal: GOAL,
  connectionIds: ["c1"],
  name: NAME,
};
const DRAFT = { goal: GOAL, connectionIds: ["c1"], name: NAME };

type Section = VueWrapper<InstanceType<typeof AlertAutoResolveSection>>;

const sel = (name: string) => `[data-test="alert-autoresolve-section-${name}"]`;
const BOX = '[data-test="alert-autoresolve-add-goal"] textarea';

let wrapper: Section | undefined;
let attached: AutoResolveSaved[] = [];
let saved: AutoResolveSaved[] = [];

const mountSection = async (
  options: {
    alertId?: string;
    pending?: AlertAutoResolvePending;
    summary?: Partial<AutoResolveSummary>;
    createsIncident?: boolean;
  } = {},
) => {
  service.getSummary.mockResolvedValue(axiosReply(autoresolveSummary(options.summary ?? ONE_MCP)));
  service.listRuns.mockResolvedValue(axiosReply({ runs: [], total: 0 }));
  service.listSaved.mockImplementation(async (_org, filter) =>
    axiosReply({ autoresolve: filter?.alertId ? attached : saved }),
  );
  const w: Section = mount(AlertAutoResolveSection, {
    props: {
      alertId: options.alertId ?? "",
      name: "Gateway 5xx",
      createsIncident: options.createsIncident ?? false,
      unsupported: false,
      pending: options.pending ?? noAlertAutoResolvePending(),
      // The form holds it: what the section writes comes back as its prop.
      "onUpdate:pending": (held: AlertAutoResolvePending) => void w.setProps({ pending: held }),
    },
    attachTo: document.body,
    global: {
      plugins: [i18n, store, router],
      provide: { store },
      stubs: { ...dropdownStubs, ...overlayStubs },
    },
  });
  wrapper = w;
  await flushPromises();
  return w;
};

const emitSelect = async (w: Section, name: string, value: unknown) => {
  w.findAllComponents(OSelect)
    .find((one) => one.attributes("data-test") === `alert-autoresolve-add-${name}`)
    ?.vm.$emit("update:modelValue", value);
  await flushPromises();
};
const typeFix = async (w: Section) => {
  await w.find(BOX).setValue(GOAL);
  await w.find('[data-test="alert-autoresolve-add-name"] input').setValue(NAME);
  await emitSelect(w, "connections", ["c1"]);
};
const held = (w: Section) => w.props("pending");

afterEach(() => {
  wrapper?.unmount();
  queryClient.clear();
  window.localStorage.clear();
  vi.clearAllMocks();
  attached = [];
  saved = [];
});

describe("AlertAutoResolveSection on a new alert", () => {
  it("chosen MCPs alone are no edit; a typed fix is held for Save", async () => {
    const w = await mountSection();

    await emitSelect(w, "connections", ["c1"]);
    expect(w.emitted("update:pending")).toBeUndefined();
    expect(w.find(sel("note")).exists()).toBe(false);
    expect(w.vm.saveLine).toBeNull();

    await w.find(BOX).setValue(GOAL);
    await w.find('[data-test="alert-autoresolve-add-name"] input').setValue(NAME);
    await flushPromises();

    expect(held(w)).toEqual(TYPED);
    expect(w.find(sel("note")).text()).toBe("Saves with the alert");
    expect(w.vm.saveLine).toBe(`AutoResolve ${NAME} saves with the alert`);

    await w.find(BOX).setValue("  ");
    await w.find('[data-test="alert-autoresolve-add-name"] input').setValue("");
    await flushPromises();

    expect(held(w)).toEqual(noAlertAutoResolvePending());
    expect(w.vm.saveLine).toBeNull();
  });

  it("opens with the fix its draft kept", async () => {
    const w = await mountSection({ pending: TYPED });

    expect(w.find(BOX).element).toHaveProperty("value", GOAL);
    expect(w.vm.saveLine).toBe(`AutoResolve ${NAME} saves with the alert`);
  });

  it("a saved one that is picked is held for Save, alone or beside the typed fix", async () => {
    saved = [SCALE];
    const w = await mountSection();
    const pick = {
      id: "s-scale",
      name: "Scale checkout workers",
      connections: [{ id: "c1", name: "Cluster" }],
    };

    await emitSelect(w, "saved", ["s-scale"]);

    expect(held(w)).toEqual({ ...noAlertAutoResolvePending(), saved: [pick] });
    expect(w.find(sel("note")).text()).toBe("Saves with the alert");
    expect(w.vm.saveLine).toBe("AutoResolve Scale checkout workers attaches when you save");

    await typeFix(w);

    expect(held(w)).toEqual({ ...TYPED, saved: [pick] });
    expect(w.find(sel("note")).text()).toBe("2 save with the alert");
    expect(w.vm.saveLine).toBe("2 AutoResolves save with the alert");
    expect(w.vm.holdsSave()).toBe(false);
    expect(service.addSavedTrigger).not.toHaveBeenCalled();
  });

  it("opens a draft stored before several were allowed", async () => {
    const old = { goal: GOAL, connectionIds: ["c1"], saved: null };
    const w = await mountSection({ pending: old as unknown as AlertAutoResolvePending });

    // That draft has no name, so Save waits for one.
    expect(w.find(BOX).element).toHaveProperty("value", GOAL);
    expect(w.vm.holdsSave()).toBe(true);
  });

  it("with the alert's new id, creates the typed AutoResolve attached to it", async () => {
    service.createSaved.mockResolvedValue(axiosReply(autoresolveSaved({ id: "s-new" })));
    const w = await mountSection();
    await typeFix(w);

    expect(await w.vm.saveWithAlert("a-new")).toBeNull();

    expect(service.createSaved.mock.calls).toEqual([
      [
        "default",
        {
          name: NAME,
          goal: GOAL,
          connection_ids: ["c1"],
          triggers: [{ alert_id: "a-new", kind: "alert" }],
          from_run_id: null,
        },
      ],
    ]);
    expect(takeAutoResolveNotSaved("a-new")).toBeNull();
  });

  it("with the alert's new id, attaches the saved one that was picked", async () => {
    service.addSavedTrigger.mockResolvedValue(
      axiosReply({ ...SCALE, triggers: [autoresolveSavedTrigger({ alert_id: "a-new" })] }),
    );
    const w = await mountSection({
      pending: {
        ...noAlertAutoResolvePending(),
        saved: [{ id: "s-scale", name: "Scale", connections: [] }],
      },
    });

    expect(await w.vm.saveWithAlert("a-new")).toBeNull();

    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-scale", { alert_id: "a-new", kind: "alert" }],
    ]);
    expect(service.createSaved).not.toHaveBeenCalled();
  });

  it("with nothing typed or picked, the alert's save writes nothing here", async () => {
    const w = await mountSection();

    expect(await w.vm.saveWithAlert("a-new")).toBeNull();

    expect(service.createSaved).not.toHaveBeenCalled();
    expect(service.addSavedTrigger).not.toHaveBeenCalled();
  });

  it("a refusal keeps the typed fix for the alert's edit page, with the server's sentence", async () => {
    service.createSaved.mockRejectedValue(autoresolveRefusal(422, REFUSAL));
    const w = await mountSection();
    await typeFix(w);

    expect(await w.vm.saveWithAlert("a-new")).toBe(REFUSAL);

    expect(takeAutoResolveNotSaved("a-new")).toEqual({
      alertId: "a-new",
      fixes: [{ draft: DRAFT, refusal: REFUSAL }],
      picks: [],
    });
  });

  it("a typed fix with no MCP chosen holds the alert's Save", async () => {
    const w = await mountSection({ summary: {} });
    expect(w.vm.holdsSave()).toBe(false);

    await w.find(BOX).setValue(GOAL);
    await flushPromises();

    expect(w.vm.holdsSave()).toBe(true);
    expect(w.find('[data-test="alert-autoresolve-add-connections-help"]').text()).toBe(
      "Choose at least one MCP.",
    );
  });
});

describe("AlertAutoResolveSection on a saved alert", () => {
  it("shows the alert's rows and says its changes save at once", async () => {
    attached = [autoresolveSaved({ triggers: [autoresolveSavedTrigger()] })];
    const w = await mountSection({ alertId: "a-5xx" });

    expect(w.find(sel("note")).text()).toBe("Changes here save at once");
    expect(service.listSaved).toHaveBeenCalledWith("default", { alertId: "a-5xx" });
    expect(w.find('[data-test="alert-autoresolve-row-s1"]').exists()).toBe(true);
    expect(w.vm.saveLine).toBeNull();
    expect(w.vm.needsLook).toBe(false);
    expect(w.find(sel("add")).exists()).toBe(false);
  });

  it("Add writes the typed fix for this alert at once", async () => {
    service.createSaved.mockResolvedValue(axiosReply(autoresolveSaved({ id: "s-new" })));
    const w = await mountSection({ alertId: "a-5xx" });

    await typeFix(w);
    await w.find(sel("add")).trigger("click");
    await flushPromises();

    expect(service.createSaved.mock.calls[0][1]).toMatchObject({
      goal: GOAL,
      triggers: [{ alert_id: "a-5xx", kind: "alert" }],
    });
    expect(w.emitted("update:pending")).toBeUndefined();
  });

  it("after a save that could not write the typed fix, shows why and puts the text back to retry", async () => {
    holdAutoResolveNotSaved({
      alertId: "a-5xx",
      fixes: [{ draft: DRAFT, refusal: raw(REFUSAL) }],
      picks: [],
    });
    const w = await mountSection({ alertId: "a-5xx" });

    expect(w.vm.needsLook).toBe(true);
    expect(w.find(sel("not-saved")).text()).toContain(NAME);
    expect(w.find(sel("not-saved")).text()).toContain("Not saved");
    expect(w.find(sel("not-saved-refusal")).text()).toBe(REFUSAL);
    expect(w.find(BOX).element).toHaveProperty("value", "");

    await w.find(sel("edit-retry")).trigger("click");
    await flushPromises();

    expect(w.find(sel("not-saved")).exists()).toBe(false);
    expect(w.find(BOX).element).toHaveProperty("value", GOAL);
  });

  it("after a save that could not attach the picked one, lists it as not attached with Retry", async () => {
    holdAutoResolveNotSaved({
      alertId: "a-5xx",
      fixes: [],
      picks: [{ saved: { id: "s-scale", name: "Scale checkout workers" }, refusal: raw(REFUSAL) }],
    });
    service.addSavedTrigger.mockResolvedValue(axiosReply(SCALE));
    // The edit page learns the alert's id only after it has mounted.
    const w = await mountSection();
    await w.setProps({ alertId: "a-5xx" });
    await flushPromises();
    await w.setProps({ name: "Gateway 5xx, EU" });

    const row = w.find('[data-test="alert-autoresolve-block-not-attached"]');
    expect(row.text()).toContain("Scale checkout workers");
    expect(row.text()).toContain(REFUSAL);

    await w.find('[data-test="alert-autoresolve-block-retry"]').trigger("click");
    await flushPromises();

    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-scale", { alert_id: "a-5xx", kind: "alert" }],
    ]);
    expect(w.find('[data-test="alert-autoresolve-block-not-attached"]').exists()).toBe(false);
  });
});
