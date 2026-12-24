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

import { ref } from "vue";
import { flushPromises, shallowMount } from "@vue/test-utils";
import { QueryClient, VueQueryPlugin } from "@tanstack/vue-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import OTable from "@/lib/core/Table/OTable.vue";
import i18n from "@/locales";
import type { RuleView } from "@/services/telemetry_advisor";
import AdvisorApplied from "./AdvisorApplied.vue";

const { rules, stopTracking, toast, confirm, push } = vi.hoisted(() => ({
  rules: vi.fn(),
  stopTracking: vi.fn(),
  toast: vi.fn(),
  confirm: vi.fn(),
  push: vi.fn(),
}));

vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("@/composables/useConfirmDialog", () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast }));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: () => ({ push }),
}));
vi.mock("@/services/telemetry_advisor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/telemetry_advisor")>();
  return { ...actual, default: { ...actual.default, rules, stopTracking } };
});

type Action = {
  id: string;
  label: string | ((row: RuleView) => string);
  icon: string | ((row: RuleView) => string);
  visible?: (row: RuleView) => boolean;
  onSelect: (row: RuleView) => void;
};

const rule = (over: Partial<RuleView>): RuleView =>
  ({
    id: "r",
    kind: "rows",
    stream_name: "app",
    stream_deleted: false,
    pipeline_id: null,
    path: "collector_manual",
    ...over,
  }) as RuleView;

const mount = async () => {
  rules.mockResolvedValue({ data: [] });
  const wrapper = shallowMount(AdvisorApplied, {
    global: {
      plugins: [i18n, [VueQueryPlugin, { queryClient: new QueryClient() }]],
    },
  });
  await flushPromises();
  return (wrapper.getComponent(OTable).props("rowActions") ?? []) as Action[];
};

const stop = async (actions: Action[], row: RuleView) => {
  actions.find((a) => a.id === "stop")!.onSelect(row);
  await flushPromises();
};

const idsFor = (actions: Action[], row: RuleView) =>
  actions.filter((a) => a.visible?.(row) ?? true).map((a) => a.id);

describe("AdvisorApplied row actions", () => {
  afterEach(() => vi.clearAllMocks());

  it("offers the pipeline only for a rule in the Advisor's pipeline", async () => {
    const actions = await mount();
    expect(idsFor(actions, rule({ path: "pipeline", pipeline_id: "p1" }))).toEqual([
      "effect",
      "open-pipeline",
      "stop",
    ]);
    expect(idsFor(actions, rule({ path: "pipeline", pipeline_id: null }))).toEqual([
      "effect",
      "stop",
    ]);
    expect(idsFor(actions, rule({ path: "collector_manual" }))).toEqual(["effect", "stop"]);
    const open = actions.find((a) => a.id === "open-pipeline")!;
    open.onSelect(rule({ path: "pipeline", pipeline_id: "p1" }));
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "pipelineEditor",
        query: { id: "p1", org_identifier: "acme" },
      }),
    );
  });

  it("turns a rule the Advisor wrote off, and only removes one applied by hand", async () => {
    const actions = await mount();
    const shown = (path: RuleView["path"]) =>
      actions.map(({ label, icon }) =>
        [label, icon].map((v) => (typeof v === "function" ? v(rule({ path })) : v)),
      );
    for (const path of ["pipeline", "fleet"] as const) {
      expect(shown(path)).toEqual([
        ["Effect", "insights"],
        ["Open the pipeline", "lan"],
        ["Turn off", "toggle-off"],
      ]);
    }
    for (const path of ["collector_manual", "pipeline_manual"] as const) {
      expect(shown(path).at(-1)).toEqual(["Remove from list", "remove-circle-outline"]);
    }
  });

  it.each([
    ["collector_manual", "remove the block from the sender's configuration."],
    ["pipeline_manual", "remove the condition or function from the stream's pipeline."],
  ])("says what to do by hand for a %s rule", async (path, ending) => {
    confirm.mockResolvedValue(false);
    await stop(await mount(), rule({ path: path as RuleView["path"] }));
    expect(confirm).toHaveBeenCalledOnce();
    const options = confirm.mock.calls[0][0];
    expect(options.title).toBe("Remove this rule from the list?");
    expect(options.confirmLabel).toBe("Remove from list");
    expect(options.message).toBe(
      `This does not turn the drop off. Data will still be dropped. To turn it off, ${ending}`,
    );
    expect(stopTracking).not.toHaveBeenCalled();
  });

  it.each([
    ["pipeline", "new data is no longer dropped"],
    ["fleet", "The drop stops when you roll that version out in Fleet"],
  ])("says what turning a %s rule off does", async (path, effect) => {
    confirm.mockResolvedValue(false);
    await stop(await mount(), rule({ path: path as RuleView["path"] }));
    const options = confirm.mock.calls[0][0];
    expect(options.title).toBe("Turn off this rule?");
    expect(options.confirmLabel).toBe("Turn off");
    expect(options.message).toContain(effect);
    expect(options.message).toContain("Data already dropped cannot be recovered.");
  });

  it("does not say data is still dropped for a deleted stream", async () => {
    confirm.mockResolvedValue(false);
    await stop(await mount(), rule({ path: "collector_manual", stream_deleted: true }));
    expect(confirm.mock.calls[0][0].message).not.toContain("still be dropped");
    expect(confirm.mock.calls[0][0].message).toContain("sender's configuration");
  });

  it.each([
    ["collector_manual", { outcome: "record_only" }, "Removed the rule from the list"],
    ["pipeline", { outcome: "pipeline_changed" }, "Rule turned off; new data is no longer dropped"],
    [
      "pipeline",
      { outcome: "record_only" },
      "The rule was already gone, so it was only removed from the list",
    ],
    [
      "fleet",
      { outcome: "draft_changed", config_id: "c1" },
      "Removed the rule from your Fleet draft",
    ],
  ])("reports what stopping a %s rule changed", async (path, data, message) => {
    confirm.mockResolvedValue(true);
    stopTracking.mockResolvedValue({ data });
    await stop(await mount(), rule({ path: path as RuleView["path"] }));
    expect(stopTracking).toHaveBeenCalledWith("acme", "r");
    expect(toast).toHaveBeenCalledWith({ message, variant: "success" });
  });

  it("reminds of the rollout when the Fleet configuration no longer has the rule", async () => {
    confirm.mockResolvedValue(true);
    stopTracking.mockResolvedValue({ data: { outcome: "record_only" } });
    await stop(await mount(), rule({ path: "fleet" }));
    expect(toast).toHaveBeenCalledWith({
      message:
        "The Fleet configuration no longer has the rule, so it was only removed from the list. If collectors still run an older version, roll out the latest one.",
      variant: "info",
    });
  });

  it("leads from a published version to its rollout in Fleet", async () => {
    confirm.mockResolvedValue(true);
    stopTracking.mockResolvedValue({
      data: { outcome: "version_published", config_id: "c1", version: 7 },
    });
    await stop(await mount(), rule({ path: "fleet" }));
    const { message, action } = toast.mock.calls[0][0];
    expect(message).toBe(
      "Published version 7 without the rule. Roll it out in Fleet to stop the drop.",
    );
    action.handler();
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({ name: "fleetConfigEditor", params: { id: "c1" } }),
    );
  });

  it("speaks of labels, not of dropped data, for a merge rule", async () => {
    confirm.mockResolvedValue(true);
    stopTracking.mockResolvedValue({
      data: { outcome: "version_published", config_id: "c1", version: 7 },
    });
    const actions = await mount();
    await stop(actions, rule({ kind: "aggregation", path: "fleet" }));
    await stop(actions, rule({ kind: "aggregation", path: "collector_manual" }));
    const texts = [
      confirm.mock.calls[0][0].message,
      toast.mock.calls[0][0].message,
      confirm.mock.calls[1][0].message,
    ];
    for (const text of texts) {
      expect(text).toContain("labels");
      expect(text).not.toMatch(/drop/i);
    }
  });

  it("shows why a rule was not turned off", async () => {
    confirm.mockResolvedValue(true);
    stopTracking.mockRejectedValue({ response: { data: { message: "the pipeline is paused" } } });
    await stop(await mount(), rule({ path: "pipeline" }));
    expect(toast).toHaveBeenCalledWith({
      message: "Could not turn the rule off: the pipeline is paused",
      variant: "error",
    });
  });
});
