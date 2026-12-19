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

vi.mock("@/aws-exports", () => ({
  default: { isEnterprise: "true", isCloud: "false" },
}));

vi.mock("@/services/incidents", async (importOriginal) => {
  const { overlayServiceMock } = await import("@/test/unit/helpers/mockService");
  return overlayServiceMock(await importOriginal(), {
    default: {
      getEvents: vi.fn(),
      postComment: vi.fn(),
    },
  });
});

import { describe, expect, it, beforeEach, vi } from "vitest";
import { mount, flushPromises } from "@vue/test-utils";
import i18n from "@/locales";
import en from "@/locales/languages/en-US.json";
import store from "@/test/unit/helpers/store";
import IncidentTimeline from "@/components/alerts/IncidentTimeline.vue";
import incidentsService from "@/services/incidents";
import { makeAlertSectionRouter } from "@/test/unit/helpers/alertSectionRouter";

const makeEvent = (overrides: Record<string, any> = {}) => ({
  type: "Alert",
  timestamp: 1700000000000000,
  data: { alert_name: "High CPU", count: 1, user_id: undefined },
  ...overrides,
});

async function mountComp(props: Record<string, any> = {}) {
  return mount(IncidentTimeline, {
    props: {
      orgId: "default",
      incidentId: "incident-1",
      visible: true,
      ...props,
    },
    global: { plugins: [i18n, store] },
  });
}

describe("IncidentTimeline - rendering", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [] } });
  });

  it("renders without errors", async () => {
    const w = await mountComp();
    await flushPromises();
    expect(w.exists()).toBe(true);
  });

  it("shows empty state when no events", async () => {
    const w = await mountComp();
    await flushPromises();
    expect(w.text()).toContain("No activity yet");
  });

  it("shows comment input area", async () => {
    const w = await mountComp();
    await flushPromises();
    expect(w.find('[data-test="incident-timeline-comment-input"]').exists()).toBe(true);
  });

  it("shows send button", async () => {
    const w = await mountComp();
    await flushPromises();
    expect(w.find('[data-test="incident-timeline-comment-send"]').exists()).toBe(true);
  });
});

describe("IncidentTimeline - fetchEvents", () => {
  beforeEach(() => vi.clearAllMocks());

  it("calls getEvents with orgId and incidentId on mount when visible=true", async () => {
    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [] } });
    await mountComp({ visible: true });
    await flushPromises();
    expect(incidentsService.getEvents).toHaveBeenCalledWith("default", "incident-1");
  });

  it("does not call getEvents when visible=false", async () => {
    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [] } });
    await mountComp({ visible: false });
    await flushPromises();
    expect(incidentsService.getEvents).not.toHaveBeenCalled();
  });

  it("populates events after fetch", async () => {
    (incidentsService.getEvents as any).mockResolvedValue({
      data: { events: [makeEvent(), makeEvent({ type: "Resolved" })] },
    });
    const w = await mountComp();
    await flushPromises();
    expect(w.vm.events).toHaveLength(2);
  });

  it("drops a standing approval whose run never started a change", async () => {
    (incidentsService.getEvents as any).mockResolvedValue({
      data: {
        events: [
          makeEvent({
            type: "autoresolve_decided",
            data: { run_id: "r1", reason: "standing_approval" },
          }),
          makeEvent({
            type: "autoresolve_ended",
            data: { run_id: "r1", change_started: false },
          }),
        ],
      },
    });
    const w = await mountComp();
    await flushPromises();
    expect(w.vm.events.map((e: any) => e.type)).toEqual(["autoresolve_ended"]);
  });

  it("folds each analysis run into one badge with its step count, steps open on demand", async () => {
    const at = (min: number) => 1700000000000000 + min * 60_000_000;
    const ai = (type: string, min: number, user_id?: string) =>
      makeEvent({ type, timestamp: at(min), data: { user_id } });
    (incidentsService.getEvents as any).mockResolvedValue({
      data: {
        events: [
          makeEvent({ timestamp: at(0) }),
          ai("ai_analysis_begin", 1),
          ai("ai_analysis_complete", 3),
          ai("ai_analysis_begin", 10),
          ai("ai_analysis_steered", 11, "ana"),
          ai("ai_analysis_complete", 12),
          ai("ai_analysis_begin", 20),
          ai("ai_analysis_begin", 30),
        ],
      },
    });
    const w = await mountComp({ formatTime: (us: number) => `t${(us - at(0)) / 60_000_000}` });
    await flushPromises();
    const runs = w.findAll('[data-test="activity-run"]');
    const head = (i: number) =>
      ["badge", "text", "time"].map((p) => runs[i].get(`[data-test="activity-run-${p}"]`).text());
    expect([0, 1, 2, 3].map(head)).toEqual([
      [`${en.brand.autoInvestigate} · 2 steps`, "Analyzed the incident", "t1 → t3"],
      [`${en.brand.autoInvestigate} · 3 steps`, "Analyzed the incident again", "t10 → t12"],
      // A run a later begin replaced is over, even with no end event of its own.
      [`${en.brand.autoInvestigate} · 1 step`, "Replaced by a newer analysis", "t20"],
      [`${en.brand.autoInvestigate} · 1 step`, "Analyzing the incident", "t30"],
    ]);
    expect(w.find('[data-test="activity-run-steps"]').exists()).toBe(false);
    await runs[1].get('[data-test="activity-run-toggle"]').trigger("click");
    const steps = runs[1].findAll('[data-test="activity-run-steps"] li').map((s) => s.text());
    expect(steps).toHaveLength(3);
    // A person's steer stays visible, with their name, inside the run.
    expect(steps[1]).toContain("ana");
    expect(steps[1]).toContain("steered");
  });

  it("sets events to empty array on API error", async () => {
    (incidentsService.getEvents as any).mockRejectedValue(new Error("fail"));
    const w = await mountComp();
    await flushPromises();
    expect(w.vm.events).toEqual([]);
    expect(w.vm.loading).toBe(false);
  });

  it("shows an error with Retry instead of the empty state when the read fails", async () => {
    (incidentsService.getEvents as any).mockRejectedValue(new Error("fail"));
    const w = await mountComp();
    await flushPromises();
    expect(w.find('[data-test="incident-timeline-load-error"]').exists()).toBe(true);
    expect(w.text()).not.toContain("No activity yet");

    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [makeEvent()] } });
    await (w.vm as any).fetchEvents();
    await flushPromises();
    expect(w.find('[data-test="incident-timeline-load-error"]').exists()).toBe(false);
  });

  it("matches the current user by the full email, the form events carry", async () => {
    const previous = store.state.userInfo;
    store.state.userInfo = { ...previous, email: "alice@example.com" };
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).getCurrentUserId()).toBe("alice@example.com");
    store.state.userInfo = previous;
  });

  it("sets loading to false after success", async () => {
    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [] } });
    const w = await mountComp();
    await flushPromises();
    expect(w.vm.loading).toBe(false);
  });
});

describe("IncidentTimeline - scroll buttons", () => {
  beforeEach(() => vi.clearAllMocks());

  it("renders scroll-top button when events present", async () => {
    (incidentsService.getEvents as any).mockResolvedValue({
      data: { events: [makeEvent()] },
    });
    const w = await mountComp();
    await flushPromises();
    expect(w.find('[data-test="incident-timeline-scroll-top"]').exists()).toBe(true);
  });

  it("renders scroll-bottom button when events present", async () => {
    (incidentsService.getEvents as any).mockResolvedValue({
      data: { events: [makeEvent()] },
    });
    const w = await mountComp();
    await flushPromises();
    expect(w.find('[data-test="incident-timeline-scroll-bottom"]').exists()).toBe(true);
  });
});

describe("IncidentTimeline - isCommentEvent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [] } });
  });

  it("returns true for Comment type", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).isCommentEvent({ type: "Comment" })).toBe(true);
  });

  it("returns false for Alert type", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).isCommentEvent({ type: "Alert" })).toBe(false);
  });

  it("returns false for Resolved type", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).isCommentEvent({ type: "Resolved" })).toBe(false);
  });
});

describe("IncidentTimeline - getUserId", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [] } });
  });

  it("returns user_id from event data", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).getUserId({ data: { user_id: "alice" } })).toBe("alice");
  });

  it("returns System when user_id is absent", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).getUserId({ data: {} })).toBe("System");
  });

  it("names an actor through the page's label, such as the server's own account", async () => {
    const w = await mountComp({
      actorLabel: (id: string) => (id === "system@openobserve.ai" ? "AutoObserve" : id),
    });
    await flushPromises();
    expect((w.vm as any).getUserId({ data: { user_id: "system@openobserve.ai" } })).toBe(
      "AutoObserve",
    );
    expect((w.vm as any).getUserId({ data: { user_id: "alice" } })).toBe("alice");
  });

  it("a page can give its own clock and draw alert names in body ink; the incident page keeps both", async () => {
    const alert = { type: "Alert", data: { alert_name: "pay_api stopped", count: 1 } };
    const page = await mountComp({ formatTime: () => "4:45 PM", plainNames: true });
    await flushPromises();
    const timeline = page.findComponent({ name: "ActivityTimeline" });
    expect(timeline.props("formatRelativeTime")(0)).toBe("4:45 PM");
    expect((page.vm as any).getSanitizedInlineHtml(alert)).toContain("var(--color-text-heading)");
    const plain = await mountComp();
    await flushPromises();
    expect((plain.vm as any).getSanitizedInlineHtml(alert)).not.toContain(
      "var(--color-text-heading)",
    );
  });

  it("returns System when data is absent", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).getUserId({})).toBe("System");
  });
});

describe("IncidentTimeline - getEventIcon", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [] } });
  });

  it("returns add-circle for Created", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).getEventIcon({ type: "Created" })).toBe("add-circle");
  });

  it("returns notifications for Alert", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).getEventIcon({ type: "Alert" })).toBe("notifications");
  });

  it("returns psychology for ai_analysis_begin", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).getEventIcon({ type: "ai_analysis_begin" })).toBe("psychology");
  });

  it("returns circle for unknown type", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).getEventIcon({ type: "unknown_xyz" })).toBe("circle");
  });
});

describe("IncidentTimeline - getEventBadgeColor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [] } });
  });

  it("returns green for Resolved", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).getEventBadgeColor({ type: "Resolved" })).toBe("var(--color-success-600)");
  });

  it("returns red for SeverityUpgrade", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).getEventBadgeColor({ type: "SeverityUpgrade" })).toBe(
      "var(--color-error-500)",
    );
  });

  it("returns purple for ai_analysis_begin", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).getEventBadgeColor({ type: "ai_analysis_begin" })).toBe(
      "var(--color-ai-accent)",
    );
  });

  it("returns gray for unknown type", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).getEventBadgeColor({ type: "unknown" })).toBe("var(--color-grey-500)");
  });
});

describe("IncidentTimeline - getEventBadgeText", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [] } });
  });

  it("returns 'Acknowledged' for Acknowledged", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).getEventBadgeText({ type: "Acknowledged" })).toBe("Acknowledged");
  });

  it("returns 'Resolved' for Resolved", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).getEventBadgeText({ type: "Resolved" })).toBe("Resolved");
  });

  it("returns event type as-is for unknown type", async () => {
    const w = await mountComp();
    await flushPromises();
    expect((w.vm as any).getEventBadgeText({ type: "CustomEvent" })).toBe("CustomEvent");
  });
});

/** The label helpers the template uses, read off the instance. */
type TimelineLabels = {
  getInlineEventText: (event: { type: string; data: Record<string, unknown> }) => string;
  getEventBadgeText: (event: { type: string }) => string;
};

describe("IncidentTimeline - getInlineEventText", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [] } });
  });

  it("returns alert name for Alert event with count=1", async () => {
    const w = await mountComp();
    await flushPromises();
    const text = (w.vm as any).getInlineEventText({
      type: "Alert",
      data: { alert_name: "CPU Alert", count: 1 },
    });
    expect(text).toContain("CPU Alert");
    expect(text).toContain("triggered");
  });

  it("includes count for Alert event with count > 1", async () => {
    const w = await mountComp();
    await flushPromises();
    const text = (w.vm as any).getInlineEventText({
      type: "Alert",
      data: { alert_name: "CPU Alert", count: 5 },
    });
    expect(text).toContain("5 times");
  });

  /// O1: a page Resolve that ended the incident's ack says so, not "Reopened".
  it("says a page Resolve ended the acknowledgement", async () => {
    const w = await mountComp();
    await flushPromises();
    const event = { type: "AckEndedByPageResolve", data: { user_id: "ana@o2.ai" } };
    expect((w.vm as any).getEventBadgeText(event)).toBe("Acknowledgement ended");
    expect((w.vm as any).getInlineEventText(event)).toBe("by resolving one of its pages");
  });

  it("returns text for ai_analysis_begin", async () => {
    const w = await mountComp();
    await flushPromises();
    const text = (w.vm as any).getInlineEventText({ type: "ai_analysis_begin", data: {} });
    expect(text).toContain("analyzing");
  });

  it("returns text for ai_analysis_complete", async () => {
    const w = await mountComp();
    await flushPromises();
    const text = (w.vm as any).getInlineEventText({ type: "ai_analysis_complete", data: {} });
    expect(text).toContain("analysis");
  });

  it("04 SG5: ai_analysis_steered reads 'steered' or, for an answer, 'answered'", async () => {
    const w = await mountComp();
    await flushPromises();
    const vm = w.vm as unknown as TimelineLabels;
    expect(vm.getInlineEventText({ type: "ai_analysis_steered", data: { kind: "message" } })).toBe(
      "steered the analysis",
    );
    expect(vm.getInlineEventText({ type: "ai_analysis_steered", data: { kind: "answer" } })).toBe(
      "answered the analysis",
    );
    expect(vm.getEventBadgeText({ type: "ai_analysis_steered" })).toBe("AI steered");
  });

  it("04 SG42: ai_analysis_needs_input names the need, escaped", async () => {
    const w = await mountComp();
    await flushPromises();
    const vm = w.vm as unknown as TimelineLabels;
    const text = vm.getInlineEventText({
      type: "ai_analysis_needs_input",
      data: { need: "<img src=x onerror=alert(1)>" },
    });
    expect(text).toContain("Analysis needs input:");
    expect(text).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(text).not.toContain("<img");
    expect(vm.getInlineEventText({ type: "ai_analysis_needs_input", data: {} })).toBe(
      "Analysis needs input",
    );
    expect(vm.getEventBadgeText({ type: "ai_analysis_needs_input" })).toBe("AI needs input");
  });

  it("returns empty string for unknown type", async () => {
    const w = await mountComp();
    await flushPromises();
    const text = (w.vm as any).getInlineEventText({ type: "UnknownXYZ", data: {} });
    expect(text).toBe("");
  });
});

describe("IncidentTimeline - a moved alert's own incident", () => {
  it("opens with where the alert came from, linked, and what found it unrelated", async () => {
    const split = (inferred_by: string, from_title?: string) =>
      makeEvent({
        type: "SplitFrom",
        data: {
          from_incident_id: "inc-0",
          from_title,
          alert_id: "a1",
          alert_name: "Cache latency",
          inferred_by,
          reason: "Different workload.",
        },
      });
    vi.mocked(incidentsService.getEvents).mockResolvedValue({
      data: { events: [split("ai", "Checkout errors")] },
    } as any);
    const router = makeAlertSectionRouter();
    const w = mount(IncidentTimeline, {
      props: { orgId: "default", incidentId: "incident-1", visible: true },
      global: { plugins: [i18n, store, router] },
    });
    await flushPromises();
    const entry = w.find('[data-test="incident-timeline-split-from"]');
    expect(entry.text()).toContain("Cache latency was found unrelated to Checkout errors");
    expect(entry.text()).toContain(`Inferred by ${en.brand.autobot}`);
    const link = w.find('[data-test="incident-timeline-split-from-link"]');
    expect(link.attributes("href")).toContain("/incidents/inc-0");
    const vm = w.vm as any;
    expect(vm.getEventBadgeText(split("ai"))).toBe("Opened on its own");
    expect(vm.getFailureTooltip(split("ai"))).toBe("Different workload.");
    for (const [source, wording] of [
      ["alert_history", "Inferred from alert history"],
      ["service_graph", "Inferred from service graph"],
      ["workload", "Inferred from workload"],
      ["user", null],
    ]) {
      expect(vm.splitSource(split(source))).toBe(wording);
    }
  });

  it("a put-back of the level reads lowered, a raise upgraded", async () => {
    vi.mocked(incidentsService.getEvents).mockResolvedValue({ data: { events: [] } } as any);
    const vm = (await mountComp()).vm as any;
    const change = (from: string, to: string, reason?: string) =>
      makeEvent({ type: "SeverityUpgrade", data: { from, to, reason } });
    expect(vm.getInlineEventText(change("P1", "P3", "no remaining alert needs it"))).toMatch(
      /^Severity lowered from .*P1.* to .*P3.* - no remaining alert needs it$/,
    );
    expect(vm.getInlineEventText(change("P2", "P3"))).toMatch(/^Severity lowered from/);
    expect(vm.getInlineEventText(change("P3", "P1"))).toMatch(/^Severity upgraded from/);
    expect(vm.getEventBadgeText(change("P2", "P3"))).toBe("Severity lowered");
  });
});

describe("IncidentTimeline - formatRelativeTime", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [] } });
  });

  it("returns 'just now' for recent timestamp", async () => {
    const w = await mountComp();
    await flushPromises();
    const nowUs = Date.now() * 1000;
    expect((w.vm as any).formatRelativeTime(nowUs)).toBe("just now");
  });

  it("returns minutes ago for timestamps 1-59 minutes old", async () => {
    const w = await mountComp();
    await flushPromises();
    const fiveMinsAgoUs = (Date.now() - 5 * 60 * 1000) * 1000;
    const result = (w.vm as any).formatRelativeTime(fiveMinsAgoUs);
    expect(result).toContain("minute");
  });

  it("returns hours ago for timestamps 1-23 hours old", async () => {
    const w = await mountComp();
    await flushPromises();
    const twoHoursAgoUs = (Date.now() - 2 * 3600 * 1000) * 1000;
    const result = (w.vm as any).formatRelativeTime(twoHoursAgoUs);
    expect(result).toContain("hour");
  });

  it("returns days ago for timestamps 1-6 days old", async () => {
    const w = await mountComp();
    await flushPromises();
    const threeDaysAgoUs = (Date.now() - 3 * 86400 * 1000) * 1000;
    const result = (w.vm as any).formatRelativeTime(threeDaysAgoUs);
    expect(result).toContain("day");
  });
});

describe("IncidentTimeline - submitComment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [] } });
    (incidentsService.postComment as any).mockResolvedValue({ data: {} });
  });

  it("calls postComment with correct args", async () => {
    const w = await mountComp();
    await flushPromises();
    w.vm.commentText = "test comment";
    await (w.vm as any).submitComment();
    await flushPromises();
    expect(incidentsService.postComment).toHaveBeenCalledWith(
      "default",
      "incident-1",
      "test comment",
    );
  });

  it("a comment posted during the first events read shows without waiting for a poll", async () => {
    let release!: (value: unknown) => void;
    (incidentsService.getEvents as any)
      .mockReturnValueOnce(new Promise((resolve) => (release = resolve)))
      .mockResolvedValue({ data: { events: [makeEvent({ type: "Comment" })] } });
    const w = await mountComp({ incidentId: "incident-first-read-comment" });
    w.vm.commentText = "early";
    const posting = (w.vm as any).submitComment();
    await flushPromises();
    release({ data: { events: [] } });
    await posting;
    await flushPromises();
    expect(incidentsService.getEvents).toHaveBeenCalledTimes(2);
    expect((w.vm as any).events).toHaveLength(1);
  });

  it("clears commentText after successful submit", async () => {
    const w = await mountComp();
    await flushPromises();
    w.vm.commentText = "hello";
    await (w.vm as any).submitComment();
    await flushPromises();
    expect(w.vm.commentText).toBe("");
  });

  it("does nothing when commentText is blank", async () => {
    const w = await mountComp();
    await flushPromises();
    w.vm.commentText = "   ";
    await (w.vm as any).submitComment();
    expect(incidentsService.postComment).not.toHaveBeenCalled();
  });

  it("does not clear text on API error", async () => {
    (incidentsService.postComment as any).mockRejectedValue(new Error("fail"));
    const w = await mountComp();
    await flushPromises();
    w.vm.commentText = "hello error";
    await (w.vm as any).submitComment();
    await flushPromises();
    expect(w.vm.commentText).toBe("hello error");
  });

  it("sets submitting to false after completion", async () => {
    const w = await mountComp();
    await flushPromises();
    w.vm.commentText = "test";
    await (w.vm as any).submitComment();
    await flushPromises();
    expect(w.vm.submitting).toBe(false);
  });

  it("re-fetches events after successful comment", async () => {
    vi.clearAllMocks();
    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [] } });
    (incidentsService.postComment as any).mockResolvedValue({ data: {} });
    const w = await mountComp();
    await flushPromises();
    const beforeCount = (incidentsService.getEvents as any).mock.calls.length;
    w.vm.commentText = "another comment";
    await (w.vm as any).submitComment();
    await flushPromises();
    expect((incidentsService.getEvents as any).mock.calls.length).toBeGreaterThan(beforeCount);
  });
});

describe("IncidentTimeline - getAvatarColor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [] } });
  });

  it("returns a color token string", async () => {
    const w = await mountComp();
    await flushPromises();
    const color = (w.vm as any).getAvatarColor("alice");
    expect(color).toMatch(/^var\(--color-[a-z0-9-]+\)$/);
  });

  it("returns consistent color for same username", async () => {
    const w = await mountComp();
    await flushPromises();
    const c1 = (w.vm as any).getAvatarColor("alice");
    const c2 = (w.vm as any).getAvatarColor("alice");
    expect(c1).toBe(c2);
  });
});

describe("IncidentTimeline - watcher: visible", () => {
  beforeEach(() => vi.clearAllMocks());

  it("fetches events when visible changes from false to true", async () => {
    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [] } });
    const w = await mountComp({ visible: false });
    await flushPromises();
    vi.clearAllMocks();
    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [] } });
    await w.setProps({ visible: true });
    await flushPromises();
    expect(incidentsService.getEvents).toHaveBeenCalledWith("default", "incident-1");
  });
});

describe("IncidentTimeline - watcher: refreshTrigger", () => {
  beforeEach(() => vi.clearAllMocks());

  it("re-fetches events when refreshTrigger changes", async () => {
    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [] } });
    const w = await mountComp({ visible: true, refreshTrigger: 0 });
    await flushPromises();
    vi.clearAllMocks();
    (incidentsService.getEvents as any).mockResolvedValue({ data: { events: [] } });
    await w.setProps({ refreshTrigger: 1 });
    await flushPromises();
    expect(incidentsService.getEvents).toHaveBeenCalled();
  });
});
