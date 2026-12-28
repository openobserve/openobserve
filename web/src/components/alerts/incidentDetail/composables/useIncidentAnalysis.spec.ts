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
import { computed, defineComponent, ref } from "vue";
import { VueQueryPlugin } from "@tanstack/vue-query";
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";

const awsConfig = vi.hoisted(() => ({ isCloud: "false", isEnterprise: "true" }));
vi.mock("@/aws-exports", () => ({ default: awsConfig }));
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("@/services/billings", () => ({ default: { get_ai_usage: vi.fn() } }));
vi.mock("@/services/incidents", () => ({
  default: { get: vi.fn(), getEvents: vi.fn(), getRcaRun: vi.fn(), openRcaLiveStream: vi.fn() },
}));

import { queryClient } from "@/composables/query/queryClient";
import i18n from "@/locales";
import BillingService from "@/services/billings";
import incidentsService, { type IncidentWithAlerts, type RcaSummary } from "@/services/incidents";
import store from "@/test/unit/helpers/store";
import {
  rcaRun,
  rcaRunItem,
  rcaRunSummaryLive,
  rcaSummary,
  rcaThread,
} from "@/test/unit/fixtures/rcaThread";
import { useIncidentAnalysis, type IncidentAnalysisState } from "./useIncidentAnalysis";

const service = vi.mocked(incidentsService);

describe("useIncidentAnalysis", () => {
  let analysis: IncidentAnalysisState;
  let wrapper: VueWrapper;
  const tab = ref("overview");
  const threadOpen = ref(true);
  const streams: { runId: string | null; signal: AbortSignal }[] = [];

  /** The page's own rule for when the run's stream is wanted. */
  const mountPage = async (rca: RcaSummary) => {
    wrapper = mount(
      defineComponent({
        setup() {
          analysis = useIncidentAnalysis({
            org: ref("default"),
            incident: ref({ id: "inc-1", rca } as unknown as IncidentWithAlerts),
            triggers: ref([]),
            streamWanted: computed(() => threadOpen.value || tab.value === "incidentAnalysis"),
          });
          return () => null;
        },
      }),
      { global: { plugins: [i18n, store, [VueQueryPlugin, { queryClient }]] } },
    );
    await flushPromises();
  };
  const live = () => rcaSummary({ current_run: rcaRun() });

  beforeEach(() => {
    vi.clearAllMocks();
    queryClient.clear();
    awsConfig.isCloud = "false";
    tab.value = "overview";
    threadOpen.value = true;
    streams.length = 0;
    service.getEvents.mockResolvedValue({ data: { events: [] } } as never);
    service.getRcaRun.mockResolvedValue({ data: { report: "" } } as never);
    service.openRcaLiveStream.mockImplementation((_org, _id, runId, { onEvent, signal }) => {
      streams.push({ runId, signal: signal! });
      onEvent({ event: "thread", data: rcaThread() } as never);
      onEvent({ event: "summary", data: rcaRunSummaryLive() } as never);
      return new Promise(() => {});
    });
  });
  afterEach(() => wrapper.unmount());

  it("keeps one stream and the thread's steps while the reader moves between tabs", async () => {
    await mountPage(live());
    const opened = streams.length;
    const { runId, signal } = streams[opened - 1];
    expect(runId).toBe("run-2");
    const steps = analysis.threadView.column.thread?.steps;
    expect(steps).toHaveLength(2);

    for (const next of ["incidentAnalysis", "logs", "incidentAnalysis", "overview"]) {
      tab.value = next;
      await flushPromises();
      expect(analysis.threadView.column.thread?.steps).toEqual(steps);
      expect(analysis.threadView.column.status).toBe("ready");
    }
    expect(streams).toHaveLength(opened);
    expect(signal.aborted).toBe(false);
  });

  it("closing the thread away from the analysis lets the run's stream go", async () => {
    await mountPage(live());
    const { signal } = streams[streams.length - 1];
    threadOpen.value = false;
    await flushPromises();
    expect(signal.aborted).toBe(true);
    // The page still follows the live run's state, without its thread.
    expect(streams.at(-1)?.runId).toBeNull();
  });

  it("knows no cost or balance outside cloud", async () => {
    await mountPage(live());
    expect(BillingService.get_ai_usage).not.toHaveBeenCalled();
    expect([analysis.nextRunCost, analysis.creditsRemaining]).toEqual([null, null]);
  });

  it("counts the next run as a re-analysis only once a run has completed", async () => {
    awsConfig.isCloud = "true";
    vi.mocked(BillingService.get_ai_usage).mockResolvedValue({
      data: { costs: { incident: 50, incident_reanalysis: 5 }, credits_remaining: 120 },
    } as never);
    await mountPage(live());
    expect([analysis.nextRunCost, analysis.creditsRemaining]).toEqual([50, 120]);
    wrapper.unmount();

    await mountPage(rcaSummary({ state: "completed", report_run: rcaRunItem() }));
    expect(analysis.nextRunCost).toBe(5);
  });

  it("shows no cost when the usage cannot be read", async () => {
    awsConfig.isCloud = "true";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(BillingService.get_ai_usage).mockRejectedValue(new Error("down"));
    await mountPage(live());
    expect(analysis.nextRunCost).toBeNull();
  });
});
