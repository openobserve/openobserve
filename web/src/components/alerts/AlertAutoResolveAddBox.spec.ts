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
import {
  autoresolveRefusal,
  autoresolveSummary,
  makeAutoResolveRouter,
} from "@/test/unit/helpers/alertAutoResolve";
import { queryClient } from "@/composables/query/queryClient";
import OSelect from "@/lib/forms/Select/OSelect.vue";

// vi.mock is hoisted above the imports, so its factory has to load the helper itself.
vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { getSummary: vi.fn() } });
});

const { adminRole } = vi.hoisted(() => ({ adminRole: vi.fn(() => false) }));
vi.mock("@/utils/orgAdmin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/orgAdmin")>()),
  isOrgAdmin: adminRole,
}));

import autoresolve, {
  type AutoResolveSaved,
  type AutoResolveSummary,
} from "@/services/autoresolve";
import { autoresolveSaved, autoresolveSavedTrigger } from "@/test/unit/fixtures/autoresolveSaved";
import type { AlertAutoResolveTarget } from "@/utils/autoresolve/alertAutoResolve";
import AlertAutoResolveAddBox from "./AlertAutoResolveAddBox.vue";

const service = vi.mocked(autoresolve);
const router = makeAutoResolveRouter();

const ALERT: AlertAutoResolveTarget = { id: "a-5xx", name: "Gateway 5xx", creates_incident: false };
const OPENS_INCIDENTS: AlertAutoResolveTarget = { ...ALERT, creates_incident: true };
const MCPS_KEY = "o2:alertAutoResolveMcps:example@gmail.com:default";
const GOAL = "Roll back the last deploy if the errors began after it.";
const ONE_MCP = { connections: [{ id: "c1", name: "Cluster", can_approve: true }] };
const RUNNER = autoresolveSaved({
  id: "s-runner",
  name: "Restart payments pods",
  triggers: [autoresolveSavedTrigger({ id: "t-runner" })],
});

type Box = VueWrapper<InstanceType<typeof AlertAutoResolveAddBox>>;

const sel = (name: string) => `[data-test="alert-autoresolve-add-${name}"]`;
const text = (w: Box, name: string) => w.find(sel(name)).text().replace(/\s+/g, " ");

let wrapper: Box | undefined;

const mountBox = async (
  options: {
    alert?: AlertAutoResolveTarget;
    /** "pending" for a summary that has not answered yet. */
    summary?: Partial<AutoResolveSummary> | "pending";
    /** Every saved AutoResolve of the org. */
    saved?: AutoResolveSaved[];
    /** The ones that start from the alert. */
    attached?: AutoResolveSaved[];
    props?: Record<string, unknown>;
  } = {},
) => {
  if (options.summary === "pending") service.getSummary.mockReturnValue(new Promise(() => {}));
  else {
    service.getSummary.mockResolvedValue(
      axiosReply(autoresolveSummary(options.summary ?? ONE_MCP)),
    );
  }
  service.listSaved.mockImplementation(async (_org, filter) =>
    axiosReply({ autoresolve: filter?.alertId ? (options.attached ?? []) : (options.saved ?? []) }),
  );
  wrapper = mount(AlertAutoResolveAddBox, {
    props: { alert: options.alert ?? ALERT, ...options.props },
    attachTo: document.body,
    global: { plugins: [i18n, store, router], provide: { store } },
  });
  await flushPromises();
  return wrapper;
};

const type = (w: Box, goal: string) => w.find(`${sel("goal")} textarea`).setValue(goal);
const add = async (w: Box) => {
  await w.vm.add();
  await flushPromises();
};

afterEach(() => {
  wrapper?.unmount();
  queryClient.clear();
  adminRole.mockReturnValue(false);
  window.localStorage.removeItem(MCPS_KEY);
  vi.clearAllMocks();
});

describe("AlertAutoResolveAddBox", () => {
  it("offers three suggestions until text is typed; a click fills the box", async () => {
    const w = await mountBox();

    expect(text(w, "lead")).toBe(
      "It looks for the cause when the alert fires. It asks in Slack before it changes anything.",
    );
    expect(w.find(sel("approval")).exists()).toBe(false);
    expect(w.find(`${sel("goal")} textarea`).attributes("placeholder")).toBe(
      "Describe how to fix it, for example: restart the payments-api deployment if its pods are crash-looping",
    );
    expect(w.findAll(sel("suggestion")).map((s) => s.text())).toEqual([
      "Find why this alert fired and fix it",
      "Roll back the last deploy if this began after it",
      "Restart what is failing and check it recovers",
    ]);
    expect(w.find(sel("line")).exists()).toBe(false);
    expect(w.vm.canAdd).toBe(false);

    await w.findAll(sel("suggestion"))[1].trigger("click");

    expect((w.find(`${sel("goal")} textarea`).element as HTMLTextAreaElement).value).toBe(
      "Roll back the last deploy if this began after it",
    );
    expect(w.find(sel("suggestions")).exists()).toBe(false);
    expect(w.vm.canAdd).toBe(true);
  });

  it("says what Add will do, under the alert's name", async () => {
    const w = await mountBox();
    await type(w, GOAL);

    expect(text(w, "line")).toBe(
      "Add creates Gateway 5xx Rename and attaches it. It runs each time this alert fires.",
    );
  });

  it("says the run follows the analysis on an alert that opens incidents", async () => {
    const w = await mountBox({ alert: OPENS_INCIDENTS });
    await type(w, GOAL);

    expect(text(w, "line")).toBe(
      "Add creates Gateway 5xx Rename and attaches it. This alert opens incidents, so it runs after each incident's analysis.",
    );
  });

  it("numbers the name while a saved AutoResolve has it", async () => {
    const w = await mountBox({
      saved: [
        autoresolveSaved({ name: "Gateway 5xx" }),
        autoresolveSaved({ name: "Gateway 5xx 2" }),
      ],
    });
    await type(w, GOAL);

    expect(w.find(sel("name")).text()).toBe("Gateway 5xx 3");
  });

  it.each([
    ["Enter keeps the new name", "keydown", { key: "Enter" }, "Gateway rollback"],
    ["a click outside keeps the new name", "blur", {}, "Gateway rollback"],
    ["Esc puts the name back", "keydown", { key: "Escape" }, "Gateway 5xx"],
  ])("Rename: %s", async (_case, event, init, kept) => {
    const w = await mountBox();
    await type(w, GOAL);

    await w.find(sel("rename")).trigger("click");
    const field = w.find(`${sel("name-input")} input`);
    expect((field.element as HTMLInputElement).value).toBe("Gateway 5xx");
    await field.setValue("Gateway rollback");
    await field.trigger(event, init);

    expect(w.find(sel("name-input")).exists()).toBe(false);
    expect(w.find(sel("name")).text()).toBe(kept);
  });

  it("Add saves the goal with its name, MCPs and a link to the alert, then clears the box", async () => {
    const created = autoresolveSaved({ id: "s-new", name: "Gateway 5xx" });
    service.createSaved.mockResolvedValue(axiosReply(created));
    const w = await mountBox();
    await type(w, `  ${GOAL}  `);

    await add(w);

    expect(service.createSaved.mock.calls).toEqual([
      [
        "default",
        {
          name: "Gateway 5xx",
          goal: GOAL,
          connection_ids: ["c1"],
          triggers: [{ alert_id: "a-5xx", kind: "alert" }],
          from_run_id: null,
        },
      ],
    ]);
    expect(w.emitted("added")).toEqual([[created]]);
    expect((w.find(`${sel("goal")} textarea`).element as HTMLTextAreaElement).value).toBe("");
    expect(w.find(sel("suggestions")).exists()).toBe(true);
  });

  it("Add saves under the name the person gave it", async () => {
    service.createSaved.mockResolvedValue(axiosReply(autoresolveSaved()));
    const w = await mountBox();
    await type(w, GOAL);
    await w.find(sel("rename")).trigger("click");
    await w.find(`${sel("name-input")} input`).setValue("Gateway rollback");

    await add(w);

    expect(service.createSaved.mock.calls[0][1]).toMatchObject({ name: "Gateway rollback" });
  });

  it("a name the server finds taken is said under the name, and the text stays", async () => {
    service.createSaved.mockRejectedValue(
      autoresolveRefusal(409, "An AutoResolve with this name already exists."),
    );
    const w = await mountBox();
    await type(w, GOAL);

    await add(w);

    expect(w.find(sel("name-error")).text()).toBe("An AutoResolve with this name already exists.");
    expect(w.find(sel("refusal")).exists()).toBe(false);
    expect((w.find(`${sel("goal")} textarea`).element as HTMLTextAreaElement).value).toBe(GOAL);
    expect(w.emitted("added")).toBeUndefined();
  });

  it("a typed name that is taken is said before anything is sent", async () => {
    const w = await mountBox({ saved: [autoresolveSaved({ name: "Restart payments pods" })] });
    await type(w, GOAL);
    await w.find(sel("rename")).trigger("click");
    await w.find(`${sel("name-input")} input`).setValue("Restart payments pods");

    await add(w);

    expect(w.find(sel("name-error")).text()).toBe("An AutoResolve with this name already exists.");
    expect(service.createSaved).not.toHaveBeenCalled();
  });

  it("any other refusal is said under the box as the server wrote it", async () => {
    service.createSaved.mockRejectedValue(
      autoresolveRefusal(403, "You need permission to make changes through the Cluster MCP."),
    );
    const w = await mountBox();
    await type(w, GOAL);

    await add(w);

    expect(w.find(sel("refusal")).text()).toBe(
      "You need permission to make changes through the Cluster MCP.",
    );
    expect(w.find(sel("name-error")).exists()).toBe(false);
  });

  it("an alert that opens incidents and already runs one offers Swap instead of Add", async () => {
    const w = await mountBox({ alert: OPENS_INCIDENTS, attached: [RUNNER] });
    await type(w, GOAL);

    expect(text(w, "only-one")).toContain(
      "This alert opens incidents, and Restart payments pods already runs after each incident analysis. Each incident gets one run, so this alert can run only one AutoResolve.",
    );
    expect(w.find(sel("line")).exists()).toBe(false);
    expect(w.vm.canAdd).toBe(false);

    await add(w);
    expect(service.createSaved).not.toHaveBeenCalled();

    await w.find(sel("cancel")).trigger("click");
    expect(w.find(sel("only-one")).exists()).toBe(false);
    expect((w.find(`${sel("goal")} textarea`).element as HTMLTextAreaElement).value).toBe("");
  });

  // The typed goal on an alert that opens incidents and already runs RUNNER, about to be swapped.
  const swapping = async (saved: AutoResolveSaved[] = []) => {
    const w = await mountBox({ alert: OPENS_INCIDENTS, attached: [RUNNER], saved });
    await type(w, GOAL);
    return w;
  };
  const swap = async (w: Box) => {
    await w.find(sel("swap-instead")).trigger("click");
    await flushPromises();
  };
  const NEW = autoresolveSaved({ id: "s-new" });
  const THIS_ALERT = { alert_id: "a-5xx", kind: "alert" };

  it("Swap instead saves the new one, removes the running one's link, then attaches the new one", async () => {
    service.createSaved.mockResolvedValue(axiosReply(NEW));
    service.removeSavedTrigger.mockResolvedValue(axiosReply(autoresolveSaved({ id: "s-runner" })));
    service.addSavedTrigger.mockResolvedValue(axiosReply(NEW));
    const w = await swapping();

    await swap(w);

    // The server allows the alert one AutoResolve, so the new one is saved with no link first.
    expect(service.createSaved.mock.calls[0][1]).toMatchObject({ goal: GOAL, triggers: [] });
    expect(service.removeSavedTrigger.mock.calls).toEqual([["default", "s-runner", "t-runner"]]);
    expect(service.addSavedTrigger.mock.calls).toEqual([["default", "s-new", THIS_ALERT]]);
    const order = [service.createSaved, service.removeSavedTrigger, service.addSavedTrigger].map(
      (call) => call.mock.invocationCallOrder[0],
    );
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(service.deleteSaved).not.toHaveBeenCalled();
    expect(w.emitted("added")).toHaveLength(1);
  });

  it("Swap instead with a typed name that is taken says so under the box and changes nothing", async () => {
    // The name is typed before the box learns the alert already runs one; the notice then hides it.
    const saved = [autoresolveSaved({ name: "Restart payments pods" })];
    const w = await mountBox({ alert: OPENS_INCIDENTS, saved });
    await type(w, GOAL);
    await w.find(sel("rename")).trigger("click");
    await w.find(`${sel("name-input")} input`).setValue("Restart payments pods");
    await w.find(`${sel("name-input")} input`).trigger("keydown", { key: "Enter" });
    service.listSaved.mockImplementation(async (_org, filter) =>
      axiosReply({ autoresolve: filter?.alertId ? [RUNNER] : saved }),
    );
    await queryClient.refetchQueries();
    await flushPromises();

    await swap(w);

    expect(w.find(sel("refusal")).text()).toBe("An AutoResolve with this name already exists.");
    expect(service.createSaved).not.toHaveBeenCalled();
    expect(service.removeSavedTrigger).not.toHaveBeenCalled();
  });

  it("Swap instead keeps the running one when the new one cannot be saved", async () => {
    service.createSaved.mockRejectedValue(
      autoresolveRefusal(409, "An AutoResolve with this name already exists."),
    );
    const w = await swapping();

    await swap(w);

    expect(service.removeSavedTrigger).not.toHaveBeenCalled();
    expect(service.addSavedTrigger).not.toHaveBeenCalled();
    expect(w.find(sel("refusal")).text()).toBe("An AutoResolve with this name already exists.");
    expect(w.emitted("added")).toBeUndefined();
  });

  it("Swap instead takes the new one back when the running one's link cannot be removed", async () => {
    service.createSaved.mockResolvedValue(axiosReply(NEW));
    service.removeSavedTrigger.mockRejectedValue(
      autoresolveRefusal(403, "You cannot update this alert."),
    );
    service.deleteSaved.mockResolvedValue(axiosReply({}));
    const w = await swapping();

    await swap(w);

    expect(service.addSavedTrigger).not.toHaveBeenCalled();
    expect(service.deleteSaved.mock.calls).toEqual([["default", "s-new"]]);
    expect(w.find(sel("refusal")).text()).toBe("You cannot update this alert.");
    expect(w.emitted("added")).toBeUndefined();
  });

  it("Swap instead puts the running one back when the new one cannot be attached", async () => {
    service.createSaved.mockResolvedValue(axiosReply(NEW));
    service.removeSavedTrigger.mockResolvedValue(axiosReply(autoresolveSaved({ id: "s-runner" })));
    service.addSavedTrigger
      .mockRejectedValueOnce(autoresolveRefusal(400, "The chosen alert no longer exists."))
      .mockResolvedValueOnce(axiosReply(RUNNER));
    service.deleteSaved.mockResolvedValue(axiosReply({}));
    const w = await swapping();

    await swap(w);

    expect(service.addSavedTrigger.mock.calls).toEqual([
      ["default", "s-new", THIS_ALERT],
      ["default", "s-runner", THIS_ALERT],
    ]);
    expect(service.deleteSaved.mock.calls).toEqual([["default", "s-new"]]);
    expect(w.find(sel("refusal")).text()).toBe("The chosen alert no longer exists.");
    expect(w.emitted("added")).toBeUndefined();
  });

  it("a paused link or an incident link does not take the alert's one run", async () => {
    const paused = autoresolveSaved({
      triggers: [autoresolveSavedTrigger({ enabled: false })],
    });
    const suggested = autoresolveSaved({
      id: "s2",
      triggers: [autoresolveSavedTrigger({ id: "t-2", kind: "incident" })],
    });
    const w = await mountBox({ alert: OPENS_INCIDENTS, attached: [paused, suggested] });
    await type(w, GOAL);

    expect(w.find(sel("only-one")).exists()).toBe(false);
    expect(w.find(sel("line")).exists()).toBe(true);
  });

  it.each([
    [
      "the org has no MCP the person may act through",
      { connections: [{ id: "c1", name: "Cluster", can_approve: false }] },
      ALERT,
      "No MCPs you can use. Ask an admin for access in IAM › Roles.",
    ],
    [
      "this region does not run alerts",
      { triggers_fire_here: false },
      ALERT,
      "This region does not run alerts and incidents, so AutoResolves attached here do not run. AutoResolves are saved per region: open this alert in the region that runs alerts to see or attach the ones that run.",
    ],
    [
      "the alert is real-time, anomaly or composite",
      {},
      { ...ALERT, unsupported: true },
      "AutoResolve starts from scheduled alerts. A real-time, anomaly or composite alert cannot start one.",
    ],
  ])("says so in place of the box when %s", async (_case, summary, alert, sentence) => {
    const w = await mountBox({ summary, alert });

    expect(text(w, "state")).toBe(sentence);
    expect(w.find(sel("goal")).exists()).toBe(false);
    expect(w.vm.canAdd).toBe(false);
  });

  it.each([
    ["Slack approval is off", { slack_approval_available: false }],
    ["Slack approval is on but no approvals channel is chosen", { has_slack_channel: false }],
  ])("offers the box and says approvals show on the run page when %s", async (_case, slack) => {
    service.createSaved.mockResolvedValue(axiosReply(autoresolveSaved()));
    const w = await mountBox({ summary: { ...ONE_MCP, ...slack } });

    expect(text(w, "lead")).toBe(
      "It looks for the cause when the alert fires. It asks before it changes anything.",
    );
    expect(text(w, "approval")).toBe(
      "Approvals show on the run page in OpenObserve. Set up Slack to get them in Slack too.",
    );
    expect(w.find(sel("state")).exists()).toBe(false);

    await type(w, GOAL);
    expect(w.vm.canAdd).toBe(true);
    await add(w);

    expect(service.createSaved.mock.calls[0][1]).toMatchObject({
      goal: GOAL,
      triggers: [{ alert_id: "a-5xx", kind: "alert" }],
    });
  });

  it("does not say where approval is asked before the summary answers", async () => {
    const w = await mountBox({ summary: "pending" });

    expect(text(w, "lead")).toBe(
      "It looks for the cause when the alert fires. It asks before it changes anything.",
    );
    expect(w.find(sel("approval")).exists()).toBe(false);
  });

  it("starts with the MCPs the person chose last time, and keeps a new choice", async () => {
    window.localStorage.setItem(MCPS_KEY, JSON.stringify(["c2", "c-gone"]));
    service.createSaved.mockResolvedValue(axiosReply(autoresolveSaved()));
    const w = await mountBox({ summary: {} });
    await type(w, GOAL);

    await add(w);
    expect(service.createSaved.mock.calls[0][1]).toMatchObject({ connection_ids: ["c2"] });

    w.findComponent(OSelect).vm.$emit("update:modelValue", ["c2", "c1"]);
    await flushPromises();
    expect(JSON.parse(window.localStorage.getItem(MCPS_KEY) ?? "null")).toEqual(["c2", "c1"]);
  });

  it("with several MCPs and no last choice, Add waits for one", async () => {
    const w = await mountBox({ summary: {} });
    await type(w, GOAL);

    expect(w.find(sel("line")).exists()).toBe(false);
    expect(w.find(sel("connections-help")).text()).toBe("Choose at least one MCP.");
    expect(w.vm.canAdd).toBe(false);
  });

  describe("an admin whose org has no MCP", () => {
    const asAdmin = async (saved: AutoResolveSaved[] = []) => {
      adminRole.mockReturnValue(true);
      return mountBox({ summary: { connections: [] }, saved });
    };

    it("gets one prompt to add it, without the lead lines", async () => {
      const w = await asAdmin();

      expect(text(w, "state")).toBe(
        "AutoResolve needs an MCP, for example Kubernetes or GitHub, to find the cause and fix it.",
      );
      expect(w.find(sel("lead")).exists()).toBe(false);
      expect(w.find(sel("mcp")).exists()).toBe(true);
      expect(w.find(sel("use-saved")).exists()).toBe(false);
    });

    it("can pick a saved AutoResolve once the org has one", async () => {
      const w = await asAdmin([RUNNER]);

      await w.find(sel("use-saved")).trigger("click");

      expect(w.emitted("use-saved")).toHaveLength(1);
    });
  });

  it("Use a saved AutoResolve asks the parent for the picker", async () => {
    const w = await mountBox();

    await w.find(sel("use-saved")).trigger("click");

    expect(w.emitted("use-saved")).toHaveLength(1);
  });

  describe("on an alert that has no id until its own save", () => {
    const NEW: AlertAutoResolveTarget = { id: "", name: "Gateway 5xx", creates_incident: false };

    it("says Save creates it, and add writes it for the id the save gave the alert", async () => {
      const created = autoresolveSaved({ id: "s-new", name: "Gateway 5xx" });
      service.createSaved.mockResolvedValue(axiosReply(created));
      const w = await mountBox({ alert: NEW, props: { deferred: true } });
      await type(w, GOAL);

      expect(text(w, "line")).toBe(
        "Save creates Gateway 5xx Rename and attaches it. It runs each time this alert fires.",
      );
      expect(service.createSaved).not.toHaveBeenCalled();

      const result = await w.vm.add("a-new");

      expect(service.createSaved.mock.calls[0][1]).toMatchObject({
        name: "Gateway 5xx",
        goal: GOAL,
        connection_ids: ["c1"],
        triggers: [{ alert_id: "a-new", kind: "alert" }],
      });
      expect(result).toEqual({ saved: created });
    });

    it("hands back the server's sentence when the add is refused", async () => {
      service.createSaved.mockRejectedValue(
        autoresolveRefusal(422, "Cluster was removed. Take it out of this AutoResolve."),
      );
      const w = await mountBox({ alert: NEW, props: { deferred: true } });
      await type(w, GOAL);

      expect(await w.vm.add("a-new")).toEqual({
        refusal: "Cluster was removed. Take it out of this AutoResolve.",
      });
      expect(w.find(`${sel("goal")} textarea`).element).toHaveProperty("value", GOAL);
    });

    it("a name that is taken is a problem before anything is written", async () => {
      const w = await mountBox({
        alert: NEW,
        saved: [RUNNER],
        props: { deferred: true, name: "Restart payments pods" },
      });
      expect(w.vm.problem()).toBeNull();
      await type(w, GOAL);

      expect(w.vm.problem()).toBe("An AutoResolve with this name already exists.");
      expect(await w.vm.add("a-new")).toEqual({
        refusal: "An AutoResolve with this name already exists.",
      });
      expect(service.createSaved).not.toHaveBeenCalled();
    });
  });

  it("fill puts a fix typed before back in the box, without an MCP the org lost", async () => {
    service.createSaved.mockResolvedValue(axiosReply(autoresolveSaved()));
    const w = await mountBox({ summary: {} });

    w.vm.fill({ goal: GOAL, connectionIds: ["c2", "c-gone"], name: "Roll back payments" });
    await flushPromises();

    expect(w.find(`${sel("goal")} textarea`).element).toHaveProperty("value", GOAL);
    expect(text(w, "name")).toBe("Roll back payments");
    await add(w);
    expect(service.createSaved.mock.calls[0][1]).toMatchObject({
      name: "Roll back payments",
      connection_ids: ["c2"],
    });
  });
});
