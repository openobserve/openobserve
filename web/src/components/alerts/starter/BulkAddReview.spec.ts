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

import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { ref } from "vue";

import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import type { AlertLibraryEntry } from "@/types/alertLibrary";

const createAlert = vi.hoisted(() => vi.fn());
const schema = vi.hoisted(() => vi.fn());
const dryRun = vi.hoisted(() => vi.fn());

vi.mock("@/composables/alerts/useAlertLibrary", async () => {
  const actual = await vi.importActual<Record<string, unknown>>(
    "@/composables/alerts/useAlertLibrary",
  );
  return {
    ...actual,
    useAlertLibrary: () => ({
      ...(actual.useAlertLibrary as () => Record<string, unknown>)(),
      loadAlertFile: (e: AlertLibraryEntry) =>
        Promise.resolve({
          name: e.name,
          stream_type: "metrics",
          stream_name: "kube_metrics",
          query_condition: { type: "promql", promql: "up", promql_condition: {} },
          trigger_condition: { period: 5, operator: ">=", threshold: 1, frequency: 5 },
        }),
    }),
  };
});
vi.mock("@/services/alerts", async () => {
  const actual = await vi.importActual<{ default: Record<string, unknown> }>("@/services/alerts");
  return { ...actual, default: { ...actual.default, create_by_alert_id: createAlert } };
});
vi.mock("@/services/stream", () => ({ default: { schema } }));
vi.mock("@/services/service_streams", async () => ({
  ...(await vi.importActual<Record<string, unknown>>("@/services/service_streams")),
  default: { getSemanticGroups: () => Promise.resolve({ data: [] }) },
}));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));
vi.mock("@/composables/alerts/useAlertTestRun", () => ({
  createAlertTestRun: () => ({
    state: ref("idle"),
    result: ref(null),
    failure: ref(null),
    run: dryRun,
    cancel: vi.fn(),
  }),
}));
vi.mock("@/utils/commons", async () => ({
  ...(await vi.importActual<Record<string, unknown>>("@/utils/commons")),
  getFoldersListByType: () => Promise.resolve([]),
}));

import BulkAddReview from "./BulkAddReview.vue";

const entry = (name: string) =>
  ({
    id: `k8s/${name}`,
    name,
    pack: "k8s",
    title: name,
    stream: "kube_metrics",
    stream_type: "metrics",
    query_type: "promql",
  }) as AlertLibraryEntry;

describe("BulkAddReview", () => {
  it("starts on the folder it is given", async () => {
    const w = mount(BulkAddReview, {
      props: { entries: [entry("a")], scope: { kind: "all" }, startFolder: "payments" },
      global: {
        plugins: [i18n, store],
        stubs: { SelectFolderDropDown: true, StarterScopeSelect: true, WhoToTell: true },
      },
    });
    await flushPromises();
    expect(w.findComponent({ name: "SelectFolderDropDown" }).props("activeFolderId")).toBe(
      "payments",
    );
  });

  const mountReview = async (props: Record<string, unknown>) => {
    const w = mount(BulkAddReview, {
      props: { entries: [entry("a")], scope: { kind: "all" }, ...props } as never,
      global: {
        plugins: [i18n, store],
        stubs: { SelectFolderDropDown: true, StarterScopeSelect: true, WhoToTell: true },
      },
    });
    await flushPromises();
    return w;
  };

  describe("24 h tests", () => {
    const entries = ["a", "b", "c", "d", "e"].map(entry);
    const outcome = (w: Awaited<ReturnType<typeof mountReview>>, name: string) =>
      w.find(`[data-test="alerts-bulk-add-review-outcome-k8s/${name}"]`).text();
    const tested = () => dryRun.mock.calls.map(([, body]) => body.name);

    it("shows no row's old answer once Check every changes", async () => {
      // The mock keeps state idle, so a run that ends leaves its row without an answer: fail it instead.
      dryRun.mockReset().mockImplementation(async function (this: any) {
        this.state.value = "failed";
      });
      const w = await mountReview({ entries });
      const all = () => entries.map((e) => outcome(w, e.name));
      expect(all()).toEqual(entries.map(() => "Couldn't test"));

      dryRun.mockReset().mockReturnValue(new Promise(() => {}));
      const interval = w.findComponent('[data-test="alerts-bulk-add-review-interval"]') as any;
      interval.vm.$emit("update:modelValue", 30);
      await flushPromises();
      expect(all()).toEqual(entries.map(() => "Testing the last 24 h"));
      // Back on the interval already tested, the same query keeps its answer without a run.
      const runs = dryRun.mock.calls.length;
      interval.vm.$emit("update:modelValue", 0);
      await flushPromises();
      expect(all()).toEqual(entries.map(() => "Couldn't test"));
      expect(dryRun.mock.calls.length).toBe(runs);
      w.unmount();
    });

    it("tests no row that was removed before its turn", async () => {
      const ends: (() => void)[] = [];
      dryRun
        .mockReset()
        .mockImplementation(() => new Promise<void>((resolve) => ends.push(resolve)));
      const w = await mountReview({ entries });
      expect(tested()).toEqual(["a", "b", "c"]);
      await w.find('[data-test="alerts-bulk-add-review-remove-k8s/d"]').trigger("click");
      ends.forEach((end) => end());
      await flushPromises();
      expect(tested()).toEqual(["a", "b", "c", "e"]);
      w.unmount();
      dryRun.mockReset();
    });
  });

  it("says before and after Add that an alert without the service's field is skipped", async () => {
    schema.mockResolvedValue({ data: { schema: [{ name: "pod" }] } });
    const w = await mountReview({
      scope: { kind: "service", service: "checkout", dimensions: { svc: "checkout" } },
    });
    const outcome = () => w.find('[data-test="alerts-bulk-add-review-outcome-k8s/a"]').text();
    const before = outcome();
    await w.find('[data-test="alerts-bulk-add-review-add"]').trigger("click");
    await flushPromises();
    expect([before, outcome()]).toEqual([
      "Skipped: its stream has no field for checkout",
      "Skipped: its stream has no field for checkout",
    ]);
    expect({
      summary: w.find('[data-test="alerts-bulk-add-review-summary"]').text(),
      retry: w.find('[data-test="alerts-bulk-add-review-retry"]').exists(),
      done: w.emitted("done"),
    }).toEqual({ summary: "0 alerts added · 1 skipped", retry: false, done: undefined });
  });

  it("tells the host an add is running, then what it created", async () => {
    let created: (value: unknown) => void = () => {};
    createAlert.mockReset().mockReturnValue(new Promise((resolve) => (created = resolve)));
    const w = await mountReview({});
    const host = w.vm as unknown as { adding: boolean; finished: () => unknown };
    expect([host.adding, host.finished()]).toEqual([false, null]);
    await w.find('[data-test="alerts-bulk-add-review-add"]').trigger("click");
    await flushPromises();
    expect(host.adding).toBe(true);
    created({ data: {} });
    await flushPromises();
    expect([host.adding, host.finished()]).toEqual([false, { folderId: "default", names: ["a"] }]);
    createAlert.mockReset();
  });

  it.each([
    { type: "scheduled", shown: true },
    { type: "anomaly_detection", shown: false },
  ])("offers Check every for $type alerts: $shown", async ({ type, shown }) => {
    const w = await mountReview({ entries: [{ ...entry("a"), alert_type: type }] });
    expect(w.find('[data-test="alerts-bulk-add-review-interval"]').exists()).toBe(shown);
  });

  it("keeps a partial failure open with its reason and Retry, then hands every created alert on", async () => {
    createAlert
      .mockRejectedValueOnce({ response: { data: { message: "name taken" } } })
      .mockResolvedValue({ data: {} });
    const w = mount(BulkAddReview, {
      props: { entries: [entry("a"), entry("b")], scope: { kind: "all" } },
      global: {
        plugins: [i18n, store],
        stubs: { SelectFolderDropDown: true, StarterScopeSelect: true, WhoToTell: true },
      },
    });
    await flushPromises();
    await w.find('[data-test="alerts-bulk-add-review-add"]').trigger("click");
    await flushPromises();

    const status = (id: string) =>
      w.find(`[data-test="alerts-bulk-add-review-row-k8s/${id}"]`).attributes("data-status");
    expect({
      done: w.emitted("done"),
      a: status("a"),
      b: status("b"),
      reason: w.find('[data-test="alerts-bulk-add-review-outcome-k8s/a"]').text(),
      retry: w.find('[data-test="alerts-bulk-add-review-retry"]').exists(),
    }).toEqual({ done: undefined, a: "failed", b: "installed", reason: "name taken", retry: true });

    await w.find('[data-test="alerts-bulk-add-review-retry"]').trigger("click");
    await flushPromises();
    expect([createAlert.mock.calls.length, w.emitted("done")]).toEqual([
      3,
      [[{ folderId: "default", names: ["a", "b"] }]],
    ]);
  });
});
