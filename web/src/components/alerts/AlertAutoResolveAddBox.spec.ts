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
import {
  noAlertAutoResolvePending,
  type AlertAutoResolveTarget,
} from "@/utils/autoresolve/alertAutoResolve";
import AlertAutoResolveAddBox from "./AlertAutoResolveAddBox.vue";

const service = vi.mocked(autoresolve);
const router = makeAutoResolveRouter();

const ALERT: AlertAutoResolveTarget = { id: "a-5xx", name: "Gateway 5xx", creates_incident: false };
const OPENS_INCIDENTS: AlertAutoResolveTarget = { ...ALERT, creates_incident: true };
const GOAL = "Roll back the last deploy if the errors began after it.";
const NAME = "Roll back last deploy";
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
    /** The MCPs already chosen; the box itself chooses none. */
    mcps?: string[];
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
    props: {
      alert: options.alert ?? ALERT,
      initial: { ...noAlertAutoResolvePending(), connectionIds: options.mcps ?? ["c1"] },
      ...options.props,
    },
    attachTo: document.body,
    global: { plugins: [i18n, store, router], provide: { store } },
  });
  await flushPromises();
  return wrapper;
};

const pickSaved = async (w: Box, ...ids: string[]) => {
  w.findAllComponents(OSelect)
    .find((one) => one.attributes("data-test") === "alert-autoresolve-add-saved")
    ?.vm.$emit("update:modelValue", ids);
  await flushPromises();
};
const open = async (w: Box) => {
  if (w.find(sel("goal")).exists()) return;
  await w.find(sel("new")).trigger("click");
  await flushPromises();
};
/** Opens the fields when they are closed, and types a fix with its name. */
const type = async (w: Box, goal: string, name = NAME) => {
  await open(w);
  await w.find(`${sel("goal")} textarea`).setValue(goal);
  await nameField(w).setValue(name);
};
const nameField = (w: Box) => w.find<HTMLInputElement>(`${sel("name")} input`);
const add = async (w: Box) => {
  await w.vm.add();
  await flushPromises();
};

afterEach(() => {
  wrapper?.unmount();
  queryClient.clear();
  adminRole.mockReturnValue(false);
  vi.clearAllMocks();
});

describe("AlertAutoResolveAddBox", () => {
  it("shows every field of the first fix from the start, and typing adds or removes none", async () => {
    const w = await mountBox();
    const fields = () => w.findAll(`${sel("editor")} [data-o-setting-row]`).length;

    expect(fields()).toBe(3);
    expect(w.find(sel("saved")).exists()).toBe(true);
    expect(w.find(sel("lead")).exists()).toBe(false);
    expect(w.find('[aria-label^="Say what to check and what to do about it"]').exists()).toBe(true);
    expect(w.vm.canAdd).toBe(false);

    await type(w, GOAL);
    expect(fields()).toBe(3);
    expect(w.vm.canAdd).toBe(true);

    await type(w, "", "");
    expect(fields()).toBe(3);
  });

  it("a new alert's fields are open from the start also when the org has saved ones", async () => {
    const w = await mountBox({ alert: { ...ALERT, id: "" }, saved: [RUNNER] });

    expect(w.find(sel("editor")).exists()).toBe(true);
  });

  it("an alert that has one already starts with the fields closed behind Add another", async () => {
    const w = await mountBox({ attached: [RUNNER] });
    expect(text(w, "new")).toBe("Add another");
    expect(w.find(sel("editor")).exists()).toBe(false);

    await open(w);

    expect(w.find(sel("editor")).exists()).toBe(true);
  });

  it("never fills the name in, and a fix without one is not added but says so", async () => {
    const w = await mountBox();
    await type(w, GOAL, "");
    expect(nameField(w).element.value).toBe("");
    expect(text(w, "name")).not.toContain("Enter a name.");

    await add(w);

    expect(service.createSaved).not.toHaveBeenCalled();
    expect(text(w, "name")).toContain("Enter a name.");
  });

  it("a name another AutoResolve has is said at the field and not added", async () => {
    const w = await mountBox({ saved: [autoresolveSaved({ name: "Nightly restart" })] });
    await type(w, GOAL, "Nightly restart");

    expect(text(w, "name")).toContain("Another AutoResolve has this name.");
    expect(w.vm.canAdd).toBe(false);
  });

  it("Add saves the goal with its name, MCPs and a link to the alert, then clears the box", async () => {
    const created = autoresolveSaved({ id: "s-new", name: NAME });
    service.createSaved.mockResolvedValue(axiosReply(created));
    const w = await mountBox();
    await type(w, `  ${GOAL}  `);

    await add(w);

    expect(service.createSaved.mock.calls).toEqual([
      [
        "default",
        {
          name: NAME,
          goal: GOAL,
          connection_ids: ["c1"],
          triggers: [{ alert_id: "a-5xx", kind: "alert" }],
          from_run_id: null,
        },
      ],
    ]);
    expect(w.emitted("added")).toEqual([[created]]);
    expect(w.find(`${sel("goal")} textarea`).element).toHaveProperty("value", "");
  });

  it("a name the server finds taken is said, and the text stays", async () => {
    service.createSaved.mockRejectedValue(
      autoresolveRefusal(409, "An AutoResolve with this name already exists."),
    );
    const w = await mountBox();
    await type(w, GOAL);

    await add(w);

    expect(w.find(sel("refusal")).text()).toBe("An AutoResolve with this name already exists.");
    expect((w.find(`${sel("goal")} textarea`).element as HTMLTextAreaElement).value).toBe(GOAL);
    expect(w.emitted("added")).toBeUndefined();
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
  });

  it("an alert that opens incidents and already runs one offers Swap instead of Add", async () => {
    const w = await mountBox({ alert: OPENS_INCIDENTS, attached: [RUNNER] });
    await type(w, GOAL);

    expect(text(w, "only-one")).toContain(
      "This alert opens incidents, and Restart payments pods already runs after each incident analysis. Each incident gets one run, so this alert can run only one AutoResolve.",
    );
    expect(w.vm.canAdd).toBe(false);

    await add(w);
    expect(service.createSaved).not.toHaveBeenCalled();

    await w.find(sel("cancel")).trigger("click");
    expect(w.find(sel("only-one")).exists()).toBe(false);
    expect(w.find(sel("editor")).exists()).toBe(false);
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

  it("the one-run warning comes with the fields, and Swap says what is missing", async () => {
    const w = await mountBox({ alert: OPENS_INCIDENTS, attached: [RUNNER] });
    await open(w);
    expect(w.find(sel("only-one")).exists()).toBe(true);

    await type(w, GOAL, "");
    await swap(w);

    expect(service.createSaved).not.toHaveBeenCalled();
    expect(text(w, "name")).toContain("Enter a name.");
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
    const w = await mountBox({ summary: { ...ONE_MCP, ...slack }, props: { lead: true } });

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
    const w = await mountBox({ summary: "pending", props: { lead: true } });

    expect(text(w, "lead")).toBe(
      "It looks for the cause when the alert fires. It asks before it changes anything.",
    );
    expect(w.find(sel("approval")).exists()).toBe(false);
  });

  it("chooses no MCP by itself, and Add waits for one", async () => {
    const w = await mountBox({ mcps: [] });
    await open(w);
    expect(text(w, "connections-help")).toBe("The systems it can look at and change.");
    expect(w.find('[aria-label^="An MCP is a toolset that connects AutoResolve"]').exists()).toBe(
      true,
    );

    await type(w, GOAL);

    expect(text(w, "connections-help")).toBe("Choose at least one MCP.");
    expect(w.vm.canAdd).toBe(false);
  });

  it("drops an MCP a draft kept once the org has lost it", async () => {
    const w = await mountBox({ mcps: ["c1", "c-gone"] });

    expect(w.emitted("change")?.at(-1)).toMatchObject([{ connectionIds: ["c1"] }]);
  });

  describe("a saved AutoResolve", () => {
    const SCALE = autoresolveSaved({
      id: "s-scale",
      name: "Scale checkout workers",
      goal: "Add checkout workers until the queue drains.",
    });

    it("is always offered, and the open list says when there is none", async () => {
      const w = await mountBox();
      const select = () =>
        w
          .findAllComponents(OSelect)
          .find((one) => one.attributes("data-test") === "alert-autoresolve-add-saved");

      expect(select()?.props()).toMatchObject({ multiple: true, disabled: false, options: [] });
    });

    it("several picks and a typed fix are added together; one refused does not stop the rest", async () => {
      const DISK = autoresolveSaved({ id: "s-disk", name: "Clear full disk" });
      service.createSaved.mockResolvedValue(axiosReply(autoresolveSaved({ id: "s-new" })));
      service.addSavedTrigger
        .mockRejectedValueOnce(autoresolveRefusal(403, "You cannot update this alert."))
        .mockResolvedValueOnce(axiosReply(DISK));
      const w = await mountBox({ saved: [SCALE, DISK] });
      await type(w, GOAL);
      await pickSaved(w, "s-scale", "s-disk");

      await add(w);

      expect(service.createSaved).toHaveBeenCalledTimes(1);
      expect(service.addSavedTrigger.mock.calls.map((call) => call[1])).toEqual([
        "s-scale",
        "s-disk",
      ]);
      expect(text(w, "refusal")).toBe("You cannot update this alert.");
      expect(w.find(`${sel("goal")} textarea`).element).toHaveProperty("value", "");
      expect(w.vm.count).toBe(1);
    });

    it("Add attaches the pick and creates nothing", async () => {
      service.addSavedTrigger.mockResolvedValue(axiosReply(SCALE));
      const w = await mountBox({ saved: [SCALE] });
      await pickSaved(w, "s-scale");
      expect(service.addSavedTrigger).not.toHaveBeenCalled();

      await add(w);

      expect(service.addSavedTrigger.mock.calls).toEqual([
        ["default", "s-scale", { alert_id: "a-5xx", kind: "alert" }],
      ]);
      expect(service.createSaved).not.toHaveBeenCalled();
      expect(w.emitted("added")).toEqual([[SCALE]]);
    });

    it("a refused pick stays picked, with the server's sentence", async () => {
      service.addSavedTrigger.mockRejectedValue(
        autoresolveRefusal(403, "You cannot update this alert."),
      );
      const w = await mountBox({ saved: [SCALE] });
      await pickSaved(w, "s-scale");

      await add(w);

      expect(text(w, "refusal")).toBe("You cannot update this alert.");
      expect(w.vm.canAdd).toBe(true);
    });

    it("Swap instead with a pick that is refused puts the old one back and deletes nothing", async () => {
      service.removeSavedTrigger.mockResolvedValue(axiosReply(RUNNER));
      service.addSavedTrigger
        .mockRejectedValueOnce(autoresolveRefusal(400, "The chosen alert no longer exists."))
        .mockResolvedValueOnce(axiosReply(RUNNER));
      const w = await mountBox({ alert: OPENS_INCIDENTS, attached: [RUNNER], saved: [SCALE] });
      await pickSaved(w, "s-scale");

      await w.find(sel("swap-instead")).trigger("click");
      await flushPromises();

      expect(service.addSavedTrigger.mock.calls.map((call) => call[1])).toEqual([
        "s-scale",
        "s-runner",
      ]);
      expect(service.createSaved).not.toHaveBeenCalled();
      expect(service.deleteSaved).not.toHaveBeenCalled();
    });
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
    });
  });

  describe("on an alert that has no id until its own save", () => {
    const NEW: AlertAutoResolveTarget = { id: "", name: "Gateway 5xx", creates_incident: false };

    it("add writes it for the id the save gave the alert", async () => {
      const created = autoresolveSaved({ id: "s-new", name: NAME });
      service.createSaved.mockResolvedValue(axiosReply(created));
      const w = await mountBox({ alert: NEW });
      await type(w, GOAL);

      expect(service.createSaved).not.toHaveBeenCalled();

      const result = await w.vm.add("a-new");

      expect(service.createSaved.mock.calls[0][1]).toMatchObject({
        name: NAME,
        goal: GOAL,
        connection_ids: ["c1"],
        triggers: [{ alert_id: "a-new", kind: "alert" }],
      });
      expect(result).toEqual({ fixes: [], picks: [] });
      expect(w.emitted("added")).toEqual([[created]]);
    });

    const rowsOf = (w: Box) =>
      w.findAll('[data-test="alert-autoresolve-draft-row"]').map((row) => row.text());
    const press = async (w: Box, name: string) => {
      await w.find(`[data-test="alert-autoresolve-${name}"]`).trigger("click");
      await flushPromises();
    };
    const pickMcp = async (w: Box) => {
      w.findAllComponents(OSelect)
        .find((one) => one.attributes("data-test") === "alert-autoresolve-add-connections")
        ?.vm.$emit("update:modelValue", ["c1"]);
      await flushPromises();
    };
    const two = async (alert = NEW) => {
      const w = await mountBox({ alert });
      await type(w, "Restart the pods", "Restart");
      await press(w, "add-new");
      await type(w, "Roll back the deploy", "Roll back");
      await pickMcp(w);
      return w;
    };

    it("Add another folds the fix into a row and opens empty fields", async () => {
      const w = await mountBox({ alert: NEW });
      await type(w, "Restart the pods", "Restart");

      await press(w, "add-new");

      expect(rowsOf(w)).toEqual(["RestartCluster"]);
      expect(w.find(`${sel("goal")} textarea`).element).toHaveProperty("value", "");
      expect(nameField(w).element.value).toBe("");
      // Fields left empty are no fix, so the alert's Save is free to go.
      expect(w.vm.holdsSave()).toBe(false);
      expect(w.vm.count).toBe(1);
    });

    it.each([
      ["nothing is typed", "", "", ["c1"], "Describe how to fix it first, then add another."],
      ["no MCP is chosen", GOAL, NAME, [], "Choose at least one MCP."],
      ["it has no name", GOAL, "", ["c1"], "Enter a name."],
    ])("Add another waits and says why while %s", async (_case, goal, name, mcps, why) => {
      const w = await mountBox({ alert: NEW, mcps });
      await type(w, goal, name);

      expect(text(w, "new")).toContain(why);
      await press(w, "add-new");

      expect(rowsOf(w)).toEqual([]);
      expect(w.vm.holdsSave()).toBe(!!goal);
    });

    it("the alert's save writes the rows and the fix still open", async () => {
      service.createSaved.mockResolvedValue(axiosReply(autoresolveSaved()));
      const w = await two();
      expect(w.vm.count).toBe(2);

      await w.vm.add("a-new");

      expect(service.createSaved.mock.calls.map((call) => call[1].name)).toEqual([
        "Restart",
        "Roll back",
      ]);
    });

    it("hands back only the fix that was refused", async () => {
      service.createSaved
        .mockRejectedValueOnce(autoresolveRefusal(409, "An AutoResolve with this name exists."))
        .mockResolvedValueOnce(axiosReply(autoresolveSaved()));
      const w = await two();

      expect(await w.vm.add("a-new")).toEqual({
        fixes: [
          {
            draft: { goal: "Restart the pods", connectionIds: ["c1"], name: "Restart" },
            refusal: "An AutoResolve with this name exists.",
          },
        ],
        picks: [],
      });
    });

    it("a name opens its fix and closes it again with the change kept; Remove takes it out", async () => {
      const w = await two();
      const goal = () => w.find(`${sel("goal")} textarea`);

      await press(w, "draft-toggle");
      // The fix that was open is folded, not lost.
      expect(goal().element).toHaveProperty("value", "Restart the pods");
      expect(rowsOf(w)).toEqual(["RestartCluster", "Roll backCluster"]);

      await nameField(w).setValue("");
      await press(w, "draft-toggle");
      expect(goal().exists()).toBe(true);
      expect(text(w, "name")).toContain("Enter a name.");

      await nameField(w).setValue("Nightly restart");
      await press(w, "draft-toggle");
      expect(goal().exists()).toBe(false);
      expect(rowsOf(w)).toEqual(["Nightly restartCluster", "Roll backCluster"]);

      await press(w, "draft-remove");
      expect(rowsOf(w)).toEqual(["Roll backCluster"]);
    });

    it("a row deleted above the open one leaves the open one in its own place", async () => {
      const w = await two();
      await press(w, "add-new");
      await w.findAll('[data-test="alert-autoresolve-draft-toggle"]')[1].trigger("click");
      await flushPromises();

      await press(w, "draft-remove");
      await nameField(w).setValue("Roll back now");
      await press(w, "draft-toggle");

      expect(rowsOf(w)).toEqual(["Roll back nowCluster"]);
    });

    it("the alert's save writes an opened row once, as its fields hold it", async () => {
      service.createSaved.mockResolvedValue(axiosReply(autoresolveSaved()));
      const w = await two();
      await press(w, "draft-toggle");
      await nameField(w).setValue("Restart now");

      await w.vm.add("a-new");

      expect(service.createSaved.mock.calls.map((call) => call[1].name)).toEqual([
        "Restart now",
        "Roll back",
      ]);
    });

    it("a closed row whose MCP the org lost holds Save and opens to say so", async () => {
      const gone = { goal: GOAL, connectionIds: ["c-gone"], name: NAME };
      const w = await mountBox({
        alert: NEW,
        props: { initial: { ...noAlertAutoResolvePending(), written: [gone] } },
      });

      expect(w.vm.holdsSave()).toBe(true);
      await flushPromises();

      expect(text(w, "connections-help")).toBe("Choose at least one MCP.");
    });

    it("a Save with nothing here leaves the next fields free of errors", async () => {
      const w = await mountBox({ alert: NEW });
      expect(w.vm.holdsSave()).toBe(false);

      await open(w);

      expect(text(w, "name")).not.toContain("Enter a name.");
    });

    it("a draft from before several were allowed keeps its pick", async () => {
      const pick = { id: "s1", name: "Scale", connections: [] };
      const old = { goal: "", connectionIds: [], saved: pick };
      const w = await mountBox({ alert: NEW, props: { initial: old } });

      expect(w.vm.onlyName).toBe("Scale");
    });

    it("an alert that opens incidents takes one, and says why", async () => {
      const w = await mountBox({ alert: { ...NEW, creates_incident: true } });
      await type(w, GOAL);

      expect(text(w, "one-only")).toBe(
        "This alert opens incidents, and each incident gets one run. To use more than one, turn off Open an incident.",
      );
      expect(w.vm.holdsSave()).toBe(false);
      await press(w, "add-new");
      expect(rowsOf(w)).toEqual([]);
    });

    it("Open an incident turned on after two were written holds Save", async () => {
      const w = await two();
      expect(w.vm.holdsSave()).toBe(false);

      await w.setProps({ alert: { ...NEW, creates_incident: true } });

      expect(w.vm.holdsSave()).toBe(true);
      expect(w.find(sel("one-only")).attributes("role")).toBe("alert");
    });

    it("hands back the server's sentence when the add is refused", async () => {
      service.createSaved.mockRejectedValue(
        autoresolveRefusal(422, "Cluster was removed. Take it out of this AutoResolve."),
      );
      const w = await mountBox({ alert: NEW });
      await type(w, GOAL);

      expect(await w.vm.add("a-new")).toMatchObject({
        fixes: [{ refusal: "Cluster was removed. Take it out of this AutoResolve." }],
      });
      expect(w.find(`${sel("goal")} textarea`).element).toHaveProperty("value", GOAL);
    });
  });

  it("fill puts a fix typed before back in the box, without an MCP the org lost", async () => {
    service.createSaved.mockResolvedValue(axiosReply(autoresolveSaved()));
    const w = await mountBox({ summary: {} });

    w.vm.fill({ goal: GOAL, connectionIds: ["c2", "c-gone"], name: NAME });
    await flushPromises();

    expect(w.find(`${sel("goal")} textarea`).element).toHaveProperty("value", GOAL);
    await add(w);
    expect(service.createSaved.mock.calls[0][1]).toMatchObject({
      connection_ids: ["c2"],
    });
  });
});
