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

import { describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

type OnEvent = (e: { event: string; data: Record<string, unknown> }) => void;
const streams = vi.hoisted(() => [] as { runId: string; onEvent: OnEvent }[]);

vi.mock("@/services/incidents", () => ({
  default: {
    openRcaLiveStream: vi.fn(
      (_org: string, _case: string, runId: string, opts: { onEvent: OnEvent }) => {
        streams.push({ runId, onEvent: opts.onEvent });
        return new Promise(() => {});
      },
    ),
  },
}));
vi.mock("@/components/alerts/rca/RcaVerdictSummary.vue", () => ({
  default: { name: "RcaVerdictSummary", template: '<div class="verdict-stub" />' },
}));

import SecurityCaseAnalysis from "./SecurityCaseAnalysis.vue";

const run = { run_id: "run-1", started_at: 1_000_000, has_record: true };
const base = {
  orgId: "default",
  caseId: "case-1",
  canRun: true,
  triggering: false,
  cancelling: false,
  offReason: null,
};

describe("SecurityCaseAnalysis", () => {
  it("asks for the verdict again when the live run ends under the same id", async () => {
    const w = mount(SecurityCaseAnalysis, {
      props: {
        ...base,
        rca: { ...run, state: "running", summary: {}, history: [] } as any,
        report: "",
        shownRunId: null,
      },
    });
    expect(streams.map((s) => s.runId)).toEqual(["run-1"]);
    streams[0].onEvent({ event: "summary", data: { run_id: "run-1", legacy: false } });

    await w.setProps({
      rca: {
        ...run,
        state: "completed",
        summary: {},
        report_run: { ...run, state: "completed" },
        history: [],
      } as any,
      report: "## What happened",
      shownRunId: "run-1",
    });
    expect(streams.map((s) => s.runId)).toEqual(["run-1", "run-1"]);
    streams[1].onEvent({ event: "summary", data: { run_id: "run-1", legacy: false } });
    await flushPromises();
    expect(w.find(".verdict-stub").exists()).toBe(true);
    w.unmount();
  });
});
