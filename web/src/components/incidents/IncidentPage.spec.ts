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
import { nextTick } from "vue";
import { expect, it, onTestFinished, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import { createStore } from "vuex";
import { fullConfigLoad } from "@/composables/useFullConfigLoad";
import { RESPOND_IDLE_MS } from "@/composables/incidents/useDeferredLayout";
import incidents, {
  type ChangeRow,
  type IncidentContext,
  type IncidentEvent,
  type IncidentRecoveryCheck,
  type IncidentWithAlerts,
} from "@/services/incidents";
import { INCIDENT_EVENTS_POLL_MS } from "@/services/incidents.queries";
import {
  rcaEvidenceEntry,
  rcaRunSummary,
  rcaSummary,
  rcaThread,
} from "@/test/unit/fixtures/rcaThread";
import { axiosReply } from "@/test/unit/helpers/mockService";
import IncidentPage from "./IncidentPage.vue";
import IncidentPageHeader from "./IncidentPageHeader.vue";
import { INCIDENT_PHONE_MEDIA, incidentLayoutKey, saveIncidentLayout } from "./incidentLayout";
import StartedHerePanel from "./respond/StartedHerePanel.vue";
import { BRIEF_POLL_MS } from "./useIncidentPoll";

vi.mock("@/services/incidents", () => ({
  default: {
    acknowledge: vi.fn(),
    get: vi.fn(),
    getReview: vi.fn(),
    getEvents: vi.fn(),
    getBrief: vi.fn(),
    listLinks: vi.fn(),
    getRecoveryChecks: vi.fn(),
    getDefaultRecoveryCheck: vi.fn(),
    getContexts: vi.fn(),
    getContext: vi.fn(),
    getRunFeedback: vi.fn(),
    getRcaRunSummary: vi.fn(),
    getRcaRunThread: vi.fn(),
    openRcaLiveStream: vi.fn().mockResolvedValue({ ended: true }),
    recordMitigation: vi.fn(),
    restoreIncident: vi.fn(),
  },
}));
vi.mock("@/services/product_analytics", () => ({ default: { track: vi.fn() } }));

const started = 1_700_000_000_000;
const incident: IncidentWithAlerts = {
  id: "incident-1",
  org_id: "test-org",
  status: "open",
  phase: "open",
  severity: "P2",
  first_alert_at: started * 1_000,
  last_alert_at: started * 1_000,
  alert_count: 0,
  created_at: started * 1_000,
  updated_at: started * 1_000,
  rca: null,
  alerts: [],
  triggers: [],
};

async function mountPage(
  id: string,
  width?: number,
  sloRoute = false,
  archiveAdmin?: boolean,
  viewerEmail?: string,
) {
  const matchMedia = window.matchMedia;
  if (width !== undefined) {
    window.matchMedia = (query) => ({
      matches: query === INCIDENT_PHONE_MEDIA && width <= 760,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    });
  }
  vi.mocked(incidents.getContexts).mockResolvedValue(axiosReply([]));
  vi.mocked(incidents.getReview).mockRejectedValue({
    isAxiosError: true,
    response: { status: 404 },
  });
  vi.mocked(incidents.listLinks).mockResolvedValue(axiosReply([]));
  vi.mocked(incidents.getRecoveryChecks).mockResolvedValue(
    axiosReply({ checks: [], due_at: null }),
  );
  vi.mocked(incidents.getDefaultRecoveryCheck).mockResolvedValue(
    axiosReply({
      state: "no_signal",
      expect_effect_secs: 600,
      volume_floor_pct: 50,
      scopes: 0,
    }),
  );
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/incidents", name: "incidentList", component: { render: () => null } },
      { path: "/incidents/:id", component: IncidentPage },
      { path: "/logs", component: { render: () => null } },
      ...(sloRoute
        ? [{ path: "/slos/:slo_id", name: "sloDetail", component: { render: () => null } }]
        : []),
    ],
  });
  await router.push(`/incidents/${id}`);
  const loadedOrg = fullConfigLoad.loadedOrg;
  if (archiveAdmin !== undefined) fullConfigLoad.loadedOrg = "test-org";
  const store = createStore({
    state: {
      selectedOrganization: { identifier: "test-org" },
      userInfo: viewerEmail ? { email: viewerEmail } : undefined,
      zoConfig:
        archiveAdmin === undefined
          ? {}
          : { incidents_v2_enabled: true, is_org_admin: archiveAdmin },
      timezone: "UTC",
    },
  });
  vi.useFakeTimers();
  vi.setSystemTime(started);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  const key = incidentLayoutKey(incident.org_id, viewerEmail ?? "", id);
  saveIncidentLayout(key, {});
  const wrapper = mount(IncidentPage, {
    attachTo: document.body,
    global: {
      plugins: [router, store],
      stubs: {
        OPageLayout: { template: "<div><slot name='header' /><slot /></div>" },
        IncidentPageHeader: width === undefined && archiveAdmin === undefined,
        ...(archiveAdmin !== undefined
          ? {
              ODropdown: {
                template:
                  "<div data-test='archive-test-menu'><slot name='trigger' /><slot /></div>",
              },
              ODropdownItem: { template: "<button type='button'><slot /></button>" },
            }
          : {}),
      },
    },
  });
  return {
    router,
    wrapper,
    dispose() {
      wrapper.unmount();
      fullConfigLoad.loadedOrg = loadedOrg;
      saveIncidentLayout(key, {});
      hidden.mockRestore();
      vi.useRealTimers();
      if (width !== undefined) window.matchMedia = matchMedia;
    },
  };
}

const archiveDay = started * 1_000;
const archivedIncident: IncidentWithAlerts = {
  ...incident,
  id: "archived-page",
  number: 2490,
  title: "Payment retries",
  status: "resolved",
  phase: "resolved",
  created_at: archiveDay - 86_400_000_000,
  archived_at: archiveDay,
  archived_by: "Sam Patel",
};

it("keeps Restore applied across a stale detail read and refreshes the Record immediately", async () => {
  const viewerEmail = "priya@example.com";
  const restored = { ...archivedIncident, archived_at: undefined, archived_by: undefined };
  const restoredEvent: IncidentEvent = {
    type: "Restored",
    seq: 1,
    timestamp: archiveDay,
    data: { user_id: viewerEmail },
  };
  let detail = archivedIncident;
  let events: IncidentEvent[] = [];
  vi.mocked(incidents.get).mockImplementation(async () => axiosReply(detail));
  vi.mocked(incidents.getBrief).mockResolvedValue(axiosReply({ computed_at: archiveDay }));
  const getEvents = vi
    .mocked(incidents.getEvents)
    .mockImplementation(async () => axiosReply({ seq: events.length, events }));
  vi.mocked(incidents.restoreIncident).mockImplementation(async () => {
    events = [restoredEvent];
    return axiosReply(restored);
  });
  const { wrapper, dispose } = await mountPage(
    archivedIncident.id,
    undefined,
    false,
    true,
    viewerEmail,
  );
  try {
    await vi.advanceTimersByTimeAsync(1);
    const header = wrapper.getComponent(IncidentPageHeader);
    const archived = header.get('[data-test="incident-archived-status"]');
    expect(archived.text()).toContain("Archived");
    expect(archived.text()).toContain("by Sam Patel");
    const menu = header
      .findAll('[data-test="archive-test-menu"]')
      .find((item) => item.find('[aria-label="More actions"]').exists());
    for (const action of ["Copy link", "Share", "Export", "Copy ID"]) {
      expect(menu?.text()).toContain(action);
    }
    expect(menu?.text()).not.toMatch(/Reopen|Merge|Unmerge|Split/);
    expect(header.findAll("button").some((button) => button.text() === "Reopen")).toBe(false);
    const button = header.get('[data-test="incident-restore-btn"]');
    expect(button.text()).toBe("Restore");
    const eventReads = getEvents.mock.calls.length;
    await button.trigger("click");
    await vi.advanceTimersByTimeAsync(1);
    expect(incidents.restoreIncident).toHaveBeenCalledWith("test-org", archivedIncident.id);
    expect(header.find('[data-test="incident-archived-status"]').exists()).toBe(false);
    expect(header.find('[data-test="incident-restore-btn"]').exists()).toBe(false);
    expect(header.findAll("button").some((entry) => entry.text() === "Reopen")).toBe(true);
    expect(header.get('[data-test="incident-phase"]').text()).toBe("Resolved");
    expect(getEvents).toHaveBeenCalledTimes(eventReads + 1);
    expect(wrapper.get('[data-test="incident-record-rail"]').text()).toContain(
      `${viewerEmail} restored the incident`,
    );

    detail = { ...restored, title: "Payment retries updated" };
    events = [
      restoredEvent,
      { type: "Comment", seq: 2, timestamp: archiveDay + 1, data: { comment: "Follow-up" } },
    ];
    await vi.advanceTimersByTimeAsync(INCIDENT_EVENTS_POLL_MS);
    expect(header.props("incident")?.title).toBe(detail.title);
    expect(header.find('[data-test="incident-archived-status"]').exists()).toBe(false);
  } finally {
    dispose();
  }
});

it.each([
  ["phone admin", 390, true],
  ["phone responder", 390, false],
  ["desktop responder", undefined, false],
] as const)("shows the archived layout for a %s", async (_, width, admin) => {
  const originalResizeObserver = globalThis.ResizeObserver;
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  onTestFinished(() => {
    globalThis.ResizeObserver = originalResizeObserver;
  });
  if (width !== undefined) await import("./header/IncidentPhoneSummary.vue");
  vi.mocked(incidents.get).mockResolvedValue(axiosReply(archivedIncident));
  vi.mocked(incidents.getBrief).mockResolvedValue(axiosReply({ computed_at: archiveDay }));
  vi.mocked(incidents.getEvents).mockResolvedValue(axiosReply({ seq: 0, events: [] }));
  const { wrapper, dispose } = await mountPage(archivedIncident.id, width, false, admin);
  try {
    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    if (width !== undefined) {
      expect(wrapper.find('[data-test="incident-phone-summary"]').exists()).toBe(true);
    }
    const header = wrapper.getComponent(IncidentPageHeader);
    expect(header.find('[data-test="incident-archived-status"]').exists()).toBe(true);
    expect(header.find('[data-test="incident-restore-btn"]').exists()).toBe(false);
    const restore = wrapper.find('[data-test="incident-restore-btn"]');
    expect(restore.exists()).toBe(admin);
    if (admin) expect(restore.classes()).toContain("w-full");
    expect(wrapper.findAll("button").some((button) => button.text() === "Reopen")).toBe(false);
  } finally {
    dispose();
  }
});

it("renders Archived and Restored as dated human events in Record", async () => {
  const at = archiveDay - 1_000_000;
  vi.mocked(incidents.get).mockResolvedValue(axiosReply(archivedIncident));
  vi.mocked(incidents.getBrief).mockResolvedValue(axiosReply({ computed_at: archiveDay }));
  vi.mocked(incidents.getEvents).mockResolvedValue(
    axiosReply({
      seq: 2,
      events: [
        { type: "Archived", timestamp: at, data: { user_id: "Sam Patel" } },
        { type: "Restored", timestamp: archiveDay, data: { user_id: "Priya Shah" } },
      ],
    }),
  );
  const { wrapper, dispose } = await mountPage(archivedIncident.id);
  try {
    await vi.advanceTimersByTimeAsync(1);
    const rows = wrapper.get('[data-test="incident-record-rail"]').findAll("li");
    expect(rows.map((row) => row.get("span:last-child").text())).toEqual([
      "Sam Patel archived the incident",
      "Priya Shah restored the incident",
    ]);
    for (const row of rows) {
      expect(row.get("time").text()).toContain("14 Nov");
      expect(row.get('span[aria-hidden="true"]').classes()).toContain("bg-text-secondary");
    }
  } finally {
    dispose();
  }
});

it("shows acknowledgment sources and theory revisions in Record", async () => {
  const at = started * 1_000;
  vi.mocked(incidents.get).mockResolvedValue(axiosReply(incident));
  vi.mocked(incidents.getBrief).mockResolvedValue(axiosReply({ computed_at: at }));
  vi.mocked(incidents.getEvents).mockResolvedValue(
    axiosReply({
      seq: 3,
      events: [
        { type: "Acknowledged", timestamp: at, data: { user_id: "Priya" } },
        {
          type: "Acknowledged",
          timestamp: at + 1_000_000,
          data: { user_id: "Marcus", source: "slack" },
        },
        {
          type: "CauseTheoryChanged",
          timestamp: at + 2_000_000,
          data: {
            run_id: "run",
            was: "Traffic spike",
            theory: "Database saturation",
            part_id: "part",
            unconfirmed: true,
          },
        },
      ],
    }),
  );
  const { wrapper, dispose } = await mountPage(incident.id);
  try {
    await vi.advanceTimersByTimeAsync(1);
    const rows = wrapper.get('[data-test="incident-record-rail"]').findAll("li");
    expect(rows.map((row) => row.get("span:last-child").text())).toEqual([
      "Priya acknowledged the incident",
      "Marcus acknowledged the incident via Slack",
      "Cause theory changed: Traffic spike → Database saturation · unconfirmed",
    ]);
    expect(rows[2].get("time").attributes("datetime")).toBe(
      new Date(started + 2_000).toISOString(),
    );
  } finally {
    dispose();
  }
});

it("shows the initial Cause verdict and Started here while the pointer is inside Respond", async () => {
  const id = "initial-respond-evidence";
  const at = started * 1_000;
  const detail = Promise.withResolvers<Awaited<ReturnType<typeof incidents.get>>>();
  const contexts = Promise.withResolvers<Awaited<ReturnType<typeof incidents.getContexts>>>();
  const source: IncidentContext = {
    id: "declared-logs",
    kind: "logs",
    role: "declared",
    title: "Checkout error logs",
  };
  const run = rcaSummary({ state: "completed", outcome: "root_cause_identified" });
  const summary = rcaRunSummary();
  vi.mocked(incidents.get).mockReturnValue(detail.promise);
  vi.mocked(incidents.getEvents).mockResolvedValue(axiosReply({ seq: 0, events: [] }));
  vi.mocked(incidents.getBrief).mockResolvedValue(axiosReply({ computed_at: at }));
  vi.mocked(incidents.getContext).mockResolvedValue(axiosReply(source));
  vi.mocked(incidents.getRunFeedback).mockResolvedValue(axiosReply([]));
  vi.mocked(incidents.openRcaLiveStream).mockImplementation(async (_org, _id, runId, options) => {
    if (runId === run.run_id) options.onEvent({ event: "summary", data: summary });
    return { ended: true };
  });
  vi.mocked(incidents.getContexts).mockReturnValueOnce(contexts.promise);
  const { wrapper, dispose } = await mountPage(id);
  try {
    await vi.advanceTimersByTimeAsync(1);
    wrapper
      .get('[data-test="incident-respond-grid"]')
      .element.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));

    detail.resolve(axiosReply({ ...incident, id, declared_from: "logs", rca: run }));
    await vi.advanceTimersByTimeAsync(1);
    contexts.resolve(axiosReply([source]));
    await vi.advanceTimersByTimeAsync(1);

    const cause = wrapper.get('[data-test="incident-cause-card"]');
    expect(cause.attributes("data-state")).toBe("verdict");
    expect(cause.text()).toContain(summary.card.headline);
    expect(cause.text()).toContain("See reasoning");
    expect(wrapper.get('[data-test="incident-started-here"]').text()).toContain(source.title);
    expect(wrapper.getComponent(IncidentPageHeader).props("pendingCount")).toBe(0);
  } finally {
    dispose();
    vi.mocked(incidents.openRcaLiveStream).mockResolvedValue({ ended: true });
  }
});

it("retries a failed header refresh on later event 304s before advancing Updated", async () => {
  await import("./respond/RecoveryCard.vue");
  const interval = INCIDENT_EVENTS_POLL_MS;
  const stage = () => Math.floor((Date.now() - started) / interval);
  const get = vi.mocked(incidents.get).mockImplementation(async () => {
    if (stage() === 1 || stage() === 2) throw new Error("Detail unavailable");
    return axiosReply(stage() === 0 ? incident : { ...incident, phase: "mitigated" });
  });
  vi.mocked(incidents.getEvents)
    .mockResolvedValueOnce(axiosReply({ seq: 0, events: [] }))
    .mockResolvedValueOnce(
      axiosReply({ seq: 1, events: [{ type: "Mitigated", timestamp: started * 1_000 }] }),
    )
    .mockResolvedValue({ ...axiosReply(undefined), status: 304 });
  vi.mocked(incidents.getBrief).mockResolvedValue(
    axiosReply({
      computed_at: started * 1_000,
      changes: [],
      change_coverage: { detected_deploys: true, change_events: true, truncated: false },
    }),
  );

  const { wrapper, dispose } = await mountPage(incident.id);
  try {
    await vi.advanceTimersByTimeAsync(1);
    const header = wrapper.getComponent(IncidentPageHeader);
    const initialUpdate = header.props("updatedAt");
    expect(initialUpdate).toBeDefined();
    expect(header.props("incident")?.phase).toBe("open");
    const initialReads = get.mock.calls.length;
    const changed = wrapper.get('[data-respond-panel="changed"]');
    expect(header.props("pendingCount")).toBe(0);
    expect(changed.get("button").attributes("aria-expanded")).toBe("false");
    expect(changed.text()).toContain("0 changes");
    await changed.get("button").trigger("click");
    expect(changed.get("button").attributes("aria-expanded")).toBe("true");
    expect(changed.get("button").attributes("aria-description")).toBe("Kept for this incident");
    expect(wrapper.find('[data-respond-panel="similar"]').exists()).toBe(false);

    const cause = wrapper.get('[data-respond-panel="cause"]');
    const causeToggle = cause.get("[data-respond-toggle]");
    expect(causeToggle.attributes("aria-expanded")).toBe("false");
    expect(cause.text()).toMatch(/Cause\s*Not running/);
    await causeToggle.trigger("click");
    expect(causeToggle.attributes("aria-expanded")).toBe("true");
    expect(cause.get('[data-test="incident-cause-card"]').isVisible()).toBe(true);

    header.vm.$emit("show-all");
    await nextTick();
    const recovery = wrapper.get('[data-test="incident-recovery-card"]');
    expect(recovery.get('[data-test="incident-recovery-state"]').text()).toBe("No recovery signal");
    expect(recovery.find("[data-respond-toggle]").exists()).toBe(false);
    expect(changed.get("button").attributes("aria-expanded")).toBe("true");
    header.vm.$emit("reset-view");
    await nextTick();
    expect(header.props("respondLayout")?.panels.recovery.state).toBe("footer");
    expect(changed.get("button").attributes("aria-expanded")).toBe("false");

    await vi.advanceTimersByTimeAsync(2 * interval);
    expect(get).toHaveBeenCalledTimes(initialReads + 2);
    expect(header.props("updatedAt")).toBe(initialUpdate);
    expect(header.props("staleAge")).toBe("1m");

    await vi.advanceTimersByTimeAsync(interval);
    expect(header.props("incident")?.phase).toBe("mitigated");
    expect(header.props("updatedAt")).toBeGreaterThan(initialUpdate ?? 0);
    expect(header.props("staleAge")).toBeUndefined();
  } finally {
    dispose();
  }
});

it.each(["no_data", "error"] as const)(
  "applies the first late brief immediately and shows a warning for impact availability %s",
  async (availability) => {
    const id = `incident-${availability}`;
    let detail = { ...incident, id };
    const firstBrief = Promise.withResolvers<Awaited<ReturnType<typeof incidents.getBrief>>>();
    vi.mocked(incidents.get).mockImplementation(async () => axiosReply(detail));
    vi.mocked(incidents.getEvents)
      .mockReset()
      .mockResolvedValueOnce(axiosReply({ seq: 0, events: [] }))
      .mockResolvedValue(
        axiosReply({ seq: 1, events: [{ type: "Resolved", timestamp: started * 1_000 }] }),
      );
    vi.mocked(incidents.getBrief).mockReset().mockReturnValue(firstBrief.promise);
    const { wrapper, dispose } = await mountPage(id);
    try {
      await vi.advanceTimersByTimeAsync(1);
      const header = wrapper.getComponent(IncidentPageHeader);
      const changed = wrapper.get('[data-respond-panel="changed"]');
      expect(header.props("incident")?.id).toBe(id);
      expect(changed.get("button").attributes("aria-expanded")).toBe("true");
      expect(wrapper.find('[data-respond-panel="started"]').exists()).toBe(false);
      wrapper
        .get('[data-test="incident-respond-grid"]')
        .element.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));

      firstBrief.resolve(
        axiosReply({
          computed_at: started * 1_000,
          declared_no_alert: true,
          changes: [],
          change_coverage: { detected_deploys: true, change_events: true, truncated: false },
          impact: { availability },
        }),
      );
      await vi.advanceTimersByTimeAsync(1);
      const impact = wrapper.get('[data-respond-panel="impact"]');
      expect(impact.text()).toContain(
        availability === "no_data" ? "Not measured: data missing" : "Could not load",
      );
      expect(impact.classes()).toContain("border-badge-warning-soft-text");
      expect(wrapper.find('[data-respond-panel="started"]').exists()).toBe(false);
      expect(changed.get("button").attributes("aria-expanded")).toBe("false");
      expect(header.props("pendingCount")).toBe(0);

      detail = { ...detail, phase: "resolved" };
      await vi.advanceTimersByTimeAsync(INCIDENT_EVENTS_POLL_MS);
      const next = wrapper.get<HTMLButtonElement>('[data-respond-panel="next"] button');
      expect(header.props("pendingCount")).toBe(2);
      expect(next.attributes("aria-expanded")).toBe("true");

      const focus = vi.spyOn(HTMLElement.prototype, "focus");
      try {
        header.vm.$emit("show-findings", true);
        await nextTick();
        expect(header.props("pendingCount")).toBe(0);
        expect(next.attributes("aria-expanded")).toBe("false");
        expect(document.activeElement).toBe(next.element);
        expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
      } finally {
        focus.mockRestore();
      }
    } finally {
      dispose();
    }
  },
);

it.each(["summary", "metadata"] as const)(
  "uses alert capture for Started here and hides it as an attachment (%s list)",
  async (listShape) => {
    const id = "incident-alert-context";
    const at = started * 1_000;
    const start = at - 300_000_000;
    const end = at - 60_000_000;
    const target: IncidentContext["target"] =
      listShape === "summary"
        ? { signal: "logs", streams: ["orders_original"], sql: "SELECT * FROM orders_original" }
        : undefined;
    const capture: IncidentContext = {
      id: "alert-capture",
      kind: "logs",
      role: "alert",
      title: "Captured query",
      start_at: start,
      end_at: end,
      result_summary: {
        rows: 7,
        buckets: [
          [0, 2],
          [1, 5],
        ],
      },
    };
    vi.mocked(incidents.get).mockResolvedValue(
      axiosReply({
        ...incident,
        id,
        alert_count: 1,
        alerts: [
          {
            id: "opening",
            name: "Checkout errors",
            stream_name: "orders_current",
            query_condition: { type: "sql", sql: "SELECT * FROM orders_current" },
            trigger_condition: { period: 20 },
          },
        ],
        triggers: [
          {
            incident_id: id,
            alert_id: "opening",
            alert_name: "Checkout errors",
            alert_fired_at: at,
            correlation_reason: "alert_id",
            created_at: at,
          },
        ],
      }),
    );
    vi.mocked(incidents.getEvents).mockResolvedValue(axiosReply({ seq: 0, events: [] }));
    vi.mocked(incidents.getBrief).mockResolvedValue(axiosReply({ computed_at: at }));
    const listedCapture =
      listShape === "summary" ? capture : { ...capture, result_summary: undefined };
    const getContexts = vi
      .mocked(incidents.getContexts)
      .mockClear()
      .mockResolvedValueOnce(axiosReply([listedCapture]));
    vi.mocked(incidents.getContext)
      .mockClear()
      .mockResolvedValue(axiosReply({ ...capture, target }));
    const { router, wrapper, dispose } = await mountPage(id);
    try {
      await vi.advanceTimersByTimeAsync(1);
      await flushPromises();
      expect(getContexts.mock.lastCall?.slice(0, 2)).toEqual(["test-org", id]);
      const panel = wrapper.get('[data-respond-panel="started"]');
      expect(panel.text()).toContain("Captured query");
      expect(panel.text()).toContain("7 rows");
      await panel.get("[data-respond-toggle]").trigger("click");
      const evidence = panel.get('[data-test="incident-started-here"]');
      expect(panel.getComponent(StartedHerePanel).props("source")).toMatchObject({
        start,
        end,
        title: "Captured query",
        target: target && { ...target, start_us: start, end_us: end },
      });
      expect(evidence.text()).not.toContain("orders_current");
      if (!target) expect(panel.text()).not.toContain("Original window");
      expect(evidence.text()).toContain("7 rows");
      const histogram = evidence.get('[role="img"][aria-label="Rows per minute"]');
      expect(histogram.findAll("rect").map((bar) => bar.attributes("height"))).toEqual([
        "40",
        "100",
      ]);

      await router.push({ path: `/incidents/${id}`, query: { context: capture.id } });
      await vi.advanceTimersByTimeAsync(1);
      expect(wrapper.find('[data-test="incident-attached-context"]').exists()).toBe(false);
      expect(incidents.getContext).toHaveBeenCalledExactlyOnceWith(
        "test-org",
        id,
        capture.id,
        expect.any(AbortSignal),
      );
    } finally {
      dispose();
    }
  },
);

it("orders the Respond panels and pins the unowned action at 390 wide", async () => {
  const id = "incident-phone";
  let detail: IncidentWithAlerts = {
    ...incident,
    id,
    number: 2490,
    alerts: [{ name: "Checkout errors", stream_name: "checkout" }],
  };
  vi.mocked(incidents.get).mockImplementation(async () => axiosReply(detail));
  vi.mocked(incidents.acknowledge).mockImplementation(async () => {
    const actor = "priya@example.com";
    detail = { ...detail, status: "acknowledged", assigned_to: actor, acknowledged_by: actor };
    return {
      data: undefined,
      ack: { changed: true, acked: actor, assigned_to: actor, acks: [], other_groups_unacked: 0 },
    };
  });
  vi.mocked(incidents.getEvents).mockResolvedValue(axiosReply({ seq: 0, events: [] }));
  vi.mocked(incidents.getBrief).mockResolvedValue(
    axiosReply({ computed_at: started * 1000, changes: [] }),
  );
  const { wrapper, dispose } = await mountPage(id, 390);
  try {
    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    const header = wrapper.get('[data-test="incident-page-header"]');
    expect(header.text()).toContain("INC-2490");
    expect(header.get('[data-test="incident-phase"]').text()).toContain("Open");
    const panels = wrapper
      .findAll("[data-respond-panel]")
      .map((panel) => panel.attributes("data-respond-panel"));
    expect(panels).toEqual([
      "started",
      "impact",
      "next",
      "recovery",
      "changed",
      "cause",
      "timeline",
      "alerts",
    ]);
    const toggle = wrapper.get('[data-respond-panel="impact"] [data-respond-toggle]');
    expect(toggle.classes()).toContain("min-h-11");
    const bar = wrapper.get('[data-test="incident-phone-bottom-bar"]');
    expect(bar.isVisible()).toBe(true);
    const action = bar.get('[data-test="incident-take-ownership-btn"]');
    expect(action.text()).toBe("Take ownership");
    await action.trigger("click");
    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    expect(wrapper.find('[data-test="incident-phone-bottom-bar"]').exists()).toBe(false);
  } finally {
    dispose();
  }
});

it("shows the applied attempt while keeping Not recovering in the pill and status line", async () => {
  await import("./respond/NextActionCard.vue");
  const id = "incident-not-recovering";
  const at = started * 1_000;
  vi.mocked(incidents.get).mockResolvedValue(
    axiosReply({
      ...incident,
      id,
      fix_applied_at: at - 60_000_000,
      fix_applied_by: "priya@example.com",
      fix_attempt_id: "attempt",
      not_recovering_at: at,
    }),
  );
  vi.mocked(incidents.getEvents).mockResolvedValue(
    axiosReply({
      seq: 1,
      events: [
        {
          type: "FixApplied",
          timestamp: at - 60_000_000,
          data: {
            attempt_id: "attempt",
            actor: "priya@example.com",
            kind: "rollback",
            summary: "Roll back orders-api to v3.1",
          },
        },
      ],
    }),
  );
  vi.mocked(incidents.getBrief).mockResolvedValue(axiosReply({ computed_at: at, changes: [] }));
  const { wrapper, dispose } = await mountPage(id, 390);
  try {
    vi.mocked(incidents.getRecoveryChecks).mockResolvedValue(
      axiosReply({
        due_at: null,
        checks: [
          {
            check_id: "check",
            attempt_id: "attempt",
            state: "checking",
            last_value: 11.4,
            measure: { unit: "%" },
            timestamps: {
              created_at: at - 60_000_000,
              updated_at: at,
              trigger_at: at - 60_000_000,
              effect_from_at: at - 60_000_000,
              deadline_at: at + 3_600_000_000,
              verified_at: null,
              soak_until: null,
              last_checked_at: at,
              pass_started_at: null,
            },
          },
        ],
      }),
    );
    await vi.advanceTimersByTimeAsync(30_001);
    await flushPromises();
    const attempt = wrapper.get('[data-test="incident-applied-attempt"]');
    expect(attempt.text()).toContain("Roll back orders-api to v3.1");
    expect(attempt.text()).toContain("Applied 22:12");
    expect(attempt.find("button").exists()).toBe(false);
    expect(wrapper.find('[data-test="incident-next-option-2"]').exists()).toBe(false);
    expect(wrapper.get('[data-test="incident-phase"]').text()).toContain("Not recovering");
    expect(wrapper.get('[data-test="incident-status-line"]').text()).toContain(
      "Not recovering since",
    );
    const screen = wrapper.element.cloneNode(true) as HTMLElement;
    screen.querySelectorAll(".sr-only").forEach((element) => element.remove());
    expect(screen.textContent?.match(/Not recovering/g)?.length).toBe(2);
  } finally {
    dispose();
  }
});

const checkAt = started * 1_000;
const recoveryCheck: IncidentRecoveryCheck = {
  check_id: "readable",
  attempt_id: "attempt",
  generation: 1,
  state: "checking",
  comparator: "gt",
  recover_threshold: 1,
  alert_threshold: 2,
  expect_effect_secs: 600,
  volume_floor_pct: 50,
  measure: { unit: "%" },
  timestamps: {
    created_at: checkAt,
    updated_at: checkAt,
    trigger_at: checkAt,
    effect_from_at: checkAt,
    deadline_at: checkAt + 600_000_000,
    verified_at: null,
    soak_until: null,
    last_checked_at: checkAt,
    pass_started_at: null,
  },
};

function mockRecoveryIncident(id: string, overrides: Partial<IncidentWithAlerts> = {}) {
  vi.mocked(incidents.get).mockResolvedValue(
    axiosReply({
      ...incident,
      id,
      phase: "open",
      status: "acknowledged",
      assigned_to: "priya@example.com",
      fix_attempt_id: "attempt",
      fix_applied_at: checkAt,
      ...overrides,
    }),
  );
  vi.mocked(incidents.getEvents).mockResolvedValue(axiosReply({ seq: 1, events: [] }));
  vi.mocked(incidents.getBrief).mockResolvedValue(
    axiosReply({ computed_at: checkAt, changes: [] }),
  );
}

it("announces relapse while the server incident phase is still mitigated", async () => {
  const id = "mitigated-relapse";
  mockRecoveryIncident(id, { phase: "mitigated", mitigated_at: checkAt });
  vi.mocked(incidents.getEvents).mockResolvedValue(
    axiosReply({
      seq: 2,
      events: [
        { type: "RecoveryVerified", timestamp: checkAt - 1 },
        { type: "RecoveryRelapsed", timestamp: checkAt },
      ],
    }),
  );
  const { wrapper, dispose } = await mountPage(id);
  try {
    await vi.advanceTimersByTimeAsync(1);
    const header = wrapper.getComponent(IncidentPageHeader);
    expect(header.props("incident")?.phase).toBe("mitigated");
    expect(header.props("respondLayout")?.statusLine?.kind).toBe("relapse");
  } finally {
    dispose();
  }
});

it("blocks Record on an assigned, unacknowledged phone incident and points to ownership", async () => {
  await Promise.all([
    import("./respond/NextActionCard.vue"),
    import("./respond/RecordFixDialog.vue"),
  ]);
  const id = "assigned-unacknowledged";
  mockRecoveryIncident(id, { status: "open", fix_attempt_id: undefined });
  const { wrapper, dispose } = await mountPage(id, 390);
  try {
    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    const record = wrapper.get('[data-test="incident-record-it"]');
    expect(record.attributes("aria-disabled")).toBe("true");
    const target = record.attributes("aria-describedby");
    expect(target).toBe("incident-phone-take-ownership");
    expect(wrapper.get(`#${target}`).text()).toBe("Take ownership from More actions.");
    await record.trigger("click");
    await flushPromises();
    expect(document.querySelector('[data-test="record-fix-dialog"]')).toBeNull();
  } finally {
    dispose();
  }
});

it.each([
  ["query", "error", false, "/logs?"],
  ["slo", "no_data", true, "/slos/objective?"],
  ["slo", "error", false, undefined],
] as const)("links %s with %s and an SLO route %s", async (source, verdict, sloRoute, href) => {
  const id = `run-now-${source}-${verdict}`;
  mockRecoveryIncident(id);
  const { wrapper, dispose } = await mountPage(id, undefined, sloRoute);
  try {
    vi.mocked(incidents.getRecoveryChecks).mockResolvedValue(
      axiosReply({
        checks: [
          {
            ...recoveryCheck,
            source,
            source_ref: "objective",
            target:
              source === "query"
                ? { signal: "logs", streams: ["orders"], sql: "SELECT count(*) FROM orders" }
                : undefined,
            recent_samples: [{ generation: 1, verdict, value: null }],
          },
        ],
        due_at: null,
      }),
    );
    await vi.advanceTimersByTimeAsync(INCIDENT_EVENTS_POLL_MS + 1);
    const header = wrapper.getComponent(IncidentPageHeader);
    const link = header.props("recoveryRunNowHref");
    if (href) expect(link?.startsWith(href)).toBe(true);
    else expect(link).toBeUndefined();
  } finally {
    dispose();
  }
});

it("opens the editable recovery scope when the first scope is denied", async () => {
  await import("./respond/RecoveryCard.vue");
  await import("./respond/RecoveryConditionEditor.vue");
  const id = "editable-recovery-scope";
  mockRecoveryIncident(id);
  const { wrapper, dispose } = await mountPage(id);
  try {
    vi.mocked(incidents.getRecoveryChecks).mockResolvedValue(
      axiosReply({
        checks: [
          { check_id: "denied", state: "denied", timestamps: recoveryCheck.timestamps },
          recoveryCheck,
        ],
        due_at: null,
      }),
    );
    await vi.advanceTimersByTimeAsync(INCIDENT_EVENTS_POLL_MS + 1);
    await flushPromises();
    const header = wrapper.getComponent(IncidentPageHeader);
    expect(header.props("canEditRecovery")).toBe(true);
    header.vm.$emit("edit-recovery");
    await nextTick();
    await flushPromises();
    expect(wrapper.get('[data-test="incident-recovery-card"] form').exists()).toBe(true);
  } finally {
    dispose();
  }
});

it("removes cached recovery values from the card after a forbidden poll", async () => {
  await import("./respond/RecoveryCard.vue");
  const id = "recovery-permission-revoked";
  mockRecoveryIncident(id);
  const { wrapper, dispose } = await mountPage(id);
  try {
    vi.mocked(incidents.getRecoveryChecks)
      .mockResolvedValueOnce(
        axiosReply({
          checks: [{ ...recoveryCheck, last_value: 42 }],
          due_at: null,
        }),
      )
      .mockRejectedValueOnce({ isAxiosError: true, response: { status: 403 } });
    await vi.advanceTimersByTimeAsync(INCIDENT_EVENTS_POLL_MS + 1);
    await flushPromises();
    const card = () => wrapper.get('[data-test="incident-recovery-card"]');
    expect(card().text()).toContain("42%");
    await vi.advanceTimersByTimeAsync(INCIDENT_EVENTS_POLL_MS);
    expect(card().text()).toBe("Hidden: stream read access required");
  } finally {
    dispose();
  }
});

it.each([
  ["sends the full scope", "prod", true],
  ["blocks a key over 1,024 characters", "p".repeat(1_024), false],
] as const)("confirms a long observed rollout and %s", async (_, env, fits) => {
  await import("./respond/NextActionCard.vue");
  const id = "long-observed-rollout";
  const reference = "a".repeat(80);
  const service = "orders";
  mockRecoveryIncident(id, {
    fix_attempt_id: undefined,
    fix_applied_at: undefined,
    group_values: { service, env, region: "east" },
  });
  vi.mocked(incidents.getBrief).mockResolvedValue(
    axiosReply({
      computed_at: checkAt,
      onset: { at: checkAt - 60_000_000, precision_secs: 1 },
      changes: [
        {
          at_us: checkAt - 61_000_000,
          onset_relation: "before",
          kind: "deploy",
          service,
          env,
          region: "east",
          ref: "v2",
          from_ref: reference,
          verdict: "regressed",
        },
        {
          at_us: checkAt - 1,
          onset_relation: "after",
          kind: "rollback",
          service,
          env,
          region: "east",
          ref: reference,
          from_ref: "v2",
        },
      ],
    }),
  );
  const record = vi.mocked(incidents.recordMitigation).mockClear();
  record.mockResolvedValue(
    axiosReply({
      attempt_id: "attempt",
      fix_applied_at: checkAt,
      check_ids: [],
    }),
  );
  const { wrapper, dispose } = await mountPage(id);
  try {
    await vi.advanceTimersByTimeAsync(1);
    await flushPromises();
    await wrapper.get('[data-test="incident-observed-confirm"]').trigger("click");
    if (!fits) {
      expect(record).not.toHaveBeenCalled();
      return;
    }
    expect(record).toHaveBeenCalledWith(
      "test-org",
      id,
      expect.objectContaining({
        observed_ref: reference,
        source_ref: reference,
        option_key: `deploy-scope:${JSON.stringify([service, reference, env, "east"])}`,
      }),
    );
  } finally {
    dispose();
  }
});

it("keeps a deferred option's evidence scoped to its run and refreshes creator attribution", async () => {
  await import("./respond/NextActionCard.vue");
  await import("./investigate/EvidenceInspector.vue");
  const id = "deferred-citations";
  const change: ChangeRow = {
    at_us: checkAt - 60_000_000,
    onset_relation: "before",
    kind: "deploy",
    service: "orders",
    from_ref: "v1",
    ref: "v2",
    verdict: "regressed",
    integration_name: "Deploys",
  };
  let runId = "first";
  vi.mocked(incidents.get).mockImplementation(async () =>
    axiosReply({
      ...incident,
      id,
      group_values: { service: change.service },
      rca: rcaSummary({ run_id: runId, state: "completed", outcome: "root_cause_identified" }),
    }),
  );
  vi.mocked(incidents.getEvents)
    .mockResolvedValueOnce(axiosReply({ seq: 0, events: [] }))
    .mockResolvedValue(
      axiosReply({ seq: 1, events: [{ type: "ai_analysis_complete", timestamp: checkAt }] }),
    );
  vi.mocked(incidents.getBrief)
    .mockResolvedValueOnce(
      axiosReply({
        computed_at: checkAt,
        changes: [{ ...change, integration_created_by: "creator@example.com" }],
      }),
    )
    .mockResolvedValue(axiosReply({ computed_at: checkAt + 1, changes: [change] }));
  vi.mocked(incidents.getRunFeedback).mockResolvedValue(axiosReply([]));
  const summaryOf = (run: string) => {
    const number = run === "first" ? 1 : 2;
    return rcaRunSummary({
      run_id: run,
      card: {
        outcome: "root_cause_identified",
        proposed_actions: [
          {
            title: "Roll back orders to v1",
            kind: "rollback",
            detail: "",
            evidence: [number],
          },
        ],
      },
      evidence: [
        rcaEvidenceEntry({
          number,
          kind: "change",
          target: "change",
          link: { signal: "change", streams: [] },
          result_summary: `Deployment evidence from ${run}`,
          citations: [],
        }),
      ],
      hypotheses: [],
    });
  };
  vi.mocked(incidents.getRcaRunSummary).mockImplementation(async (_org, _incident, run) =>
    axiosReply(summaryOf(run)),
  );
  vi.mocked(incidents.getRcaRunThread).mockImplementation(async (_org, _incident, run) =>
    axiosReply(rcaThread({ run_id: run, active: false, steps: [] })),
  );
  vi.mocked(incidents.openRcaLiveStream).mockImplementation(
    async (_org, _incident, run, options) => {
      if (run) options.onEvent({ event: "summary", data: summaryOf(run) });
      return { ended: true };
    },
  );

  const { wrapper, dispose } = await mountPage(id);
  try {
    await vi.advanceTimersByTimeAsync(RESPOND_IDLE_MS + 1);
    await flushPromises();
    const option = () => wrapper.get('[data-test="incident-next-option-1"]');
    const page = wrapper.get('[data-test="incident-respond-grid"]');
    page.element.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    expect(option().text()).toContain("creator@example.com");
    await option().get('[aria-label="Open evidence 1"]').trigger("click");
    await flushPromises();
    const inspected = () =>
      document.querySelector('[data-test="incident-inspector-captured"]')?.textContent;
    expect(inspected()).toContain("Deployment evidence from first");

    runId = "second";
    await vi.advanceTimersByTimeAsync(BRIEF_POLL_MS + 1);
    await flushPromises();
    expect(incidents.openRcaLiveStream).toHaveBeenCalledWith(
      "test-org",
      id,
      "second",
      expect.anything(),
    );
    const layout = wrapper.getComponent(IncidentPageHeader).props("respondLayout");
    expect(layout?.nextOptions?.[0]?.citations?.runId).toBe("first");
    expect(option().find('[aria-label^="Open evidence"]').exists()).toBe(false);
    expect(option().text()).toContain("Deploys");
    expect(option().text()).not.toContain("creator@example.com");
    expect(incidents.getRcaRunThread).toHaveBeenCalledWith(
      "test-org",
      id,
      "first",
      expect.anything(),
    );
    expect(inspected()).toContain("Deployment evidence from first");
  } finally {
    dispose();
  }
});
