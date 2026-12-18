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

const { rules, confirm, push } = vi.hoisted(() => ({
  rules: vi.fn(),
  confirm: vi.fn(),
  push: vi.fn(),
}));

vi.mock("@/composables/query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/composables/query")>()),
  useOrgId: () => ref("acme"),
}));
vi.mock("@/composables/useConfirmDialog", () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("vue-router")>()),
  useRouter: () => ({ push }),
}));
vi.mock("@/services/telemetry_advisor", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/telemetry_advisor")>();
  return { ...actual, default: { ...actual.default, rules } };
});

type Action = {
  id: string;
  label: string;
  icon: string;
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

  it("names the removal and keeps the Effect action first", async () => {
    const actions = await mount();
    expect(actions.map((a) => [a.label, a.icon])).toEqual([
      ["Effect", "insights"],
      ["Open the pipeline", "lan"],
      ["Remove from list", "remove-circle-outline"],
    ]);
  });

  it.each([
    ["collector_manual", "remove the block from the sender's configuration."],
    ["pipeline", "open the Advisor's pipeline and remove the rule there."],
    ["pipeline_manual", "remove the condition or function from the stream's pipeline."],
    ["fleet", "publish the previous version of the configuration in Fleet."],
  ])("says what to do next for a %s rule", async (path, ending) => {
    confirm.mockResolvedValue(false);
    const actions = await mount();
    actions.find((a) => a.id === "stop")!.onSelect(rule({ path: path as RuleView["path"] }));
    await flushPromises();
    expect(confirm).toHaveBeenCalledOnce();
    const options = confirm.mock.calls[0][0];
    expect(options.title).toBe("Remove this rule from the list?");
    expect(options.confirmLabel).toBe("Remove from list");
    expect(options.message).toBe(
      `This does not turn the drop off. Data will still be dropped. To turn it off, ${ending}`,
    );
  });

  it("does not say data is still dropped for a deleted stream", async () => {
    confirm.mockResolvedValue(false);
    const actions = await mount();
    actions.find((a) => a.id === "stop")!.onSelect(rule({ path: "fleet", stream_deleted: true }));
    await flushPromises();
    expect(confirm.mock.calls[0][0].message).not.toContain("still be dropped");
    expect(confirm.mock.calls[0][0].message).toContain("Fleet configuration");
  });
});
