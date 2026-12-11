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
import { autoresolveSummary } from "@/test/unit/helpers/alertAutoResolve";
import { queryClient } from "@/composables/query/queryClient";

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
import type { AlertAutoResolveTarget } from "@/utils/autoresolve/alertAutoResolve";
import AlertAutoResolvePicker from "./AlertAutoResolvePicker.vue";

const service = vi.mocked(autoresolve);

const ALERT: AlertAutoResolveTarget = { id: "a-5xx", name: "Gateway 5xx", creates_incident: false };
const OPENS_INCIDENTS: AlertAutoResolveTarget = { ...ALERT, creates_incident: true };
const CLUSTER = { id: "c1", name: "Cluster" };
const GITHUB = { id: "c2", name: "github" };
const ARGO = { id: "c3", name: "argocd-prod" };

const RESTART = autoresolveSaved({ id: "s-restart", connections: [CLUSTER, GITHUB] });
const SCALE = autoresolveSaved({
  id: "s-scale",
  name: "Scale checkout workers",
  goal: "Add checkout workers until the queue drains, up to 12.",
  connections: [CLUSTER],
  triggers: [
    autoresolveSavedTrigger({ id: "t-queue", alert_id: "a-queue", alert_name: "Queue depth" }),
  ],
});
const NOT_MINE = autoresolveSaved({
  id: "s-rollback",
  name: "Roll back last deploy",
  connections: [ARGO, GITHUB],
});
const REMOVED_MCP = autoresolveSaved({
  id: "s-removed",
  name: "Uses a removed MCP",
  connections: [{ ...CLUSTER, removed: true }],
});
const ALREADY_HERE = autoresolveSaved({
  id: "s-here",
  name: "Already on this alert",
  connections: [CLUSTER],
  triggers: [autoresolveSavedTrigger({ id: "t-here" })],
});

const sel = (name: string) => `[data-test="alert-autoresolve-picker-${name}"]`;

let wrapper: VueWrapper | undefined;

const mountPicker = async (
  saved: AutoResolveSaved[],
  props: Record<string, unknown> = {},
  summary: Partial<AutoResolveSummary> = {},
  /** The ones that start from the alert. */
  attached: AutoResolveSaved[] = [],
) => {
  service.getSummary.mockResolvedValue(axiosReply(autoresolveSummary(summary)));
  service.listSaved.mockImplementation(async (_org, filter) =>
    axiosReply({ autoresolve: filter?.alertId ? attached : saved }),
  );
  wrapper = mount(AlertAutoResolvePicker, {
    props: { alert: ALERT, ...props },
    attachTo: document.body,
    global: { plugins: [i18n, store], provide: { store } },
  });
  await flushPromises();
  return wrapper;
};

const names = (w: VueWrapper) => w.findAll(sel("name")).map((name) => name.text());

afterEach(() => {
  wrapper?.unmount();
  queryClient.clear();
  vi.clearAllMocks();
});

describe("AlertAutoResolvePicker", () => {
  it("lists only what the person may attach, with name, goal and MCPs", async () => {
    const w = await mountPicker([RESTART, NOT_MINE, REMOVED_MCP, SCALE]);

    expect(names(w)).toEqual(["Restart payments pods", "Scale checkout workers"]);
    expect(w.find(sel("count")).text()).toBe("Saved AutoResolves · 2");
    const row = w.find(sel("row-s-restart"));
    expect(row.find(sel("goal")).text()).toBe("Restart the payments pods that are crash-looping");
    expect(row.findAll(sel("mcp")).map((chip) => chip.text())).toEqual(["Cluster", "github"]);
    expect(w.text()).not.toMatch(/approv/i);
  });

  it("leaves out one that already starts from this alert", async () => {
    const w = await mountPicker([ALREADY_HERE, RESTART]);

    expect(names(w)).toEqual(["Restart payments pods"]);
  });

  it("says which alerts one already starts from, and that attaching adds this one", async () => {
    const w = await mountPicker([RESTART, SCALE]);

    expect(w.find(sel("row-s-restart")).find(sel("also")).exists()).toBe(false);
    expect(w.find(sel("row-s-scale")).find(sel("also")).text()).toBe(
      "Also starts from Queue depth. Attaching adds this alert to it.",
    );
  });

  it("with nothing saved, sends the person back to the text box", async () => {
    const w = await mountPicker([]);

    expect(w.find(sel("none")).text()).toContain("No saved AutoResolves yet");
    expect(w.find(sel("none")).text()).toContain(
      "Type how to fix it in the form. Save creates the first one.",
    );
    expect(w.find(sel("attach")).exists()).toBe(false);

    await w.find(sel("back")).trigger("click");
    expect(w.emitted("back")).toHaveLength(1);
  });

  it("with saved ones the person may not attach, says none can be attached", async () => {
    const w = await mountPicker([NOT_MINE, REMOVED_MCP]);

    expect(w.find(sel("none-attachable")).text()).toBe(
      "None of the saved AutoResolves can be attached by you.",
    );
    expect(w.find(sel("none")).exists()).toBe(false);
    expect(names(w)).toEqual([]);
  });

  it("once one is picked, says what attaching does and Attach hands it to the parent", async () => {
    const w = await mountPicker([RESTART, SCALE]);
    expect(w.find(sel("effect")).exists()).toBe(false);
    expect(w.find(sel("attach")).attributes("disabled")).toBeDefined();

    await w.find(sel("option-s-scale")).trigger("click");

    expect(w.find(sel("effect")).text()).toBe(
      "Attaching runs it each time Gateway 5xx fires. When a firing opens an incident, the run works on that incident.",
    );
    await w.find(sel("attach")).trigger("click");
    expect(w.emitted("attach")).toEqual([[SCALE, null]]);
  });

  it("on an alert that opens incidents, says the run follows each incident's analysis", async () => {
    const w = await mountPicker([RESTART], { alert: { ...ALERT, creates_incident: true } });

    await w.find(sel("option-s-restart")).trigger("click");

    expect(w.find(sel("effect")).text()).toBe(
      "Gateway 5xx opens incidents. Attaching runs it after the analysis of each new incident, with the analysis result.",
    );
  });

  it("a swap says both halves of the change and its button says Swap", async () => {
    const w = await mountPicker([ALREADY_HERE, RESTART], { swapping: ALREADY_HERE });

    await w.find(sel("option-s-restart")).trigger("click");

    const effect = w.find(sel("effect")).text();
    expect(effect).toContain(
      "Removes Already on this alert from this alert. It keeps its other alerts.",
    );
    expect(effect).toContain("Attaches Restart payments pods. It runs each time this alert fires.");
    expect(w.find(sel("attach")).text()).toBe("Swap");
    expect(w.find(sel("only-one")).exists()).toBe(false);

    await w.find(sel("attach")).trigger("click");
    expect(w.emitted("attach")).toEqual([[RESTART, ALREADY_HERE]]);
  });

  it("the search narrows the list by name, goal, MCP or alert", async () => {
    const w = await mountPicker([RESTART, SCALE]);

    await w.find(`${sel("search")} input`).setValue("queue");
    await flushPromises();

    expect(names(w)).toEqual(["Scale checkout workers"]);
    expect(w.find(sel("count")).text()).toBe("Saved AutoResolves · 1");
  });

  it("shows the parent's refusal and Cancel leaves", async () => {
    const w = await mountPicker([RESTART], {
      refusal: "This AutoResolve already starts from this alert.",
    });

    expect(w.find(sel("refusal")).text()).toBe("This AutoResolve already starts from this alert.");
    await w.find(sel("cancel")).trigger("click");
    expect(w.emitted("cancel")).toHaveLength(1);
  });

  it("on an alert that opens incidents and already runs one, a pick offers Swap instead of Attach", async () => {
    const w = await mountPicker([ALREADY_HERE, RESTART], { alert: OPENS_INCIDENTS }, {}, [
      ALREADY_HERE,
    ]);
    expect(service.listSaved).toHaveBeenCalledWith("default", { alertId: "a-5xx" });
    expect(w.find(sel("only-one")).exists()).toBe(false);
    expect(w.find(sel("attach")).exists()).toBe(true);

    await w.find(sel("option-s-restart")).trigger("click");

    expect(w.find(sel("only-one")).text()).toContain(
      "This alert opens incidents, and Already on this alert already runs after each incident analysis. Each incident gets one run, so this alert can run only one AutoResolve.",
    );
    expect(w.find(sel("effect")).exists()).toBe(false);
    expect(w.find(sel("attach")).exists()).toBe(false);
    expect(w.find(sel("cancel")).exists()).toBe(false);

    await w.find(sel("swap-instead")).trigger("click");
    expect(w.emitted("attach")).toEqual([[RESTART, ALREADY_HERE]]);

    await w.find(sel("only-one-cancel")).trigger("click");
    expect(w.emitted("cancel")).toHaveLength(1);
  });

  it.each([
    ["the alert opens no incidents", ALERT, autoresolveSavedTrigger({ id: "t-here" })],
    [
      "the existing link is switched off",
      OPENS_INCIDENTS,
      autoresolveSavedTrigger({ id: "t-here", enabled: false }),
    ],
    [
      "the existing link is only suggested in Slack",
      OPENS_INCIDENTS,
      autoresolveSavedTrigger({ id: "t-here", kind: "incident" }),
    ],
  ])("a pick is attached as usual when %s", async (_case, alert, link) => {
    const here = { ...ALREADY_HERE, triggers: [link] };
    const w = await mountPicker([here, RESTART], { alert }, {}, [here]);

    await w.find(sel("option-s-restart")).trigger("click");

    expect(w.find(sel("only-one")).exists()).toBe(false);
    expect(w.find(sel("effect")).exists()).toBe(true);
    await w.find(sel("attach")).trigger("click");
    expect(w.emitted("attach")).toEqual([[RESTART, null]]);
  });
});
