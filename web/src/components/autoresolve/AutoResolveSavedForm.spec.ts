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
import { gt } from "@/types/i18n";
import { mcpCount } from "@/utils/autoresolve/autoresolveText";
import store from "@/test/unit/helpers/store";
import router from "@/test/unit/helpers/router";
import { axiosReply } from "@/test/unit/helpers/mockService";
import { queryClient } from "@/composables/query/queryClient";
import OSelect from "@/lib/forms/Select/OSelect.vue";

vi.mock("@/services/autoresolve", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { createSaved: vi.fn() } });
});
vi.mock("@/services/ai_toolsets", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), { default: { list: vi.fn() } });
});

import autoresolve, {
  type AutoResolveConnectionRef,
  type AutoResolveRun,
} from "@/services/autoresolve";
import aiToolsets from "@/services/ai_toolsets";
import {
  autoresolveOption,
  autoresolveRun,
  autoresolveStep,
} from "@/test/unit/fixtures/autoresolveRun";
import { autoresolveSaved, autoresolveSavedTrigger } from "@/test/unit/fixtures/autoresolveSaved";
import AutoResolveSavedForm from "./AutoResolveSavedForm.vue";

const CONNECTIONS = [
  { id: "c-git", name: "Code host (infra repo)" },
  { id: "c-k8s", name: "Cluster" },
];
const REMOVED_LINE = '[data-test="autoresolve-saved-form-connections-removed"]';
const REMOVED_CHIP = '[data-test="autoresolve-removed-connection"]';
const CHECKOUT = { id: "c-old", name: "checkout-ops", removed: true };

let wrapper: VueWrapper | undefined;

const finishedRun = (
  overrides: Partial<AutoResolveRun> = {},
  extra: AutoResolveConnectionRef[] = [],
) =>
  autoresolveRun({
    state: "worked",
    plan: {
      fingerprint: "fp-1",
      options: [
        autoresolveOption(),
        autoresolveOption({
          id: "B",
          steps: [
            autoresolveStep({ id: "s-b", connection: { id: "c-k8s", name: "Cluster" } }),
            ...extra.map((connection, i) => autoresolveStep({ id: `s-x${i}`, connection })),
          ],
        }),
      ],
      omitted_count: 0,
      omitted_reason: null,
      missing_capability: null,
    },
    chosen_option_id: "B",
    ...overrides,
  });

const mountForm = async (
  props: Record<string, unknown>,
  mcps: unknown = CONNECTIONS,
  canCreate = false,
) => {
  const list = vi.mocked(aiToolsets.list);
  if (mcps instanceof Error) list.mockRejectedValue(mcps);
  else list.mockResolvedValue(axiosReply({ toolsets: mcps, can_create: canCreate }));
  wrapper = mount(AutoResolveSavedForm, {
    props,
    attachTo: document.body,
    global: { plugins: [i18n, store, router], provide: { store } },
  });
  await flushPromises();
  return wrapper;
};

const selects = () => wrapper!.findAllComponents(OSelect);

afterEach(() => {
  wrapper?.unmount();
  queryClient.clear();
  vi.clearAllMocks();
});

const savedWith = (connections: AutoResolveConnectionRef[]) =>
  autoresolveSaved({ id: "sa-1", name: "Fix the gateway", goal: "Fix the gateway.", connections });

describe("AutoResolveSavedForm", () => {
  it("is name, goal and MCPs, prefilled from the run it was saved from", async () => {
    const run = finishedRun({
      trigger: {
        kind: "alert",
        label: "Started by the alert Gateway 5xx",
        by: "the alert Gateway 5xx",
        alert_id: "a-5xx",
      },
    });
    const w = await mountForm({ fromRun: run });

    const goal = w.find('[data-test="autoresolve-saved-form-goal"] textarea');
    expect((goal.element as HTMLTextAreaElement).value).toBe(run.goal);
    expect(selects().map((select) => select.props("modelValue"))).toEqual([["c-k8s"]]);
    expect(w.text()).not.toContain("Runs when");
    // Saving needs Update on each MCP, so the form lists only those.
    expect(aiToolsets.list).toHaveBeenCalledWith(
      "default",
      expect.objectContaining({ kind: "mcp", permission: "update" }),
    );
  });

  // Never an id on screen: a removed connection shows by its last known name, or is left out.
  const DB = { id: "c-db", name: "Database" };
  it.each<[string, Record<string, unknown>, string[], string | null, string | null, string?]>([
    [
      "a run's removed connection is not prefilled",
      { fromRun: finishedRun({}, [CHECKOUT]) },
      ["c-k8s"],
      null,
      "checkout-ops",
    ],
    [
      "a run's own connections are prefilled, except the removed one",
      { fromRun: finishedRun({ connections: [CONNECTIONS[0], CHECKOUT] }) },
      ["c-git"],
      null,
      "checkout-ops",
    ],
    [
      "a run's MCP the person cannot update stays chosen, for the save refusal to name",
      { fromRun: finishedRun({}, [DB]) },
      ["c-k8s", "c-db"],
      null,
      null,
      "Database",
    ],
    [
      "a saved AutoResolve keeps an MCP the person cannot update as a chosen chip",
      { saved: savedWith([CONNECTIONS[0], DB]) },
      ["c-git", "c-db"],
      null,
      null,
      "Database",
    ],
    [
      "a saved AutoResolve marks its removed connection and lets it be taken out",
      { saved: savedWith([CONNECTIONS[0], CHECKOUT]) },
      ["c-git", "c-old"],
      "checkout-ops",
      null,
    ],
  ])("%s", async (_case, props, ids, removed, notFilled, kept) => {
    const w = await mountForm(props);

    expect(selects()[0].props("modelValue")).toEqual(ids);
    const chips = w.find('[data-test="autoresolve-saved-form-connection-chips"]').text();
    expect(chips).not.toMatch(/c-(old|gone|db)/);
    if (kept) expect(chips).toContain(kept);
    const help = w.find('[data-test="autoresolve-saved-form-connections-help"]').text();
    if (notFilled) expect(help).toContain(notFilled);
    expect(w.findAll(REMOVED_LINE)).toHaveLength(removed ? 1 : 0);
    if (!removed) return;
    expect(w.find(REMOVED_LINE).attributes("data-variant")).toBe("error");
    expect(w.find(REMOVED_LINE).text()).toContain(removed);
    expect(w.find(REMOVED_CHIP).text()).toContain(removed);

    await w.find(`${REMOVED_CHIP} button`).trigger("click");
    expect(selects()[0].props("modelValue")).toEqual(["c-git"]);
    expect(w.find(REMOVED_LINE).exists()).toBe(false);
  });

  it.each([
    ["a removed connection turns red", { removed: true }, 1],
    ["a connection that is not MCP stays as it is", {}, 0],
  ])("on a 400 naming a connection, %s", async (_case, flag, removedChips) => {
    vi.mocked(autoresolve).createSaved.mockRejectedValue({
      response: {
        status: 400,
        data: { code: 400, message: "Refused.", connection: { ...CONNECTIONS[1], ...flag } },
      },
    });
    const w = await mountForm({ fromRun: finishedRun() });

    await w.find("form").trigger("submit");
    await vi.waitFor(() =>
      expect(w.find('[data-test="autoresolve-saved-form-refusal"]').exists()).toBe(true),
    );
    expect(w.findAll(REMOVED_CHIP)).toHaveLength(removedChips);
  });

  it.each([
    ["no MCP the person can update", [], false, "autoresolve.connectionPicker.noneYouCanUse"],
    ["none, to a person who may create MCPs", [], true, "autoresolve.connectionPicker.noneYet"],
    ["the MCP list failing", new Error("down"), false, "autoresolve.saved.form.connectionsFailed"],
  ])("says so under the picker for %s", async (_case, mcps, canCreate, key) => {
    const w = await mountForm({ fromRun: finishedRun() }, mcps, canCreate);

    expect(w.find('[data-test="autoresolve-saved-form-connections-help"]').text()).toBe(
      i18n.global.t(key),
    );
  });

  it.each([
    ["a new AutoResolve takes the one MCP on offer", {}, [CONNECTIONS[0]], ["c-git"]],
    ["a new AutoResolve waits for a choice among a few", {}, CONNECTIONS, []],
    [
      "Save as keeps the run's own choice",
      { fromRun: finishedRun({ connections: [CHECKOUT] }) },
      [CONNECTIONS[0]],
      [],
    ],
  ])("%s", async (_case, props, mcps, ids) => {
    await mountForm(props, mcps);

    expect(selects()[0].props("modelValue")).toEqual(ids);
  });

  it("at the cap says so under the connections and disables the other options", async () => {
    const w = await mountForm({ saved: savedWith(CONNECTIONS), maxConnections: 2 }, [
      ...CONNECTIONS,
      { id: "c-db", name: "Database" },
    ]);

    const options = selects()[0].props("options") as { value: string; disabled: boolean }[];
    expect(options.filter((o) => o.disabled).map((o) => o.value)).toEqual(["c-db"]);
    expect(w.find('[data-test="autoresolve-saved-form-connections-help"]').text()).toBe(
      i18n.global.t("autoresolve.connectionPicker.upTo", { mcps: mcpCount(2, gt) }),
    );
  });

  it("saves a new one without links and names the connection a 403 refuses", async () => {
    const service = vi.mocked(autoresolve);
    service.createSaved.mockRejectedValue({
      response: {
        status: 403,
        data: {
          code: 403,
          message: "Refused.",
          connection: { id: "c-k8s", name: "Cluster" },
          approvers: [{ kind: "role", name: "sre" }],
        },
      },
    });
    const run = finishedRun({
      trigger: { kind: "alert", label: "Started by an alert", by: "an alert", alert_id: "a-5xx" },
    });
    const w = await mountForm({ fromRun: run });

    await w.find("form").trigger("submit");
    await vi.waitFor(() =>
      expect(w.find('[data-test="autoresolve-saved-form-refusal"]').exists()).toBe(true),
    );
    expect(service.createSaved.mock.calls).toEqual([
      [
        "default",
        {
          name: run.goal,
          goal: run.goal,
          connection_ids: ["c-k8s"],
          from_run_id: "run-1",
        },
      ],
    ]);
    const refusal = w.find('[data-test="autoresolve-saved-form-refusal"]').text();
    expect(refusal).toContain("Cluster");
    expect(refusal).toContain("Role sre");
  });

  it("an edit sends only the name, goal and MCPs", async () => {
    const service = vi.mocked(autoresolve);
    const saved = savedWith(CONNECTIONS);
    service.updateSaved.mockResolvedValue(axiosReply(saved));
    const w = await mountForm({ saved });

    await w
      .find('[data-test="autoresolve-saved-form-name"] input')
      .setValue("Fix the gateway fast");
    await w.find("form").trigger("submit");
    await vi.waitFor(() => expect(w.emitted("saved")).toEqual([[saved]]));
    expect(service.updateSaved.mock.calls).toEqual([
      [
        "default",
        "sa-1",
        {
          name: "Fix the gateway fast",
          goal: "Fix the gateway.",
          connection_ids: ["c-git", "c-k8s"],
        },
      ],
    ]);
  });

  describe("an AutoResolve that alerts start", () => {
    const VERSION_LINE = '[data-test="autoresolve-saved-form-version-line"]';
    const ALSO_MOVE = '[data-test="autoresolve-saved-form-also-move"]';
    const BODY = {
      name: "Fix the gateway",
      goal: "Fix the gateway.",
      connection_ids: ["c-git", "c-k8s"],
    };
    // Gateway 5xx holds two links, and the last link's alert was deleted.
    const linked = () => ({
      ...savedWith(CONNECTIONS),
      version_n: 3,
      triggers: [
        autoresolveSavedTrigger({ id: "t-fires" }),
        autoresolveSavedTrigger({ id: "t-suggested", kind: "incident" }),
        autoresolveSavedTrigger({ id: "t-p99", alert_id: "a-p99", alert_name: "Latency p99" }),
        autoresolveSavedTrigger({ id: "t-gone", alert_id: "a-gone", alert_name: null }),
      ],
    });
    const box = (alertId: string) =>
      wrapper!.find(`[data-test="autoresolve-saved-form-also-move-${alertId}"] button`);

    it("says the version a save makes and offers each linked alert once, unticked", async () => {
      const w = await mountForm({ saved: linked() });

      expect(w.find(VERSION_LINE).text()).toBe(
        "Save makes version 4. Each alert stays on its version until someone moves it.",
      );
      const boxes = w.findAll(`${ALSO_MOVE} label`);
      expect(boxes.map((b) => b.text())).toEqual(["Gateway 5xx", "Latency p99"]);
      expect(boxes.map((b) => b.find("button").attributes("aria-checked"))).toEqual([
        "false",
        "false",
      ]);
    });

    it("sends the ticked alerts as also_move_alert_ids, and none while all are unticked", async () => {
      const service = vi.mocked(autoresolve);
      const saved = linked();
      service.updateSaved.mockResolvedValue(axiosReply(saved));
      const w = await mountForm({ saved });

      await w.find("form").trigger("submit");
      await vi.waitFor(() => expect(w.emitted("saved")).toHaveLength(1));
      expect(service.updateSaved.mock.calls[0]).toStrictEqual(["default", "sa-1", BODY]);

      await box("a-p99").trigger("click");
      await w.find("form").trigger("submit");
      await vi.waitFor(() => expect(w.emitted("saved")).toHaveLength(2));
      expect(service.updateSaved.mock.calls[1]).toStrictEqual([
        "default",
        "sa-1",
        { ...BODY, also_move_alert_ids: ["a-p99"] },
      ]);
    });

    it("shows the server's sentence when moving an alert is refused, and saves nothing", async () => {
      vi.mocked(autoresolve).updateSaved.mockRejectedValue({
        response: { status: 403, data: { code: 403, message: "You cannot update this alert." } },
      });
      const w = await mountForm({ saved: linked() });

      await box("a-5xx").trigger("click");
      await w.find("form").trigger("submit");
      await vi.waitFor(() =>
        expect(w.find('[data-test="autoresolve-saved-form-refusal"]').text()).toBe(
          "You cannot update this alert.",
        ),
      );
      expect(w.emitted("saved")).toBeUndefined();
      expect(box("a-5xx").attributes("aria-checked")).toBe("true");
    });

    it.each<[string, Record<string, unknown>]>([
      ["a new AutoResolve", {}],
      ["an edit of one that only a person starts", { saved: savedWith(CONNECTIONS) }],
    ])("says nothing about versions on %s", async (_case, props) => {
      const w = await mountForm(props);

      expect(w.find(VERSION_LINE).exists()).toBe(false);
      expect(w.find(ALSO_MOVE).exists()).toBe(false);
    });
  });
});
