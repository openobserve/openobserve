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
import { beforeEach, describe, expect, it, vi } from "vitest";

const { follow, toast, rcaCalls } = vi.hoisted(() => ({
  follow: vi.fn(),
  toast: vi.fn(),
  rcaCalls: { retryReport: vi.fn() },
}));
vi.mock("@/components/ai-assistant/shell/rcaFollow", () => ({ useRcaFollow: () => ({ follow }) }));
vi.mock("@/lib/feedback/Toast/useToast", () => ({ toast }));
vi.mock("@/composables/useIncidentRca", async () => {
  const { ref } = await import("vue");
  const names =
    "summary reportRun viewedRun stale currentError reportText reportVerdict reportLoading reportFailed threadRunId threadLive threadRunIsV1 thread threadStatus runSummary runSummaryStatus steering steeringStatus triggering cancelling resumeRunId resuming refusal";
  const refs = Object.fromEntries(names.split(" ").map((name) => [name, ref(null)]));
  const calls = { trigger: vi.fn(), cancel: vi.fn(), viewRun: vi.fn(), retryLive: vi.fn() };
  const retryReport = rcaCalls.retryReport;
  return {
    useIncidentRca: () => ({ ...refs, history: ref([]), ...calls, resume: vi.fn(), retryReport }),
  };
});

import { queryClient } from "@/composables/query/queryClient";
import i18n from "@/locales";
import alerts from "@/services/alerts";
import incidents, { type Incident } from "@/services/incidents";
import { rcaSummary } from "@/test/unit/fixtures/rcaThread";
import { axiosReply } from "@/test/unit/helpers/mockService";
import router from "@/test/unit/helpers/router";
import store from "@/test/unit/helpers/store";
import IncidentPanelActions from "./IncidentPanelActions.vue";
import IncidentPanelAnalysis from "./IncidentPanelAnalysis.vue";

const getIncident = vi.spyOn(incidents, "get");
vi.spyOn(incidents, "getEvents").mockResolvedValue(axiosReply({ events: [] }));
vi.spyOn(alerts, "listByFolderId").mockResolvedValue(axiosReply({ list: [] }));
const plugins = [i18n, store, router];

beforeEach(() => {
  vi.clearAllMocks();
  queryClient.clear();
  if (!router.hasRoute("incidentDetail"))
    router.addRoute({
      name: "incidentDetail",
      path: "/incidents/:id",
      component: { template: "<i/>" },
    });
});

describe("IncidentPanelAnalysis", () => {
  const mountPanel = () =>
    mount(IncidentPanelAnalysis, {
      props: { org: "default", incidentId: "7" },
      global: {
        plugins,
        stubs: {
          IncidentRCAAnalysis: {
            name: "IncidentRCAAnalysis",
            props: ["layout", "incidentId", "firings", "alertsNow", "reportFailed"],
            emits: ["open-report", "retry-report"],
            template: `<div data-test="analysis">{{ layout }} {{ incidentId }}<slot name="after-record" /></div>`,
          },
        },
      },
    });

  it("reads the incident and shows its analysis with a way to the full one", async () => {
    getIncident.mockResolvedValue(axiosReply({ id: "7", title: "Disk", rca: null, triggers: [] }));
    const wrapper = mountPanel();
    expect(wrapper.find('[data-test="incident-panel-loading"]').exists()).toBe(true);
    await flushPromises();

    expect(getIncident).toHaveBeenCalledWith("default", "7");
    expect(wrapper.get('[data-test="analysis"]').text()).toContain("assistant 7");
    await wrapper.get('[data-test="incident-panel-open-full"]').trigger("click");
    expect(wrapper.emitted("open-full")).toHaveLength(1);
  });

  it("opens the report, reads a failed one again and knows what fires now", async () => {
    const now = Date.now() * 1000;
    const triggers = [{ alert_id: "a", alert_name: "Disk", alert_fired_at: now }];
    getIncident.mockResolvedValue(axiosReply({ id: "7", status: "open", rca: null, triggers }));
    const wrapper = mountPanel();
    await flushPromises();
    const shown = wrapper.getComponent({ name: "IncidentRCAAnalysis" });
    expect(shown.props("alertsNow")).toMatchObject({ lastFiring: now });

    shown.vm.$emit("open-report");
    expect(wrapper.emitted("open-full")).toEqual([["report"]]);
    shown.vm.$emit("retry-report");
    expect(rcaCalls.retryReport).toHaveBeenCalled();
  });

  it("offers a retry when the incident cannot be read", async () => {
    getIncident.mockRejectedValue(new Error("down"));
    const wrapper = mountPanel();
    await flushPromises();
    const failed = wrapper.get('[data-test="incident-panel-error"]');

    getIncident.mockResolvedValue(axiosReply({ id: "7", rca: null, triggers: [] }));
    await failed.get("button").trigger("click");
    await flushPromises();
    expect(wrapper.find('[data-test="analysis"]').exists()).toBe(true);
  });
});

describe("IncidentPanelActions", () => {
  const mountActions = (rca: Incident["rca"]) =>
    mount(IncidentPanelActions, {
      props: { org: "default", incident: { id: "7", rca } as Incident },
      global: { plugins },
    });

  it("follows the run in the assistant, when there is one", async () => {
    const wrapper = mountActions(rcaSummary({ run_id: "run-7", state: "running" }));
    const button = wrapper.get('[data-test="incident-list-panel-follow"]');
    expect(button.attributes("aria-label")).toBe(
      i18n.global.t("alerts.incidents.v8.list.followRun"),
    );
    await button.trigger("click");

    expect(follow).toHaveBeenCalledWith(
      { org: "default", incidentId: "7", runId: "run-7" },
      button.element,
    );
    expect(mountActions(null).find('[data-test="incident-list-panel-follow"]').exists()).toBe(
      false,
    );
  });

  it("copies a link to the AI analysis tab, and says when that failed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const share = mountActions(null).get('[data-test="incident-list-panel-share"]');
    await share.trigger("click");
    await flushPromises();
    expect(writeText).toHaveBeenCalledWith(expect.stringMatching(/\/7\?.*tab=incidentAnalysis/));
    expect(toast).not.toHaveBeenCalled();

    writeText.mockRejectedValue(new Error("denied"));
    await share.trigger("click");
    await flushPromises();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ variant: "error" }));
    vi.unstubAllGlobals();
  });
});
