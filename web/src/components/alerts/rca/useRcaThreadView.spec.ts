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

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, reactive } from "vue";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";

vi.mock("@/services/incidents", () => ({ default: { steerRca: vi.fn() } }));
const push = vi.hoisted(() => vi.fn());
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => ({ push }),
}));

import i18n from "@/locales";
import store from "@/test/unit/helpers/store";
import {
  rcaRun,
  rcaRunItem,
  rcaRunSummary,
  rcaRunSummaryLegacy,
  rcaSteering,
  rcaSummary,
  rcaThread,
} from "@/test/unit/fixtures/rcaThread";
import incidentsService from "@/services/incidents";
import { useRcaThreadView, type RcaThreadSource, type RcaThreadView } from "./useRcaThreadView";

const steerRca = vi.mocked(incidentsService.steerRca);

/** The latest run, run-2, is live and the reader follows it. */
const liveSource = (over: Partial<RcaThreadSource> = {}): RcaThreadSource => ({
  orgId: "default",
  incidentId: "inc-1",
  rca: rcaSummary({ current_run: rcaRun() }),
  viewedRun: null,
  history: [rcaRunItem({ run_id: "run-2", state: "running" }), rcaRunItem()],
  threadRunId: "run-2",
  threadLive: true,
  threadRunIsV1: false,
  thread: rcaThread(),
  threadStatus: "ready",
  runSummary: null,
  steering: rcaSteering(),
  steeringStatus: "ready",
  triggering: false,
  resuming: false,
  resumeRunId: null,
  fromCase: null,
  ...over,
});

describe("useRcaThreadView", () => {
  let source: RcaThreadSource;
  let view: RcaThreadView;
  let wrapper: VueWrapper | null = null;

  const mountView = (over: Partial<RcaThreadSource> = {}) => {
    source = reactive(liveSource(over)) as RcaThreadSource;
    wrapper = mount(
      defineComponent({
        setup() {
          view = useRcaThreadView(source);
          return () => null;
        },
      }),
      { global: { plugins: [i18n, store] } },
    );
  };

  beforeEach(() => {
    store.state.zoConfig.incidents_rca_enabled = true;
    push.mockClear();
    steerRca.mockReset().mockResolvedValue({ data: { run_state: "running" } } as never);
  });
  afterEach(() => wrapper?.unmount());

  it("steers the thread's run on this incident", async () => {
    mountView();
    expect(view.canSteer).toBe(true);
    await view.column.send("Check the pool");
    await flushPromises();

    expect(steerRca).toHaveBeenCalledWith("default", "inc-1", "run-2", {
      text: "Check the pool",
      kind: "message",
    });
  });

  it("steers the case's run when a case's escalation opened the incident", async () => {
    mountView({ fromCase: { id: "case-9" } as RcaThreadSource["fromCase"] });
    await view.steer({ text: "Look again", kind: "message" });

    expect(steerRca.mock.calls[0][1]).toBe("case-9");
    expect(view.column.fromCase).toBe(true);
    view.openCase();
    expect(push).toHaveBeenCalledWith({
      name: "securityCases",
      query: { org_identifier: "default", case: "case-9", tab: "analysis" },
    });
  });

  it("follows the source: an earlier run is neither steered nor resumed", () => {
    mountView({ resumeRunId: "run-2" });
    expect([view.canSteer, view.canResume]).toEqual([true, true]);

    source.viewedRun = rcaRunItem();
    source.threadRunId = "run-1";

    expect([view.canSteer, view.canResume]).toEqual([false, false]);
    expect(view.column.runState).toBe("completed");
  });

  it("says why no run can start", () => {
    store.state.zoConfig.incidents_rca_enabled = false;
    mountView();
    expect(view.canStart).toBe(false);
    expect(view.column.canReanalyze).toBe(false);
    expect(view.startLockedReason).toBeTruthy();
  });

  it("numbers evidence only from a record of the thread's own run", () => {
    mountView({ runSummary: { ...rcaRunSummary(), run_id: "run-2" } });
    expect(view.recordSummary?.run_id).toBe("run-2");
    expect(view.evidenceNumbers).not.toBeNull();

    source.runSummary = { ...rcaRunSummary(), run_id: "run-1" };
    expect(view.recordSummary).toBeNull();

    source.runSummary = { ...rcaRunSummaryLegacy(), run_id: "run-2" };
    expect(view.evidenceNumbers).toBeNull();
  });

  it("names the thread's run by its own number, or by its time without one", () => {
    mountView({
      history: [rcaRunItem({ run_id: "run-2", state: "running", run_number: 7 }), rcaRunItem()],
    });
    expect(view.runLabel).toMatch(/^Run 7 · /);

    source.history = [rcaRunItem({ run_id: "run-2", state: "running", run_number: undefined })];
    expect(view.runLabel).not.toMatch(/Run/);
    expect(view.runLabel).toBeTruthy();
  });
});
