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

import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { markFullConfigLoaded } from "@/composables/useFullConfigLoad";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import { gt } from "@/types/i18n";
import { mcpCount } from "@/utils/autoresolve/autoresolveText";
import router from "@/test/unit/helpers/router";
import store from "@/test/unit/helpers/store";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { queryClient } from "@/composables/query/queryClient";
import OSelect from "@/lib/forms/Select/OSelect.vue";

vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: { getSummary: vi.fn(), startRun: vi.fn() },
  });
});

vi.mock("@/services/ai_toolsets", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { list: vi.fn() } });
});

import autoresolve from "@/services/autoresolve";
import aiToolsets from "@/services/ai_toolsets";
import AutoResolveHome from "@/views/AutoResolve/AutoResolveHome.vue";
import AutoResolveGoalBox from "./AutoResolveGoalBox.vue";

const START = '[data-test="autoresolve-goal-box-start"]';
const SAVE = '[data-test="autoresolve-goal-box-save"]';
const INPUT = '[data-test="autoresolve-goal-box-input"] textarea';
const REASON = '[data-test="autoresolve-goal-box-reason"]';
const ERROR = '[data-test="autoresolve-goal-box-error"]';
const BELOW = '[data-test="autoresolve-goal-box-below"]';
const ASKS_FIRST = '[data-test="autoresolve-goal-box-asks-first"]';
const CHIPS = '[data-test="autoresolve-goal-box-connection-chips"]';
const ONE = [{ id: "c1", name: "Code host" }];
const THREE = [...ONE, { id: "c2", name: "Cluster" }, { id: "c3", name: "Deploys" }];

let wrapper: VueWrapper | undefined;

const mountBox = (props: Record<string, unknown>) => {
  wrapper = mount(AutoResolveGoalBox, {
    props: {
      modelValue: "",
      starting: false,
      connections: ONE,
      connectionIds: ["c1"],
      maxConnections: 20,
      ...props,
    },
    global: { plugins: [i18n, router] },
  });
  return wrapper;
};

const mountHome = async () => {
  wrapper = mount(AutoResolveHome, {
    global: {
      plugins: [i18n, store, router],
      provide: { store },
      stubs: { AutoResolveRunsTable: true },
    },
  });
  await flushPromises();
  return wrapper;
};

afterEach(() => {
  delete store.state.zoConfig.is_org_admin;
  wrapper?.unmount();
  queryClient.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const summary = (overrides: Record<string, unknown> = {}) =>
  axiosReply({
    connections: [],
    region: "local",
    triggers_fire_here: true,
    slack_approval_available: true,
    max_connections: 20,
    ...overrides,
  });

beforeEach(() => markFullConfigLoaded("default"));

describe("AutoResolveGoalBox", () => {
  it("Start is disabled for an empty goal and emits start with the goal and connections", async () => {
    const w = mountBox({ modelValue: "   " });
    expect(w.find(START).attributes("disabled")).toBeDefined();
    await w.find(START).trigger("click");
    await w.find(INPUT).trigger("keydown", { key: "Enter", ctrlKey: true });
    expect(w.emitted("start")).toBeUndefined();

    await w.setProps({ modelValue: "  Find why checkout fails  " });
    expect(w.find(START).attributes("disabled")).toBeUndefined();
    await w.find(START).trigger("click");
    await w.find(INPUT).trigger("keydown", { key: "Enter", metaKey: true });
    const run = { goal: "Find why checkout fails", connectionIds: ["c1"] };
    expect(w.emitted("start")).toEqual([[run], [run]]);
  });

  it("Save emits save with the goal and connections, only on a page that offers it", async () => {
    const w = mountBox({ modelValue: "  Find why checkout fails  " });
    expect(w.find(SAVE).exists()).toBe(false);

    await w.setProps({ savable: true });
    await w.find(SAVE).trigger("click");
    expect(w.emitted("save")).toEqual([
      [{ goal: "Find why checkout fails", connectionIds: ["c1"] }],
    ]);
    expect(w.emitted("start")).toBeUndefined();
  });

  it("Save and run names the primary action and is refused where Save is, saying why", async () => {
    const w = mountBox({ modelValue: "Fix it", savable: true });
    expect(w.find(START).text()).toBe("Start");

    await w.setProps({ saveAndRun: true });
    expect(w.find(START).text()).toBe("Save and run");
    await w.find(START).trigger("click");
    expect(w.emitted("start")).toEqual([[{ goal: "Fix it", connectionIds: ["c1"] }]]);

    const reason = "You can't approve through the Cluster MCP.";
    await w.setProps({ saveDisabled: true, saveDisabledReason: reason });
    const run = w.find(START);
    expect(run.attributes("aria-disabled")).toBe("true");
    expect(w.find(`[id="${run.attributes("aria-describedby")}"]`).text()).toBe(reason);
    await run.trigger("click");
    await w.find(INPUT).trigger("keydown", { key: "Enter", ctrlKey: true });
    expect(w.emitted("start")).toHaveLength(1);
  });

  it.each([
    ["there is no goal", { modelValue: "   " }, null],
    ["no MCP is chosen", { connections: THREE, connectionIds: [] }, null],
    ["a run is starting", { starting: true }, null],
    [
      "the page refuses it, and says why on the button",
      { saveDisabled: true, saveDisabledReason: "You can't approve through the Cluster MCP." },
      "You can't approve through the Cluster MCP.",
    ],
  ])("Save is unavailable when %s", async (_case, props, reason) => {
    const w = mountBox({ modelValue: "Fix it", savable: true, ...props });
    const save = w.find(SAVE);
    expect(save.attributes("aria-disabled")).toBe("true");
    await save.trigger("click");
    expect(w.emitted("save")).toBeUndefined();
    const described = save.attributes("aria-describedby");
    expect(described ? w.find(`[id="${described}"]`).text() : null).toBe(reason);
  });

  it.each([
    ["one toolset is chosen for the person", ONE, [], 20, ["c1"], null, false],
    ["a few toolsets wait for a choice", THREE, [], 20, undefined, "chooseOne", true],
    ["a choice within the cap can start", THREE, ["c2"], 20, undefined, null, false],
    ["at the cap no more can be chosen", THREE, ["c1", "c2"], 2, undefined, "upTo", false],
  ])("%s", async (_case, connections, ids, cap, preselected, reason, disabled) => {
    const w = mountBox({
      modelValue: "Fix it",
      connections,
      connectionIds: ids,
      maxConnections: cap,
    });
    const emitted = w.emitted("update:connectionIds")?.[0]?.[0] as string[] | undefined;
    expect(emitted).toEqual(preselected);
    if (emitted) await w.setProps({ connectionIds: emitted });
    const expected = reason
      ? i18n.global.t(`autoresolve.connectionPicker.${reason}`, { mcps: mcpCount(cap, gt) })
      : "";
    expect(w.find(REASON).text()).toBe(expected);
    expect(w.find(START).attributes("disabled") !== undefined).toBe(disabled);
    const options = w.findComponent(OSelect).props("options") as {
      value: string;
      disabled: boolean;
    }[];
    expect(options.filter((o) => o.disabled).map((o) => o.value)).toEqual(
      reason === "upTo" ? ["c3"] : [],
    );
  });

  it.each([
    ["an org admin who may create MCPs is offered to add one", true, true, true],
    ["a member who may create MCPs is told to ask an admin", true, false, false],
    ["anyone else is told to ask an admin", false, true, false],
  ])("with no MCPs, %s", async (_case, canCreate, isOrgAdmin, offered) => {
    store.state.zoConfig.is_org_admin = isOrgAdmin;
    const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
    vi.mocked(autoresolve).getSummary.mockResolvedValue(summary());
    vi.mocked(aiToolsets.list).mockResolvedValue(
      axiosReply({ toolsets: [], can_create: canCreate }),
    );
    wrapper = mount(AutoResolveHome, {
      global: {
        plugins: [i18n, store, router],
        provide: { store },
        stubs: { AutoResolveRunsTable: true },
      },
    });
    await flushPromises();

    expect(wrapper.find(INPUT).exists()).toBe(false);
    const said = offered
      ? "emptyState.noAutoResolveConnections.description"
      : "emptyState.noUsable.askAdmin";
    expect(wrapper.text()).toContain(i18n.global.t(said));
    const add = wrapper.find('[data-test="o2-empty-state-action-add-connection"]');
    expect(add.exists()).toBe(offered);
    if (!offered) return;
    await add.trigger("click");
    expect(push).toHaveBeenCalledWith(expect.objectContaining({ name: "aiToolsets" }));
  });

  it("a refused summary shows the server's sentence on the no-access state", async () => {
    const sentence = "AutoResolve needs the AutoResolve permission; ask an org admin.";
    vi.mocked(autoresolve).getSummary.mockRejectedValue({
      response: { status: 403, data: sentence },
    });
    vi.mocked(aiToolsets.list).mockResolvedValue(axiosReply({ toolsets: THREE }));
    wrapper = mount(AutoResolveHome, {
      global: {
        plugins: [i18n, store, router],
        provide: { store },
        stubs: { AutoResolveRunsTable: true },
      },
    });
    await flushPromises();

    expect(wrapper.find('[data-test="autoresolve-home-summary-forbidden"]').text()).toContain(
      sentence,
    );
  });

  it("a refused save runs nothing and keeps its refusal while the reread MCP list drops the refused connection, until the person edits", async () => {
    const gone = "A chosen MCP no longer exists. Choose your MCPs again.";
    const service = vi.mocked(autoresolve);
    service.getSummary.mockResolvedValue(summary());
    service.listSaved.mockResolvedValue(axiosReply({ autoresolve: [] }));
    vi.mocked(aiToolsets.list)
      .mockResolvedValueOnce(axiosReply({ toolsets: THREE }))
      .mockResolvedValue(axiosReply({ toolsets: THREE.filter((c) => c.id !== "c2") }));
    service.createSaved.mockRejectedValue({
      response: { status: 400, data: { code: 400, message: gone } },
    });
    const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
    wrapper = await mountHome();
    // Starting a run needs only read access, so the default list is asked for.
    expect(vi.mocked(aiToolsets.list).mock.calls[0][1]).toEqual({ kind: "mcp", limit: 100000 });
    await wrapper.find(INPUT).setValue("Fix it");
    wrapper.findComponent(OSelect).vm.$emit("update:modelValue", ["c2"]);
    await flushPromises();
    expect(wrapper.find(CHIPS).text()).toContain("Cluster");
    await wrapper.find(START).trigger("click");

    await vi.waitFor(() => expect(wrapper!.find(CHIPS).exists()).toBe(false));
    await flushPromises();
    expect(wrapper.find(`${BELOW} ${ERROR}`).text()).toBe(gone);
    expect(service.runSaved).not.toHaveBeenCalled();
    expect(service.startRun).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(wrapper.find(ASKS_FIRST).exists()).toBe(false);
    expect(wrapper.find(REASON).text()).toBe(
      i18n.global.t("autoresolve.connectionPicker.chooseOne"),
    );

    await wrapper.find(INPUT).setValue("Fix it now");
    expect(wrapper.find(ERROR).exists()).toBe(false);
    expect(wrapper.find(`${BELOW} ${ASKS_FIRST}`).exists()).toBe(true);
  });

  it("Save keeps the goal as a person-started AutoResolve named from it, then opens it", async () => {
    const taken = "An AutoResolve with this name already exists.";
    const service = vi.mocked(autoresolve);
    service.getSummary.mockResolvedValue(
      axiosReply({
        connections: THREE.map((c) => ({ ...c, can_approve: c.id !== "c3" })),
        region: "local",
        triggers_fire_here: true,
        slack_approval_available: true,
        max_connections: 20,
      }),
    );
    service.listSaved
      .mockResolvedValueOnce(axiosReply({ autoresolve: [] }))
      .mockResolvedValue(axiosReply({ autoresolve: [{ id: "s0", name: "Fix it" }] }));
    service.createSaved
      .mockRejectedValueOnce({ response: { status: 409, data: { code: 409, message: taken } } })
      .mockResolvedValue(axiosReply({ id: "s1" }));
    vi.mocked(aiToolsets.list).mockResolvedValue(axiosReply({ toolsets: THREE }));
    const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
    wrapper = mount(AutoResolveHome, {
      global: {
        plugins: [i18n, store, router],
        provide: { store },
        stubs: { AutoResolveRunsTable: true },
      },
    });
    await flushPromises();
    await wrapper.find(INPUT).setValue("Fix it");

    wrapper.findComponent(OSelect).vm.$emit("update:modelValue", ["c2", "c3"]);
    await flushPromises();
    expect(wrapper.find(SAVE).attributes("aria-disabled")).toBe("true");
    expect(wrapper.find(SAVE).text()).toContain(
      i18n.global.t("autoresolve.goalBox.saveCannotApprove", { mcps: "the Deploys MCP" }),
    );

    wrapper.findComponent(OSelect).vm.$emit("update:modelValue", ["c2"]);
    await flushPromises();
    await wrapper.find(SAVE).trigger("click");
    await flushPromises();
    expect(wrapper.find(`${BELOW} ${ERROR}`).text()).toBe(taken);
    expect(push).not.toHaveBeenCalled();

    await wrapper.find(SAVE).trigger("click");
    await flushPromises();
    const body = { goal: "Fix it", connection_ids: ["c2"], from_run_id: null };
    expect(service.createSaved.mock.calls.map(([, sent]) => sent)).toEqual([
      { ...body, name: "Fix it" },
      { ...body, name: "Fix it 2" },
    ]);
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({ name: "autoresolveSaved", params: { id: "s1" } }),
    );
  });

  it("Save and run on the home page saves the goal, runs the saved one, then opens its run", async () => {
    const service = vi.mocked(autoresolve);
    service.getSummary.mockResolvedValue(summary());
    service.listSaved.mockResolvedValue(
      axiosReply({ autoresolve: [{ id: "s0", name: "Fix it" }] }),
    );
    service.createSaved.mockResolvedValue(axiosReply({ id: "s1" }));
    service.runSaved.mockResolvedValue(axiosReply({ run_id: "run-1" }));
    vi.mocked(aiToolsets.list).mockResolvedValue(axiosReply({ toolsets: ONE }));
    const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
    const w = await mountHome();
    expect(w.find(START).text()).toBe("Save and run");

    await w.find(INPUT).setValue("Fix it");
    await w.find(START).trigger("click");
    await flushPromises();
    expect(service.createSaved.mock.calls.map(([, sent]) => sent)).toEqual([
      { name: "Fix it 2", goal: "Fix it", connection_ids: ["c1"], from_run_id: null },
    ]);
    expect(service.runSaved.mock.calls.map(([, id]) => id)).toEqual(["s1"]);
    expect(service.createSaved.mock.invocationCallOrder[0]).toBeLessThan(
      service.runSaved.mock.invocationCallOrder[0],
    );
    expect(service.startRun).not.toHaveBeenCalled();
    expect(push.mock.calls).toEqual([
      [expect.objectContaining({ name: "autoresolveRun", params: { id: "run-1" } })],
    ]);
  });

  it("with Slack approval off, the home page's box takes a goal and Save and run runs it", async () => {
    const service = vi.mocked(autoresolve);
    service.getSummary.mockResolvedValue(
      summary({ slack_approval_available: false, has_slack_channel: false }),
    );
    service.listSaved.mockResolvedValue(axiosReply({ autoresolve: [] }));
    service.createSaved.mockResolvedValue(axiosReply({ id: "s1" }));
    service.runSaved.mockResolvedValue(axiosReply({ run_id: "run-1" }));
    vi.mocked(aiToolsets.list).mockResolvedValue(axiosReply({ toolsets: ONE }));
    vi.spyOn(router, "push").mockResolvedValue(undefined);
    const w = await mountHome();

    expect(w.find(INPUT).attributes("disabled")).toBeUndefined();
    await w.find(INPUT).setValue("Fix it");
    expect(w.find(SAVE).attributes("disabled")).toBeUndefined();
    await w.find(START).trigger("click");
    await flushPromises();

    expect(service.runSaved.mock.calls.map(([, id]) => id)).toEqual(["s1"]);
  });

  it("a run refused after the save keeps the saved one and says so; the next Save or Save and run uses it and saves no copy", async () => {
    const refused = "This AutoResolve already has a run in progress.";
    const service = vi.mocked(autoresolve);
    service.getSummary.mockResolvedValue(summary());
    service.listSaved.mockResolvedValue(axiosReply({ autoresolve: [] }));
    service.createSaved.mockResolvedValue(axiosReply({ id: "s1" }));
    service.runSaved
      .mockRejectedValueOnce({ response: { status: 409, data: { code: 409, message: refused } } })
      .mockResolvedValue(axiosReply({ run_id: "run-1" }));
    vi.mocked(aiToolsets.list).mockResolvedValue(axiosReply({ toolsets: ONE }));
    const push = vi.spyOn(router, "push").mockResolvedValue(undefined);
    const w = await mountHome();
    expect(service.listSaved).toHaveBeenCalledTimes(1);

    await w.find(INPUT).setValue("Fix it");
    await w.find(START).trigger("click");
    await flushPromises();
    expect(w.find(`${BELOW} ${ERROR}`).text()).toBe(
      `The AutoResolve was saved, but it did not start. ${refused}`,
    );
    expect(push).not.toHaveBeenCalled();
    expect(service.deleteSaved).not.toHaveBeenCalled();
    // The Saved tab reads the same list, so it shows the new one.
    expect(service.listSaved).toHaveBeenCalledTimes(2);

    await w.find(SAVE).trigger("click");
    await w.find(START).trigger("click");
    await flushPromises();
    expect(service.createSaved).toHaveBeenCalledTimes(1);
    expect(service.runSaved.mock.calls.map(([, id]) => id)).toEqual(["s1", "s1"]);
    expect(push.mock.calls).toEqual([
      [expect.objectContaining({ name: "autoresolveSaved", params: { id: "s1" } })],
      [expect.objectContaining({ name: "autoresolveRun", params: { id: "run-1" } })],
    ]);
  });
});
