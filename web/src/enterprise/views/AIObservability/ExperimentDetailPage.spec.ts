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

// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { reactive } from "vue";
import {
  makeExperimentDetail,
  makeExperiment,
} from "@/enterprise/views/AIObservability/experimentTestFixtures";
import type {
  ExperimentDetail,
  ExperimentResultSlot,
  ExperimentRowDetail,
} from "@/services/llm-experiments.service";

const route = reactive({ params: { id: "exp-1" }, query: {} }) as any;
const push = vi.fn();
const back = vi.fn();
vi.mock("vue-router", () => ({
  useRoute: () => route,
  useRouter: () => ({ push, back }),
}));
const store = reactive({ state: { selectedOrganization: { identifier: "acme" } } });
vi.mock("vuex", () => ({ useStore: () => store }));
const get = vi.fn();
const getRow = vi.fn();
const listRows = vi.fn();
const clone = vi.fn();
const retrySlot = vi.fn();
const toast = vi.fn();
vi.mock("@/services/llm-experiments.service", () => ({
  default: {
    get: (...a: any[]) => get(...a),
    getRow: (...a: any[]) => getRow(...a),
    listRows: (...a: any[]) => listRows(...a),
    cancel: vi.fn(),
    retry: vi.fn(),
    retrySlot: (
      orgId: string,
      experimentId: string,
      rowId: string,
      trialIndex: number,
      idempotencyKey: string,
    ) => retrySlot(orgId, experimentId, rowId, trialIndex, idempotencyKey),
    clone: (...a: any[]) => clone(...a),
  },
}));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast: (...a: any[]) => toast(...a) }));
vi.mock("@/services/llm-datasets.service", () => ({
  default: {
    list: vi.fn().mockResolvedValue([{ id: "ds-1", name: "Test Dataset" }]),
    get: vi.fn().mockResolvedValue({ id: "ds-1", name: "Test Dataset" }),
  },
}));

import ExperimentDetailPage from "@/enterprise/views/AIObservability/ExperimentDetailPage.vue";
import { queryClient } from "@/composables/query/queryClient";
import { experimentKeys } from "@/services/llm-experiments.querykeys";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => (resolve = settle));
  return { promise, resolve };
}

function rowDetail(rowId: string, taskStatus: ExperimentResultSlot["taskStatus"] = "ok") {
  const shared = { rowId, logicalId: "case-1", input: "question", expectedOutput: null };
  const trial = {
    ...shared,
    trialIndex: 0,
    status: taskStatus === "ok" ? "completed" : "pending",
    taskStatus,
    execution: null,
    scores: [],
  } as ExperimentResultSlot;
  return {
    ...shared,
    experimentId: "exp-1",
    snapshot: { datasetId: "ds-1", datasetVersion: 1, datasetWriteVersion: 1 },
    navigation: { rowIndex: 0, totalRows: 1, previousRowId: null, nextRowId: null },
    trials: [trial],
    scoreSummaries: [],
  } as ExperimentRowDetail;
}

// A page left mounted would read again when a later test changes the route or organization.
enableAutoUnmount(afterEach);

beforeEach(() => {
  route.params.id = "exp-1";
  store.state.selectedOrganization.identifier = "acme";
  get.mockClear();
  getRow.mockReset();
  getRow.mockImplementation((_org, _run, rowId) => Promise.resolve(rowDetail(rowId)));
  retrySlot.mockReset();
  listRows.mockReset();
  listRows.mockResolvedValue({
    rows: [],
    pagination: { page: 1, pageSize: 100, totalRows: 0, hasMore: false },
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ExperimentDetailPage", () => {
  it("shows task and scoring costs under the full total and labels task latency", async () => {
    get.mockResolvedValue(
      makeExperimentDetail(makeExperiment(), {
        results: {
          executions: [],
          scores: [],
          aggregateSummary: {
            p50LatencyMs: 4511,
            totalCost: 0.118156603,
            taskCost: 0.040630363,
            scoringCost: 0.07752624,
            costIncomplete: false,
            incomplete: false,
            incompleteTaskSlots: 0,
            incompleteScoreDimensions: 0,
            errorTaskSlots: 0,
          },
        },
      }),
    );
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    const cost = wrapper.get('[data-test="ai-experiment-detail-cost"]').text();
    expect(cost).toContain("$0.12");
    expect(cost).toContain("Task $0.04 · scoring $0.08");
    expect(wrapper.get('[data-test="ai-experiment-detail-p50"]').text()).toContain(
      "P50 task latency",
    );
  });

  it("re-reads a running experiment on the live poll until it finishes", async () => {
    vi.useFakeTimers();
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "running" })));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    expect(get).toHaveBeenCalledTimes(1);

    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "completed" })));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(get).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(get).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });

  it("cancels an in-flight read and keeps the run on screen", async () => {
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ name: "run one" })));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();

    get.mockReturnValue(new Promise(() => {}));
    const button = () => wrapper.get('[data-test="ai-experiment-detail-refresh-btn"]');
    await button().trigger("click");
    const signal = get.mock.calls.at(-1)?.[3] as AbortSignal;
    expect(button().text()).toContain("Cancel");

    await button().trigger("click");
    expect(signal.aborted).toBe(true);
    expect(button().text()).not.toContain("Cancel");
    expect(button().attributes("aria-label")).toContain("Refresh");
    expect(wrapper.text()).toContain("run one");
    wrapper.unmount();
  });

  it("polls a running experiment quietly, without turning Refresh into Cancel", async () => {
    vi.useFakeTimers();
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "running" })));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();

    get.mockReturnValue(new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(get).toHaveBeenCalledTimes(2);
    const button = wrapper.get('[data-test="ai-experiment-detail-refresh-btn"]');
    expect(button.text()).not.toContain("Cancel");
    expect(button.attributes("aria-label")).toContain("Refresh");
    wrapper.unmount();
  });

  it("starts no poll once the page is left", async () => {
    vi.useFakeTimers();
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "running" })));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    const calls = get.mock.calls.length;

    wrapper.unmount();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(get.mock.calls.length).toBe(calls);
  });

  it("keeps polling a running experiment after its Refresh is cancelled", async () => {
    vi.useFakeTimers();
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "running" })));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();

    get.mockReturnValue(new Promise(() => {}));
    const button = () => wrapper.get('[data-test="ai-experiment-detail-refresh-btn"]');
    await button().trigger("click");
    await button().trigger("click");
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "running" })));
    const calls = get.mock.calls.length;

    await vi.advanceTimersByTimeAsync(60_000);
    expect(get.mock.calls.length).toBeGreaterThan(calls);
    wrapper.unmount();
  });

  it("never runs two live polls at once, even when the tab is shown again", async () => {
    vi.useFakeTimers();
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "running" })));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();

    const slow = deferred<ExperimentDetail>();
    get.mockReturnValue(slow.promise);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(get).toHaveBeenCalledTimes(2);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(300_000);
    expect(get).toHaveBeenCalledTimes(2);
    expect((get.mock.calls[1][3] as AbortSignal).aborted).toBe(false);

    slow.resolve(makeExperimentDetail(makeExperiment({ status: "running", name: "slow run" })));
    await flushPromises();
    expect(wrapper.text()).toContain("slow run");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(get.mock.calls.length).toBeGreaterThan(2);
    wrapper.unmount();
  });

  // A retried slot can finish between two polls and leave both completed counts as they were.
  it("re-reads rows on a poll whose progress counts did not move", async () => {
    vi.useFakeTimers();
    const running = makeExperiment({
      status: "running",
      executionProgress: { completed: 1, total: 2, percentage: 50 } as any,
    });
    const page = (status: string) => ({
      rows: [
        {
          rowIndex: 0,
          rowId: "row-1",
          logicalId: "case-1",
          input: "question",
          expectedOutput: null,
          trialCount: 1,
          status,
          output: null,
          scoreSummaries: [],
          p50LatencyMs: null,
          errorMessage: null,
          dispersion: null,
        },
      ],
      pagination: { page: 1, pageSize: 1_000, totalRows: 1, hasMore: false },
    });
    get.mockResolvedValue(makeExperimentDetail(running));
    listRows.mockResolvedValue(page("task_failed"));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    const rows = () => (wrapper.vm as any).$.setupState.resultRows;
    expect(rows()[0].status).toBe("task_failed");

    get.mockResolvedValue(makeExperimentDetail({ ...running }));
    listRows.mockResolvedValue(page("completed"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(rows()[0].status).toBe("completed");
    wrapper.unmount();
  });

  describe("rows of a run that has just ended", () => {
    const rowsPage = (rows: Record<string, string>, hasMore = false) => ({
      rows: Object.entries(rows).map(([rowId, status], rowIndex) => ({
        rowIndex,
        rowId,
        logicalId: rowId,
        input: "question",
        expectedOutput: null,
        trialCount: 1,
        status,
        output: null,
        scoreSummaries: [],
        p50LatencyMs: null,
        errorMessage: null,
        dispersion: null,
      })),
      pagination: { page: 1, pageSize: 1_000, totalRows: 2, hasMore },
    });
    const run = (status: string) => makeExperimentDetail(makeExperiment({ status: status as any }));
    const state = (wrapper: any) => wrapper.vm.$.setupState;
    const shown = (wrapper: any) =>
      state(wrapper).resultRows.map((row: any) => `${row.rowId}:${row.status}`);

    async function openRunning() {
      vi.useFakeTimers();
      get.mockResolvedValue(run("running"));
      listRows.mockResolvedValue(rowsPage({ a: "scoring" }));
      const wrapper = mount(ExperimentDetailPage);
      await flushPromises();
      expect(listRows).toHaveBeenCalledTimes(1);
      return wrapper;
    }

    it("reads them once more, after the summary that says so", async () => {
      const wrapper = await openRunning();
      const summary = deferred<ExperimentDetail>();
      get.mockReturnValueOnce(summary.promise);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(listRows).toHaveBeenCalledTimes(2);

      const last = deferred<ReturnType<typeof rowsPage>>();
      listRows.mockReturnValueOnce(last.promise);
      summary.resolve(run("completed"));
      await flushPromises();
      expect(listRows).toHaveBeenCalledTimes(3);
      expect(shown(wrapper)).toEqual(["a:scoring"]);
      last.resolve(rowsPage({ a: "completed" }));
      await flushPromises();
      expect(shown(wrapper)).toEqual(["a:completed"]);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(listRows).toHaveBeenCalledTimes(3);
      expect(get).toHaveBeenCalledTimes(2);
      wrapper.unmount();
    });

    it("replaces a row that the last poll repeated and one that it missed", async () => {
      const wrapper = await openRunning();
      get.mockResolvedValue(run("completed"));
      // A score lands between the two pages and moves "b" to the page already read.
      listRows
        .mockResolvedValueOnce(rowsPage({ a: "completed" }, true))
        .mockResolvedValueOnce(rowsPage({ a: "completed" }))
        .mockResolvedValueOnce(rowsPage({ b: "completed" }, true))
        .mockResolvedValueOnce(rowsPage({ a: "completed" }));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(shown(wrapper)).toEqual(["b:completed", "a:completed"]);
      expect(listRows).toHaveBeenCalledTimes(5);
      wrapper.unmount();
    });

    it("reads them in the sort the user chose during the poll", async () => {
      const wrapper = await openRunning();
      const summary = deferred<ExperimentDetail>();
      get.mockReturnValueOnce(summary.promise);
      await vi.advanceTimersByTimeAsync(5_000);
      const sorted = deferred<ReturnType<typeof rowsPage>>();
      listRows.mockReturnValueOnce(sorted.promise);
      state(wrapper).sortByDispersion = true;
      await flushPromises();
      expect(listRows).toHaveBeenCalledTimes(3);

      listRows.mockResolvedValue(rowsPage({ a: "completed" }));
      summary.resolve(run("completed"));
      await flushPromises();
      expect(listRows).toHaveBeenCalledTimes(4);
      expect(listRows.mock.calls[3][2]).toMatchObject({ sort: "dispersion_desc" });
      sorted.resolve(rowsPage({ a: "scoring" }));
      await flushPromises();
      expect(shown(wrapper)).toEqual(["a:completed"]);
      expect(state(wrapper).rowsLoading).toBe(false);
      wrapper.unmount();
    });

    it("reads them once more on open when one looks unfinished, and never again", async () => {
      vi.useFakeTimers();
      get.mockResolvedValue(run("cancelled"));
      listRows.mockResolvedValue(rowsPage({ a: "completed", b: "pending" }));
      const wrapper = mount(ExperimentDetailPage);
      await flushPromises();
      expect(listRows).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(listRows).toHaveBeenCalledTimes(2);
      expect(shown(wrapper)).toEqual(["a:completed", "b:pending"]);
      wrapper.unmount();
    });

    it("reads them once on open when every row is finished", async () => {
      get.mockResolvedValue(run("completed"));
      listRows.mockResolvedValue(rowsPage({ a: "completed", b: "task_failed", c: "skipped" }));
      const wrapper = mount(ExperimentDetailPage);
      await flushPromises();
      expect(listRows).toHaveBeenCalledTimes(1);
      wrapper.unmount();
    });

    it("reads them once more when another run opens with the dispersion sort or filter on", async () => {
      for (const kept of ["sortByDispersion", "highDispersionOnly"]) {
        route.params.id = "exp-1";
        listRows.mockClear();
        get.mockResolvedValue(run("completed"));
        listRows.mockResolvedValue(rowsPage({ a: "completed" }));
        const wrapper = mount(ExperimentDetailPage);
        await flushPromises();
        expect(listRows).toHaveBeenCalledTimes(1);
        state(wrapper)[kept] = true;
        await flushPromises();
        expect(listRows).toHaveBeenCalledTimes(2);

        // The last score of "b" lands after its page was read.
        listRows
          .mockResolvedValueOnce(rowsPage({ a: "completed" }))
          .mockResolvedValue(rowsPage({ b: "completed", a: "completed" }));
        route.params.id = "exp-2";
        await flushPromises();
        expect(shown(wrapper)).toEqual(["b:completed", "a:completed"]);
        expect(listRows).toHaveBeenCalledTimes(4);

        await state(wrapper).refresh();
        expect(listRows).toHaveBeenCalledTimes(5);
        wrapper.unmount();
      }
    });

    it("stops the extra read once the page is left", async () => {
      const wrapper = await openRunning();
      get.mockResolvedValue(run("completed"));
      listRows
        .mockResolvedValueOnce(rowsPage({ a: "scoring" }))
        .mockReturnValueOnce(deferred<ReturnType<typeof rowsPage>>().promise);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(listRows).toHaveBeenCalledTimes(3);
      expect((listRows.mock.calls[2][3] as AbortSignal).aborted).toBe(false);
      wrapper.unmount();
      expect((listRows.mock.calls[2][3] as AbortSignal).aborted).toBe(true);
    });
  });

  it("keeps the user's refresh when an older poll answers after it", async () => {
    vi.useFakeTimers();
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "running" })));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();

    const older = deferred<ExperimentDetail>();
    get.mockReturnValueOnce(older.promise);
    await vi.advanceTimersByTimeAsync(5_000);
    get.mockResolvedValue(
      makeExperimentDetail(makeExperiment({ status: "completed", name: "newer answer" })),
    );
    await wrapper.get('[data-test="ai-experiment-detail-refresh-btn"]').trigger("click");
    await flushPromises();
    expect((get.mock.calls[1][3] as AbortSignal).aborted).toBe(true);

    older.resolve(makeExperimentDetail(makeExperiment({ status: "running", name: "older one" })));
    await flushPromises();
    expect(wrapper.text()).toContain("newer answer");
    expect(wrapper.text()).not.toContain("older one");
    wrapper.unmount();
  });

  it("keeps the user's refresh when an older slot-retry poll answers after it", async () => {
    vi.useFakeTimers();
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "completed" })));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    const older = deferred<ExperimentDetail>();
    get.mockReturnValueOnce(older.promise);
    (wrapper.vm as any).$.setupState.startSlotRetryPolling("row-1", 0);
    await vi.advanceTimersByTimeAsync(2_000);
    get.mockResolvedValue(
      makeExperimentDetail(makeExperiment({ status: "completed", name: "newer answer" })),
    );
    await wrapper.get('[data-test="ai-experiment-detail-refresh-btn"]').trigger("click");
    await flushPromises();

    older.resolve(makeExperimentDetail(makeExperiment({ status: "completed", name: "older one" })));
    await flushPromises();
    expect(wrapper.text()).toContain("newer answer");
    expect(wrapper.text()).not.toContain("older one");
    wrapper.unmount();
  });

  it("ends slot-retry polling only after a run read that started once the row settled", async () => {
    vi.useFakeTimers();
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "running" })));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    const state = (wrapper.vm as any).$.setupState;
    await vi.advanceTimersByTimeAsync(3_500);
    state.startSlotRetryPolling("row-1", 0);

    const live = deferred<ExperimentDetail>();
    get.mockReturnValueOnce(live.promise);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(get).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(get).toHaveBeenCalledTimes(2);

    live.resolve(makeExperimentDetail(makeExperiment({ status: "completed", name: "stale" })));
    get.mockResolvedValue(
      makeExperimentDetail(makeExperiment({ status: "completed", name: "settled" })),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    expect(get).toHaveBeenCalledTimes(3);
    expect(wrapper.text()).toContain("settled");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(get).toHaveBeenCalledTimes(3);
    wrapper.unmount();
  });

  it("aborts every read of a slot-retry poll once the page is left", async () => {
    vi.useFakeTimers();
    const settledRow = { rowId: "row-1", trials: [] };
    const never = () => new Promise(() => {});
    const signalOf = (read: typeof get) => read.mock.calls.at(-1)?.at(-1) as AbortSignal;
    for (const rowPending of [true, false]) {
      get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "completed" })));
      const wrapper = mount(ExperimentDetailPage);
      await flushPromises();
      const state = (wrapper.vm as any).$.setupState;
      state.selectedRowDetail = settledRow;
      get.mockImplementation(never);
      listRows.mockImplementation(never);
      if (rowPending) getRow.mockImplementation(never);
      else getRow.mockResolvedValue(settledRow);
      const [gets, rowReads] = [get.mock.calls.length, getRow.mock.calls.length];
      state.startSlotRetryPolling("row-1", 0);
      await vi.advanceTimersByTimeAsync(2_000);
      const pending = rowPending ? [getRow] : [get, listRows];
      expect(pending.map((read) => signalOf(read).aborted)).not.toContain(true);
      expect(get.mock.calls.length).toBe(gets + (rowPending ? 0 : 1));

      wrapper.unmount();
      expect(pending.map((read) => signalOf(read).aborted)).not.toContain(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(getRow.mock.calls.length).toBe(rowReads + 1);
      listRows.mockResolvedValue({
        rows: [],
        pagination: { page: 1, pageSize: 1_000, totalRows: 0, hasMore: false },
      });
    }
  });

  it.each(["leaves the page", "opens another run"])(
    "starts no slot-retry polling when the user %s before the retry is accepted",
    async (action) => {
      vi.useFakeTimers();
      get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "completed" })));
      const wrapper = mount(ExperimentDetailPage);
      await flushPromises();
      const state = (wrapper.vm as any).$.setupState;
      state.selectedRowDetail = rowDetail("row-1", "error");
      const [trial] = state.selectedRowDetail.trials;
      const accepted = deferred<object>();
      retrySlot.mockReturnValue(accepted.promise);
      const retry = state.retryRowSlot(trial);
      await flushPromises();

      if (action === "leaves the page") wrapper.unmount();
      else route.params.id = "exp-2";
      await flushPromises();
      const reads = get.mock.calls.length;
      accepted.resolve({ status: "queued" });
      await retry;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(get).toHaveBeenCalledTimes(reads);
      expect(getRow).not.toHaveBeenCalled();
      wrapper.unmount();
    },
  );

  it("keeps polling a retried row while the drawer shows another one", async () => {
    vi.useFakeTimers();
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "completed" })));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    const state = (wrapper.vm as any).$.setupState;
    let retried = rowDetail("row-1", "queued");
    getRow.mockImplementation((_org, _run, rowId) =>
      Promise.resolve(rowId === "row-1" ? retried : rowDetail(rowId)),
    );
    state.selectedRowDetail = retried;
    state.startSlotRetryPolling("row-1", 0);
    await state.openRow({ rowId: "row-2" });

    await vi.advanceTimersByTimeAsync(6_000);
    const readsOf = (rowId: string) => getRow.mock.calls.filter((call) => call[2] === rowId).length;
    expect(readsOf("row-1")).toBe(3);
    expect(state.selectedRowDetail.rowId).toBe("row-2");
    expect(state.slotRetryActive).toBe(true);

    retried = rowDetail("row-1");
    const reads = get.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(get).toHaveBeenCalledTimes(reads + 1);
    expect(state.slotRetryActive).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readsOf("row-1")).toBe(4);
    expect(state.selectedRowDetail.rowId).toBe("row-2");
    wrapper.unmount();
  });

  it("follows every retried row until each one settles", async () => {
    vi.useFakeTimers();
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "completed" })));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    const state = (wrapper.vm as any).$.setupState;
    getRow.mockImplementation((_org, _run, rowId) =>
      Promise.resolve(rowDetail(rowId, rowId === "row-1" ? "queued" : "ok")),
    );
    state.startSlotRetryPolling("row-1", 0);
    state.startSlotRetryPolling("row-2", 0);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(getRow.mock.calls.map((call) => call[2])).toEqual(["row-1", "row-2", "row-1"]);
    wrapper.unmount();
  });

  it("settles a retry while another trial of its row stays pending", async () => {
    vi.useFakeTimers();
    get.mockResolvedValue(
      makeExperimentDetail(makeExperiment({ status: "failed", executionStatus: "failed" })),
    );
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    const state = (wrapper.vm as any).$.setupState;
    // A stopped run never wrote trial 1.
    const unwritten = { ...rowDetail("row-1", "pending").trials[0], trialIndex: 1 };
    const row = (retried: ExperimentResultSlot["taskStatus"]) => {
      const detail = rowDetail("row-1", retried);
      return { ...detail, trials: [...detail.trials, unwritten] };
    };
    getRow.mockResolvedValue(row("queued"));
    state.startSlotRetryPolling("row-1", 0);
    const retry = wrapper.get('[data-test="ai-experiment-detail-retry"]');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(retry.attributes("disabled")).toBeDefined();

    getRow.mockResolvedValue(row("ok"));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(retry.attributes("disabled")).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getRow).toHaveBeenCalledTimes(2);
    wrapper.unmount();
  });

  it("follows every retried trial of one row", async () => {
    vi.useFakeTimers();
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "completed" })));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    const state = (wrapper.vm as any).$.setupState;
    const detail = rowDetail("row-1", "queued");
    const settled = { ...rowDetail("row-1").trials[0], trialIndex: 1 };
    getRow.mockResolvedValue({ ...detail, trials: [...detail.trials, settled] });
    state.startSlotRetryPolling("row-1", 0);
    state.startSlotRetryPolling("row-1", 1);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(getRow).toHaveBeenCalledTimes(2);
    expect(state.slotRetryActive).toBe(true);
    wrapper.unmount();
  });

  it("pauses slot-retry polling while the tab is hidden and resumes when it is shown", async () => {
    vi.useFakeTimers();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "completed" })));
    getRow.mockResolvedValue(rowDetail("row-1", "queued"));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    (wrapper.vm as any).$.setupState.startSlotRetryPolling("row-1", 0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(getRow).toHaveBeenCalledTimes(1);

    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getRow).toHaveBeenCalledTimes(1);

    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    await flushPromises();
    expect(getRow).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(getRow).toHaveBeenCalledTimes(3);
    wrapper.unmount();
    hidden.mockRestore();
  });

  it("backs slot-retry polling off on passing errors and stops it on a definitive one", async () => {
    vi.useFakeTimers();
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "completed" })));
    getRow.mockRejectedValue({ response: { status: 503 } });
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    const state = (wrapper.vm as any).$.setupState;
    state.startSlotRetryPolling("row-1", 0);
    // Reads after 2, 6, 14, 30, 62 and 122 seconds.
    await vi.advanceTimersByTimeAsync(121_000);
    expect(getRow).toHaveBeenCalledTimes(5);

    getRow.mockRejectedValue({ response: { status: 404 } });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(getRow).toHaveBeenCalledTimes(6);
    expect(state.slotRetryActive).toBe(false);
    wrapper.unmount();
  });

  it("stops slot-retry polling when the run itself is refused", async () => {
    vi.useFakeTimers();
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "completed" })));
    getRow.mockResolvedValue(rowDetail("row-1", "queued"));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    get.mockRejectedValue({ response: { status: 403 } });
    (wrapper.vm as any).$.setupState.startSlotRetryPolling("row-1", 0);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(getRow).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it("opens no drawer when a row fails to load", async () => {
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "completed" })));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    const state = (wrapper.vm as any).$.setupState;
    await state.openRow({ rowId: "row-1" });
    state.rowDrawerOpen = false;
    getRow.mockRejectedValue({ response: { status: 500 } });
    await state.openRow({ rowId: "row-2" });
    expect(state.rowDrawerOpen).toBe(false);
    wrapper.unmount();
  });

  it("shows nothing of the previous run while another one loads", async () => {
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "completed" })));
    listRows.mockResolvedValue({
      rows: [{ rowId: "row-1", scoreSummaries: [] }],
      pagination: { page: 1, pageSize: 1_000, totalRows: 1, hasMore: false },
    });
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    const state = (wrapper.vm as any).$.setupState;
    await state.openRow({ rowId: "row-1" });
    expect(state.resultRows).toHaveLength(1);

    get.mockReturnValue(new Promise(() => {}));
    route.params.id = "exp-2";
    await flushPromises();
    expect(state.rowDrawerOpen).toBe(false);
    expect(state.selectedRowDetail).toBeNull();
    expect(state.detail).toBeNull();
    expect(state.resultRows).toEqual([]);
    wrapper.unmount();
  });

  describe("on a server that refuses large pages", () => {
    const refusal = (message: string) => ({ response: { status: 400, data: { message } } });
    const sizes = () => [
      get.mock.calls.map((call) => call[2].resultPageSize),
      listRows.mock.calls.map((call) => call[2].pageSize),
    ];

    it("asks again once with small pages and keeps them", async () => {
      const run = makeExperimentDetail(makeExperiment({ status: "completed" }));
      get.mockImplementation((_org, _run, options) =>
        options.resultPageSize === 0
          ? Promise.reject(refusal("Invalid Experiment result pagination"))
          : Promise.resolve(run),
      );
      listRows.mockImplementation((_org, _run, options) =>
        options.pageSize > 100
          ? Promise.reject(refusal("Invalid Experiment row pagination"))
          : Promise.resolve({
              rows: [],
              pagination: { page: 1, pageSize: 100, totalRows: 0, hasMore: false },
            }),
      );
      toast.mockClear();
      const wrapper = mount(ExperimentDetailPage);
      await flushPromises();
      const state = (wrapper.vm as any).$.setupState;
      expect(state.detail).not.toBeNull();
      expect(sizes()).toEqual([
        [0, 1],
        [1_000, 100],
      ]);

      await state.refresh();
      expect(sizes()).toEqual([
        [0, 1, 1],
        [1_000, 100, 100],
      ]);
      expect(toast).not.toHaveBeenCalled();
      wrapper.unmount();
    });

    it("asks for large pages again when another run opens", async () => {
      const small = makeExperimentDetail(makeExperiment({ id: "exp-2", status: "completed" }));
      get.mockImplementation((_org, _run, options) =>
        options.resultPageSize === 0 && get.mock.calls.length === 1
          ? Promise.reject(refusal("Invalid Experiment result pagination"))
          : Promise.resolve(small),
      );
      mount(ExperimentDetailPage);
      await flushPromises();
      expect(sizes()).toEqual([
        [0, 1],
        [1_000, 100],
      ]);

      route.params.id = "exp-2";
      await flushPromises();
      expect(sizes()).toEqual([
        [0, 1, 0],
        [1_000, 100, 1_000],
      ]);
    });

    it("stops the other request of a refused read before it asks again", async () => {
      const run = makeExperimentDetail(makeExperiment({ status: "completed" }));
      get.mockImplementation((_org, _run, options) =>
        options.resultPageSize === 0
          ? Promise.reject(refusal("Invalid Experiment result pagination"))
          : Promise.resolve(run),
      );
      const signals: AbortSignal[] = [];
      let firstWasStopped: boolean | undefined;
      listRows.mockImplementation((_org, _run, _options, signal) => {
        if (signals.length === 1) firstWasStopped = signals[0].aborted;
        signals.push(signal);
        return new Promise(() => {});
      });
      const wrapper = mount(ExperimentDetailPage);
      await flushPromises();
      expect(firstWasStopped).toBe(true);
      expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);

      wrapper.unmount();
      expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
    });

    it("asks nothing more once the page is left during a refused read", async () => {
      let refuse!: (error: object) => void;
      get.mockReturnValue(new Promise((_resolve, reject) => (refuse = reject)));
      const wrapper = mount(ExperimentDetailPage);
      await flushPromises();
      wrapper.unmount();
      refuse(refusal("Invalid Experiment result pagination"));
      await flushPromises();
      expect(sizes()).toEqual([[0], [1_000]]);
    });

    it("does not repeat a read that failed for another reason", async () => {
      get.mockRejectedValue(refusal("Invalid Experiment id"));
      const wrapper = mount(ExperimentDetailPage);
      await flushPromises();
      expect(sizes()).toEqual([[0], [1_000]]);
      wrapper.unmount();
    });
  });

  it("drops the read of the previous run when the organization is cleared", async () => {
    const summary = deferred<ExperimentDetail>();
    get.mockReturnValueOnce(summary.promise);
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    const state = (wrapper.vm as any).$.setupState;

    store.state.selectedOrganization.identifier = "";
    await flushPromises();
    expect((get.mock.calls[0][3] as AbortSignal).aborted).toBe(true);
    expect((listRows.mock.calls[0][3] as AbortSignal).aborted).toBe(true);
    expect([state.loading, state.rowsLoading]).toEqual([false, false]);

    summary.resolve(makeExperimentDetail(makeExperiment({ status: "completed" })));
    await flushPromises();
    expect(state.detail).toBeNull();
    wrapper.unmount();
  });

  it("asks for no further page of rows once the page is left", async () => {
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "completed" })));
    const first = deferred<any>();
    listRows.mockReturnValueOnce(first.promise);
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    wrapper.unmount();
    first.resolve({
      rows: [],
      pagination: { page: 1, pageSize: 1_000, totalRows: 2_000, hasMore: true },
    });
    await flushPromises();
    expect(listRows).toHaveBeenCalledTimes(1);
  });

  it("keeps the table loading while a newer sort is out when an older refresh ends", async () => {
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "completed" })));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    const state = (wrapper.vm as any).$.setupState;
    const [older, sorted] = [deferred<any>(), deferred<any>()];
    listRows.mockReturnValueOnce(older.promise).mockReturnValueOnce(sorted.promise);
    void state.refresh();
    state.sortByDispersion = true;
    await flushPromises();

    const page = { page: 1, pageSize: 1_000, totalRows: 0, hasMore: false };
    older.resolve({ rows: [], pagination: page });
    await flushPromises();
    expect([state.loading, state.rowsLoading]).toEqual([false, true]);
    sorted.resolve({ rows: [], pagination: page });
    await flushPromises();
    expect(state.rowsLoading).toBe(false);
    wrapper.unmount();
  });

  it("keeps the score configs of the newest organization when an older answer comes last", async () => {
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "completed" })));
    const [older, newer] = [deferred<any>(), deferred<any>()];
    const fetchQuery = vi
      .spyOn(queryClient, "fetchQuery")
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    const wrapper = mount(ExperimentDetailPage);
    store.state.selectedOrganization.identifier = "other";
    await flushPromises();
    expect(fetchQuery).toHaveBeenCalledTimes(2);

    newer.resolve([{ entityId: "newer" }]);
    await flushPromises();
    older.resolve([{ entityId: "older" }]);
    await flushPromises();
    expect((wrapper.vm as any).$.setupState.scoreConfigs).toEqual([{ entityId: "newer" }]);
    wrapper.unmount();
    fetchQuery.mockRestore();
  });

  it("reads nothing when a cancel is accepted after the page is left", async () => {
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "running" })));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    const { runAction } = (wrapper.vm as any).$.setupState;
    const accepted = deferred<void>();
    const cancel = runAction(() => accepted.promise, { success: "done", error: "failed" });
    wrapper.unmount();
    const reads = get.mock.calls.length;
    accepted.resolve();
    await cancel;
    expect(get).toHaveBeenCalledTimes(reads);
  });

  it("shows the row opened last, whichever read answers first", async () => {
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "completed" })));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    const state = (wrapper.vm as any).$.setupState;
    const first = deferred<object>();
    getRow.mockReturnValueOnce(first.promise);
    getRow.mockResolvedValueOnce(rowDetail("row-2"));

    const opened = [state.openRow({ rowId: "row-1" }), state.openRow({ rowId: "row-2" })];
    await flushPromises();
    first.resolve(rowDetail("row-1"));
    await Promise.all(opened);
    expect(state.selectedRowDetail.rowId).toBe("row-2");
    wrapper.unmount();
  });

  it("keeps the row the user re-opened when an older slot-retry read answers after it", async () => {
    vi.useFakeTimers();
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ status: "completed" })));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    const state = (wrapper.vm as any).$.setupState;
    state.selectedRowDetail = rowDetail("row-1", "queued");
    const older = deferred<object>();
    getRow.mockReturnValueOnce(older.promise);
    getRow.mockResolvedValue(rowDetail("row-1"));
    state.startSlotRetryPolling("row-1", 0);
    await vi.advanceTimersByTimeAsync(2_000);
    await state.openRow({ rowId: "row-1" });
    older.resolve(rowDetail("row-1", "queued"));
    await flushPromises();
    expect(state.selectedRowDetail.trials[0].taskStatus).toBe("ok");

    await vi.advanceTimersByTimeAsync(2_000);
    expect(getRow).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getRow).toHaveBeenCalledTimes(3);
    wrapper.unmount();
  });

  it("renders the experiment without runtime errors", async () => {
    const experiment = makeExperiment({ id: "exp-1", name: "run one", datasetId: "ds-1" });
    get.mockResolvedValue(makeExperimentDetail(experiment, {}));
    const errors: unknown[] = [];
    const wrapper = mount(ExperimentDetailPage, {
      global: { config: { errorHandler: (e) => errors.push(e) } },
    });
    await flushPromises();
    expect(errors).toEqual([]);
    expect(get).toHaveBeenCalled();
    expect(wrapper.text()).toContain("run one");
  });

  it("uses real browser back when there's history to pop, instead of the bare Experiments list", async () => {
    window.history.pushState({ back: "/previous" }, "", "/previous-fake-url");
    const experiment = makeExperiment({ id: "exp-1", name: "run one", datasetId: "ds-1" });
    get.mockResolvedValue(makeExperimentDetail(experiment, {}));
    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    push.mockClear();

    await wrapper.get('[data-test="app-page-header-back"]').trigger("click");

    expect(back).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
    window.history.replaceState(null, "");
  });

  // The meta line contains an "@", which vue-i18n parses as a linked message
  // unless escaped — an unescaped one throws at render and blanks the page.
  it("renders the dataset meta line without a message-compilation error", async () => {
    const experiment = makeExperiment({ id: "exp-1", name: "run one", datasetId: "ds-1" });
    get.mockResolvedValue(makeExperimentDetail(experiment, {}));
    const errors: unknown[] = [];
    const wrapper = mount(ExperimentDetailPage, {
      global: { config: { errorHandler: (e) => errors.push(e) } },
    });
    await flushPromises();
    expect(errors).toEqual([]);
    // The name ships on the experiment itself now, so the page makes no second
    // request to resolve it.
    expect(wrapper.get('[data-test="ai-experiment-detail-meta"]').text()).toContain("Dataset A");
  });

  // A raw "10449" costs the reader the magnitude and overflows the tile, so the
  // p50 card switches unit once the value passes a second.
  it("renders a p50 latency over a second in seconds", async () => {
    const detail = makeExperimentDetail(makeExperiment({ id: "exp-1" }), {
      results: {
        executions: [],
        scores: [],
        aggregateSummary: {
          p50LatencyMs: 10_449,
          totalCost: 0,
          incomplete: false,
          incompleteTaskSlots: 0,
          incompleteScoreDimensions: 0,
          errorTaskSlots: 0,
        },
      },
    });
    get.mockResolvedValue(detail);

    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();

    const card = wrapper.get('[data-test="ai-experiment-detail-p50"]');
    expect(card.text()).toContain("10.4");
    expect(card.text()).toContain("s");
    expect(card.text()).not.toContain("10449");
  });

  it("keeps a sub-second p50 latency in milliseconds", async () => {
    const detail = makeExperimentDetail(makeExperiment({ id: "exp-1" }), {
      results: {
        executions: [],
        scores: [],
        aggregateSummary: {
          p50LatencyMs: 840,
          totalCost: 0,
          incomplete: false,
          incompleteTaskSlots: 0,
          incompleteScoreDimensions: 0,
          errorTaskSlots: 0,
        },
      },
    });
    get.mockResolvedValue(detail);

    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();

    const card = wrapper.get('[data-test="ai-experiment-detail-p50"]');
    expect(card.text()).toContain("840");
    expect(card.text()).toContain("ms");
  });

  it("labels a pending score column from its pinned score-config summary", async () => {
    const experiment = makeExperiment({ id: "exp-1", name: "run one", datasetId: "ds-1" });
    const detail = makeExperimentDetail(experiment, {
      results: {
        executions: [],
        scores: [],
        scoreSummaries: [
          {
            scorerId: "scorer-9",
            scorerVersion: 1,
            name: "Internal scorer name",
            scoreConfigId: "config-9",
            scoreConfigName: "answer_relevance",
            scoreConfigVersion: 3,
            sampleCount: 0,
            errorCount: 0,
            pendingCount: 1,
            noReferenceCount: 0,
            noTraceCount: 0,
            skippedCount: 0,
            value: null,
          },
        ],
      },
    });
    detail.preview.pinnedScorers = [{ id: "scorer-9", version: 1 }];
    get.mockResolvedValue(detail);

    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();

    expect(wrapper.text()).toContain("answer_relevance");
    expect(wrapper.text()).not.toContain("scorer-9");
  });

  it("shows the scoring status distribution in the run summary", async () => {
    const experiment = makeExperiment({
      id: "exp-1",
      name: "run one",
      datasetId: "ds-1",
      scorers: [{ id: "scorer-9", version: 1 }],
    });
    const detail = makeExperimentDetail(experiment, {
      results: {
        executions: [],
        scores: [],
        scoringProgress: { completed: 8, total: 29, skipped: 0 },
        scoreSummaries: [
          {
            scorerId: "scorer-9",
            scorerVersion: 1,
            name: "answer_relevance",
            scoreConfigId: "config-9",
            scoreConfigName: "answer_relevance",
            scoreConfigVersion: 3,
            sampleCount: 0,
            errorCount: 8,
            pendingCount: 21,
            noReferenceCount: 0,
            noTraceCount: 0,
            skippedCount: 0,
            value: null,
          },
        ],
      },
    });
    get.mockResolvedValue(detail);

    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();

    const scoring = wrapper.get('[data-test="ai-experiment-detail-scoring"]');
    expect(scoring.text()).toContain("8/29");
    expect(scoring.text()).toContain("0 successful · 8 failed · 21 pending · 0 skipped");
  });

  it("shows full score coverage and explains task-failed dimensions", async () => {
    const experiment = makeExperiment({
      id: "exp-1",
      name: "run one",
      datasetId: "ds-1",
      scorers: [{ id: "scorer-9", version: 1 }],
    });
    get.mockResolvedValue(
      makeExperimentDetail(experiment, {
        results: {
          executions: [],
          scores: [],
          taskProgress: { completed: 29, total: 30, skipped: 0 },
          scoringProgress: { completed: 25, total: 26, skipped: 0 },
          taskOutcomes: {
            total: 30,
            succeeded: 25,
            failed: 4,
            pending: 1,
            skipped: 0,
          },
          scoreOutcomes: {
            completed: 25,
            total: 30,
            scored: 25,
            failed: 0,
            pending: 1,
            skipped: 0,
            unscored: 4,
          },
          scoreSummaries: [],
        },
      }),
    );

    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();

    const tasks = wrapper.get('[data-test="ai-experiment-detail-progress"]');
    expect(tasks.text()).toContain("Tasks");
    // Succeeded over total: the 4 failed slots are finished, not done.
    expect(tasks.text()).toContain("25/30");
    expect(tasks.text()).toContain("25 succeeded · 4 failed · 1 pending · 0 skipped");

    const scores = wrapper.get('[data-test="ai-experiment-detail-scoring"]');
    expect(scores.text()).toContain("Scores");
    expect(scores.text()).toContain("25/30");
    expect(scores.text()).toContain("25 scored · 0 failed · 1 pending · 0 skipped · 4 unscored");
  });

  // An SDK run with no pinned Scorer whose code reports its own Scores.
  it("shows client-reported score summaries, and keeps the scoring card when they are all there is", async () => {
    const experiment = makeExperiment({ id: "exp-1", name: "sdk run", datasetId: "ds-1" });
    get.mockResolvedValue(
      makeExperimentDetail(experiment, {
        results: {
          executions: [],
          scores: [],
          scoringProgress: { completed: 0, total: 0, skipped: 0 },
          scoreSummaries: [],
          clientScoreSummaries: [
            {
              scoreConfigId: "cfg-quality",
              scoreConfigName: "quality",
              clientScorerKey: "ci_judge",
              sampleCount: 10,
              value: { kind: "numeric", mean: 0.42 },
            },
          ],
        },
      }),
    );

    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();

    const scores = wrapper.get('[data-test="ai-experiment-detail-scoring"]');
    expect(scores.text()).toContain("10");
    expect(scores.text()).toContain("Reported by your code · 1 dimension");
    const client = wrapper.get(
      '[data-test="ai-experiment-detail-client-score-cfg-quality-ci_judge"]',
    );
    expect(client.text()).toContain("quality · client");
    expect(client.text()).toContain("0.42");
    expect(client.text()).toContain("10 scores · key ci_judge");
  });

  it("reads as prose: humanized task type and singular counts", async () => {
    const experiment = makeExperiment({ id: "exp-1", name: "run one", datasetId: "ds-1" });
    experiment.task = {
      type: "inline_prompt",
      messages: [],
      providerId: "prov-1",
      model: "gpt-4o",
    };
    experiment.scorers = [{ id: "scorer-9", version: 1 }];
    get.mockResolvedValue(makeExperimentDetail(experiment, {}));

    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();

    const meta = wrapper.get('[data-test="ai-experiment-detail-meta"]').text();
    expect(meta).toContain("Inline prompt");
    expect(meta).toContain("gpt-4o");
    expect(meta).toContain("1 scorer");
    expect(meta).not.toContain("inline_prompt");
    expect(meta).toContain("1 trial");
    expect(meta).not.toContain("1 trials");
    expect(meta).not.toContain("1 scorers");
  });

  it("shows typed score values and a labelled status chip for every slot state", async () => {
    const experiment = makeExperiment({
      id: "exp-1",
      name: "typed scores",
      datasetId: "ds-1",
      scorers: [
        { id: "numeric", version: 1 },
        { id: "boolean", version: 1 },
        { id: "category", version: 1 },
      ],
    });
    const taskStatuses = ["pending", "in_progress", "ok", "skipped", "error"] as const;
    const slotStatuses = ["pending", "running", "completed", "skipped", "task_failed"] as const;
    const detail = makeExperimentDetail(experiment, {
      results: {
        executions: [],
        scores: [
          { name: "accuracy", scorer_id: "numeric" },
          { name: "safe", scorer_id: "boolean" },
          { name: "quality", scorer_id: "category" },
        ],
        slots: taskStatuses.map((taskStatus, index) => ({
          rowId: `row-${index}`,
          logicalId: `case-${index}`,
          trialIndex: 0,
          input: `input-${index}`,
          expectedOutput: null,
          status: slotStatuses[index],
          taskStatus,
          execution: null,
          scores:
            taskStatus === "ok"
              ? [
                  {
                    scorerId: "numeric",
                    scorerVersion: 1,
                    status: "success" as const,
                    score: { value_numeric: 0.718418 },
                  },
                  {
                    scorerId: "boolean",
                    scorerVersion: 1,
                    status: "success" as const,
                    score: { value_boolean: false },
                  },
                  {
                    scorerId: "category",
                    scorerVersion: 1,
                    status: "success" as const,
                    score: { value_categorical: "safe" },
                  },
                ]
              : [],
        })),
        pagination: { page: 1, pageSize: 50, totalSlots: 5, hasMore: false },
      },
    });
    get.mockResolvedValue(detail);
    listRows.mockResolvedValue({
      rows: taskStatuses.map((_, index) => ({
        rowIndex: index,
        rowId: `row-${index}`,
        logicalId: `case-${index}`,
        input: `input-${index}`,
        expectedOutput: null,
        trialCount: 1,
        status: slotStatuses[index],
        output: null,
        p50LatencyMs: null,
        dispersion: null,
        scoreSummaries:
          index === 2
            ? [
                {
                  scorerId: "numeric",
                  scorerVersion: 1,
                  value: { kind: "numeric", mean: 0.718418 },
                },
                {
                  scorerId: "boolean",
                  scorerVersion: 1,
                  value: { kind: "boolean", trueCount: 0, falseCount: 1 },
                },
                {
                  scorerId: "category",
                  scorerVersion: 1,
                  value: { kind: "categorical", counts: { safe: 1 } },
                },
              ]
            : [],
      })),
      pagination: { page: 1, pageSize: 100, totalRows: 5, hasMore: false },
    });

    const wrapper = mount(ExperimentDetailPage, {
      global: {
        stubs: {
          OTable: {
            props: ["data", "columns", "getRowStyle", "rowClass"],
            template: `<table><slot name="toolbar-trailing" /><tbody><tr v-for="row in data" :key="row.rowKey"
                :data-rail="getRowStyle ? 'yes' : ''">
              <td v-for="column in columns" :key="column.id">
                <slot :name="'cell-' + column.id" :row="row">{{ row[column.accessorKey] }}</slot>
              </td>
            </tr></tbody></table>`,
          },
          OTag: {
            props: ["label", "variant"],
            template: '<span v-bind="$attrs" :data-variant="variant">{{ label }}</span>',
          },
        },
      },
    });
    await flushPromises();

    expect(
      wrapper
        .findAll("tbody tr")[2]
        .findAll("td")
        .map((cell) => cell.text()),
    ).toEqual(expect.arrayContaining(["0.718", "false", "safe"]));
    // Text labels keep row status accessible without relying on color.
    const chipText = taskStatuses.map((_, index) =>
      wrapper.get(`[data-test="ai-experiment-row-status-row-${index}"]`).text(),
    );
    expect(chipText.every((label) => label.length > 0)).toBe(true);
    expect(new Set(chipText).size).toBe(taskStatuses.length);
    expect(chipText).toContain("Task failed");

    // No row rail: the chip is the only status device on the row.
    expect(wrapper.findAll("tbody tr").every((row) => !row.attributes("data-rail"))).toBe(true);
  });

  it("asks for the largest row page and paginates on the client", async () => {
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ id: "exp-1" })));
    const seen: any[] = [];
    const wrapper = mount(ExperimentDetailPage, {
      global: {
        stubs: {
          OTable: {
            props: ["pagination", "data"],
            mounted() {
              seen.push({ pagination: this.pagination, rows: this.data.length });
            },
            template: `<table><slot name="toolbar" /></table>`,
          },
        },
      },
    });
    await flushPromises();

    expect(get).toHaveBeenCalledWith(
      "acme",
      "exp-1",
      expect.objectContaining({ resultPage: 1, resultPageSize: 0 }),
      expect.any(AbortSignal),
    );
    expect(listRows).toHaveBeenCalledWith(
      "acme",
      "exp-1",
      expect.objectContaining({ page: 1, pageSize: 1_000, sort: "dataset" }),
      expect.any(AbortSignal),
    );
    expect(wrapper.find('[data-test="ai-experiment-detail-sort-dispersion"]').exists()).toBe(false);
    expect(seen[0].pagination).toBe("client");
    wrapper.unmount();
  });

  it("walks every result-row page so late dataset cases are visible", async () => {
    const experiment = makeExperiment({ id: "exp-1" });
    const row = (index: number, status: string) => ({
      rowIndex: index,
      rowId: `row-${index}`,
      logicalId: `case-${index}`,
      input: `q${index}`,
      expectedOutput: null,
      trialCount: 1,
      status,
      output: null,
      scoreSummaries: [],
      p50LatencyMs: null,
      dispersion: null,
    });
    get.mockResolvedValue(makeExperimentDetail(experiment));
    listRows.mockImplementation((_org: string, _id: string, options: any) =>
      Promise.resolve(
        options.page === 1
          ? {
              rows: Array.from({ length: 1_000 }, (_, index) => row(index, "completed")),
              pagination: { page: 1, pageSize: 1_000, totalRows: 1_001, hasMore: true },
            }
          : {
              rows: [row(1_000, "task_failed")],
              pagination: { page: 2, pageSize: 1_000, totalRows: 1_001, hasMore: false },
            },
      ),
    );
    const wrapper = mount(ExperimentDetailPage, {
      global: {
        stubs: {
          OTable: {
            props: ["data"],
            template: `<table :data-rows="data.length" />`,
          },
        },
      },
    });
    await flushPromises();

    expect(listRows).toHaveBeenCalledWith(
      "acme",
      "exp-1",
      expect.objectContaining({ page: 2, pageSize: 1_000 }),
      expect.any(AbortSignal),
    );
    expect(wrapper.get('[data-test="ai-experiment-detail-table"]').attributes("data-rows")).toBe(
      "1001",
    );
    wrapper.unmount();
  });

  // "Incomplete" can be zero on a failed run — errors are terminal — so the
  // retry affordance keys off the error count instead.
  it("offers retry when the run holds errored slots", async () => {
    const experiment = makeExperiment({
      id: "exp-1",
      status: "execution_failed",
      executionStatus: "failed",
    });
    const detail = makeExperimentDetail(experiment, {
      results: {
        executions: [],
        scores: [],
        aggregateSummary: {
          p50LatencyMs: null,
          totalCost: 0,
          incomplete: false,
          incompleteTaskSlots: 0,
          incompleteScoreDimensions: 0,
          errorTaskSlots: 4,
        },
      },
    });
    get.mockResolvedValue(detail);

    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();

    expect(wrapper.find('[data-test="ai-experiment-detail-retry"]').exists()).toBe(true);
    wrapper.unmount();
  });

  it("shows an accepted slot retry as queued without changing experiment lifecycle", async () => {
    vi.useFakeTimers();
    const experiment = makeExperiment({
      id: "exp-1",
      status: "execution_failed",
      executionStatus: "failed",
    });
    get.mockResolvedValue(makeExperimentDetail(experiment));
    const failedSlot = {
      rowId: "row-1",
      logicalId: "case-1",
      trialIndex: 0,
      input: "question",
      expectedOutput: null,
      status: "task_failed" as const,
      taskStatus: "error" as const,
      execution: null,
      scores: [],
    };
    const queuedExecution = {
      experimentId: "exp-1",
      itemLogicalId: "case-1",
      rowId: "row-1",
      trialIndex: 0,
      status: "queued" as const,
      output: null,
      errorMessage: null,
      latencyMs: null,
      tokensIn: null,
      tokensOut: null,
      cost: null,
      traceId: null,
      taskFingerprint: "retry-1",
      timestamp: 100,
    };
    retrySlot.mockResolvedValue(queuedExecution);

    const wrapper = mount(ExperimentDetailPage);
    await flushPromises();
    // Vue Test Utils does not expose script-setup bindings on its public VM type.
    const mounted = wrapper.vm as unknown as {
      $: {
        setupState: {
          selectedRowDetail: ExperimentRowDetail | null;
          detail: ExperimentDetail | null;
          retryRowSlot: (slot: ExperimentResultSlot) => Promise<void>;
        };
      };
    };
    const state = mounted.$.setupState;
    state.selectedRowDetail = {
      experimentId: "exp-1",
      snapshot: { datasetId: "ds-1", datasetVersion: 1, datasetWriteVersion: 1 },
      navigation: {
        rowIndex: 0,
        totalRows: 1,
        previousRowId: null,
        nextRowId: null,
      },
      rowId: "row-1",
      logicalId: "case-1",
      input: "question",
      expectedOutput: null,
      trials: [failedSlot],
      scoreSummaries: [],
    };
    const initialGetCalls = get.mock.calls.length;
    const initialListCalls = listRows.mock.calls.length;
    // The experiments list shows run status, so it expires on submit and again once the retry settles.
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    const listScope = { queryKey: experimentKeys.all("acme") };

    await state.retryRowSlot(failedSlot);
    await flushPromises();
    expect(invalidate).toHaveBeenCalledWith(listScope);
    const invalidationsAfterSubmit = invalidate.mock.calls.length;

    expect(state.selectedRowDetail?.trials[0]).toMatchObject({
      status: "pending",
      taskStatus: "queued",
      execution: queuedExecution,
      scores: [],
    });
    expect(state.detail?.experiment).toMatchObject({
      status: "execution_failed",
      executionStatus: "failed",
    });
    expect(
      wrapper.get('[data-test="ai-experiment-detail-retry"]').attributes("disabled"),
    ).toBeDefined();
    expect(get).toHaveBeenCalledTimes(initialGetCalls);
    expect(listRows).toHaveBeenCalledTimes(initialListCalls);
    expect(getRow).not.toHaveBeenCalled();

    const scoringScore = {
      scorerId: "quality",
      scorerVersion: 1,
      status: "in_progress" as const,
      score: null,
    };
    const finalScore = {
      ...scoringScore,
      status: "success" as const,
      score: {
        value: 0.9,
        reasoning: "The response is accurate.",
        evaluatorTraceId: "score-trace-1",
        timestamp: 123,
      },
    };
    const completedTrial = {
      ...failedSlot,
      status: "completed" as const,
      taskStatus: "ok" as const,
      execution: { ...queuedExecution, status: "ok" as const },
    };
    get
      .mockResolvedValueOnce(
        makeExperimentDetail(
          makeExperiment({
            id: "exp-1",
            status: "execution_failed",
            executionStatus: "failed",
          }),
        ),
      )
      .mockResolvedValueOnce(
        makeExperimentDetail(
          makeExperiment({
            id: "exp-1",
            status: "execution_failed",
            executionStatus: "failed",
          }),
        ),
      )
      .mockResolvedValueOnce(
        makeExperimentDetail(
          makeExperiment({
            id: "exp-1",
            status: "execution_failed",
            executionStatus: "failed",
          }),
        ),
      );
    getRow
      .mockResolvedValueOnce({
        ...state.selectedRowDetail,
        trials: [{ ...completedTrial, status: "scoring", scores: [scoringScore] }],
      })
      .mockResolvedValueOnce({
        ...state.selectedRowDetail,
        trials: [{ ...completedTrial, scores: [finalScore] }],
      })
      .mockResolvedValueOnce({
        ...state.selectedRowDetail,
        trials: [{ ...completedTrial, scores: [finalScore] }],
      });

    await vi.advanceTimersByTimeAsync(2_000);
    await flushPromises();

    expect(get).toHaveBeenCalledTimes(initialGetCalls + 1);
    expect(listRows).toHaveBeenCalledTimes(initialListCalls + 1);
    expect(getRow).toHaveBeenCalledWith("acme", "exp-1", "row-1", expect.any(AbortSignal));
    expect(state.detail?.experiment.executionStatus).toBe("failed");
    expect(state.selectedRowDetail?.trials[0]).toMatchObject({
      taskStatus: "ok",
      scores: [scoringScore],
    });
    expect(invalidate).toHaveBeenCalledTimes(invalidationsAfterSubmit);

    await vi.advanceTimersByTimeAsync(2_000);
    await flushPromises();
    expect(get).toHaveBeenCalledTimes(initialGetCalls + 2);
    expect(state.detail?.experiment.status).toBe("execution_failed");
    expect(state.selectedRowDetail?.trials[0].scores).toEqual([finalScore]);
    expect(invalidate).toHaveBeenCalledTimes(invalidationsAfterSubmit + 1);
    expect(invalidate).toHaveBeenLastCalledWith(listScope);
    invalidate.mockRestore();

    await vi.advanceTimersByTimeAsync(2_000);
    await flushPromises();
    expect(get).toHaveBeenCalledTimes(initialGetCalls + 2);
    wrapper.unmount();
  });

  it("filters the loaded dataset rows by search text and aggregate status", async () => {
    const experiment = makeExperiment({ id: "exp-1" });
    get.mockResolvedValue(makeExperimentDetail(experiment));
    listRows.mockResolvedValue({
      rows: [
        {
          rowIndex: 0,
          rowId: "r0",
          logicalId: "c0",
          input: "alpha question",
          expectedOutput: null,
          trialCount: 2,
          status: "completed",
          output: null,
          scoreSummaries: [],
          p50LatencyMs: 10,
          dispersion: null,
        },
        {
          rowIndex: 1,
          rowId: "r1",
          logicalId: "c1",
          input: { question: "beta question", head_sha: "beta123" },
          expectedOutput: null,
          trialCount: 2,
          status: "task_failed",
          output: null,
          scoreSummaries: [],
          p50LatencyMs: 20,
          dispersion: null,
        },
      ],
      pagination: { page: 1, pageSize: 100, totalRows: 2, hasMore: false },
    });

    let rows: any[] = [];
    const wrapper = mount(ExperimentDetailPage, {
      global: {
        stubs: {
          OTable: {
            props: ["data"],
            watch: {
              data: {
                handler(v: any[]) {
                  rows = v;
                },
                immediate: true,
              },
            },
            template: `<table />`,
          },
        },
      },
    });
    await flushPromises();
    expect(rows).toHaveLength(2);

    (wrapper.vm as any).rowSearch = "alpha";
    await flushPromises();
    expect(rows.map((r) => r.input)).toEqual(["alpha question"]);

    (wrapper.vm as unknown as { rowSearch: string }).rowSearch = "beta123";
    await flushPromises();
    expect(rows.map((r) => r.rowId)).toEqual(["r1"]);

    (wrapper.vm as any).rowSearch = "";
    (wrapper.vm as any).statusFilter = "task_failed";
    await flushPromises();
    expect(rows.map((r) => r.status)).toEqual(["task_failed"]);
  });

  it("renders one dataset row with aggregate scores and opens all of its trials", async () => {
    const experiment = makeExperiment({
      id: "exp-1",
      trialCount: 3,
      scorers: [{ id: "judge", version: 1 }],
    });
    get.mockResolvedValue(
      makeExperimentDetail(experiment, {
        results: {
          executions: [],
          scores: [],
          dispersionSummary: { highDispersionRowCount: 1 },
          scoreSummaries: [
            {
              scorerId: "judge",
              scorerVersion: 1,
              name: "answer_quality",
              scoreConfigId: "quality",
              scoreConfigName: "answer_quality",
              scoreConfigVersion: 2,
              sampleCount: 3,
              errorCount: 0,
              pendingCount: 0,
              noReferenceCount: 0,
              noTraceCount: 0,
              skippedCount: 0,
              value: { kind: "numeric", mean: 0.75 },
            },
          ],
        },
      }),
    );
    listRows.mockResolvedValue({
      rows: [
        {
          rowIndex: 0,
          rowId: "row-1",
          logicalId: "case-1",
          input: "question",
          expectedOutput: null,
          trialCount: 3,
          status: "completed",
          output: null,
          scoreSummaries: [
            {
              scorerId: "judge",
              scorerVersion: 1,
              value: { kind: "numeric", mean: 0.75 },
            },
          ],
          p50LatencyMs: 840,
          dispersion: {
            rowId: "row-1",
            logicalId: "case-1",
            maxNormalized: 0.42,
            high: true,
            outlierTrialIndex: 2,
          },
        },
      ],
      pagination: { page: 1, pageSize: 100, totalRows: 1, hasMore: false },
    });
    const wrapper = mount(ExperimentDetailPage, {
      global: {
        stubs: {
          OTable: {
            props: ["data", "columns"],
            emits: ["row-click"],
            template: `<table><slot name="toolbar" /><tbody><tr v-for="row in data" :key="row.rowKey"
              @click="$emit('row-click', row)"><td v-for="column in columns" :key="column.id">
                <slot :name="'cell-' + column.id" :row="row">{{ row[column.accessorKey] }}</slot>
              </td></tr></tbody></table>`,
          },
          OTag: {
            props: ["label"],
            template: `<span>{{ label }}<slot /></span>`,
          },
        },
      },
    });
    await flushPromises();

    expect(wrapper.findAll("tbody tr")).toHaveLength(1);
    expect(wrapper.text()).toContain("3 trials");
    expect(wrapper.text()).toContain("0.75");
    expect(wrapper.text()).toContain("High");
    expect(wrapper.text()).toContain("42%");
    const sortButton = wrapper.get('[data-test="ai-experiment-detail-sort-dispersion"]');
    const dispersionCard = wrapper.get('[data-test="ai-experiment-detail-dispersion"]');
    expect(dispersionCard.element.tagName).toBe("BUTTON");

    await wrapper.get("tbody tr").trigger("click");
    await flushPromises();
    expect(getRow).toHaveBeenCalledWith("acme", "exp-1", "row-1", expect.any(AbortSignal));

    listRows.mockClear();
    await sortButton.trigger("click");
    await flushPromises();
    expect(listRows).toHaveBeenCalledWith(
      "acme",
      "exp-1",
      expect.objectContaining({ sort: "dispersion_desc", highDispersionOnly: false }),
      expect.any(AbortSignal),
    );
    expect(sortButton.attributes("aria-pressed")).toBe("true");

    listRows.mockClear();
    await dispersionCard.trigger("click");
    await flushPromises();
    expect(listRows).toHaveBeenCalledWith(
      "acme",
      "exp-1",
      expect.objectContaining({ sort: "dispersion_desc", highDispersionOnly: true }),
      expect.any(AbortSignal),
    );
    expect(sortButton.attributes("aria-pressed")).toBe("true");
    expect(dispersionCard.attributes("aria-pressed")).toBe("true");
  });

  // A clone costs a full run, and it is normally made in order to change
  // something first — so the action opens the seeded form, it does not launch.
  it("opens the create form seeded from this run instead of cloning outright", async () => {
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ id: "exp-1" })));
    const wrapper = mount(ExperimentDetailPage, {
      global: {
        stubs: {
          OTable: { template: `<table />` },
          OButton: {
            emits: ["click"],
            template: `<button v-bind="$attrs" @click="$emit('click')"><slot /></button>`,
          },
        },
      },
    });
    await flushPromises();

    await wrapper.get('[data-test="ai-experiment-detail-clone"]').trigger("click");
    await flushPromises();

    expect(clone).not.toHaveBeenCalled();
    expect(push).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "aiExperimentCreate",
        query: expect.objectContaining({ clone_of: "exp-1" }),
      }),
    );
  });

  it("drops the previous experiment's rows from the table when the route switches experiments", async () => {
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ id: "exp-1" })));
    const wrapper = mount(ExperimentDetailPage, {
      global: {
        stubs: {
          OTable: {
            props: ["loadingResetKey"],
            template: `<table :data-reset="loadingResetKey" />`,
          },
        },
      },
    });
    await flushPromises();
    const resetKey = () => wrapper.get("table").attributes("data-reset");
    expect(resetKey()).toBe("exp-1");

    route.params.id = "exp-2";
    await flushPromises();
    expect(resetKey()).toBe("exp-2");
    route.params.id = "exp-1";
  });

  it("re-fetches the results from the table toolbar", async () => {
    get.mockResolvedValue(makeExperimentDetail(makeExperiment({ id: "exp-1" })));
    const wrapper = mount(ExperimentDetailPage, {
      global: {
        stubs: {
          OTable: { template: `<table><slot name="toolbar-trailing" /></table>` },
          OButton: {
            emits: ["click"],
            template: `<button v-bind="$attrs" @click="$emit('click')"><slot /></button>`,
          },
        },
      },
    });
    await flushPromises();
    const calls = get.mock.calls.length;

    await wrapper.get('[data-test="ai-experiment-detail-refresh-btn"]').trigger("click");
    await flushPromises();

    expect(get.mock.calls.length).toBe(calls + 1);
  });
});
