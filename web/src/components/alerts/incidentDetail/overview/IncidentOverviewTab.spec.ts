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
import { flushPromises, mount, RouterLinkStub, type VueWrapper } from "@vue/test-utils";
import i18n from "@/locales";
import incidentsService, { type IncidentWithAlerts } from "@/services/incidents";
import oncallService from "@/services/oncall";
import streamService from "@/services/stream";
import { rcaSummary } from "@/test/unit/fixtures/rcaThread";
import store from "@/test/unit/helpers/store";
import type { IncidentFindingView } from "../composables/useIncidentFinding";
import { FIRST_FIRING_ANCHOR } from "../types";
import IncidentOverviewTab from "./IncidentOverviewTab.vue";
import {
  analysisOf,
  firing,
  FIRST,
  HOUR,
  incidentOf,
  liveOf,
  onCallOf,
  pageOf,
} from "./overview.fixtures";

vi.mock("@/aws-exports", () => ({ default: { isEnterprise: "true", isCloud: "false" } }));
const push = vi.hoisted(() => vi.fn());
vi.mock("vue-router", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRouter: () => ({ push }),
}));

let wrapper: VueWrapper;
const show = async (
  incident: Partial<IncidentWithAlerts> = {},
  props: Record<string, unknown> = {},
) => {
  const shown = incidentOf({
    triggers: [firing("a", FIRST), firing("b", FIRST + HOUR)],
    ...incident,
  });
  wrapper = mount(IncidentOverviewTab, {
    props: {
      orgId: "default",
      incident: shown,
      triggers: shown.triggers,
      semanticGroups: [],
      timeRange: { startTime: FIRST - HOUR, endTime: FIRST + 2 * HOUR },
      live: liveOf(),
      onCall: onCallOf({ status: "off" }),
      finding: { isFinding: false } as unknown as IncidentFindingView,
      analysis: analysisOf(),
      ...props,
    },
    global: {
      plugins: [i18n, store],
      stubs: { AiFactoryImpactCard: true, RouterLink: RouterLinkStub },
    },
  });
  await flushPromises();
  return wrapper;
};
const part = (name: string) => wrapper.find(`[data-test="${name}"]`);
const linkTo = (name: string) =>
  wrapper
    .findAllComponents(RouterLinkStub)
    .find((link) => link.attributes("data-test") === name)
    ?.props("to");

beforeEach(() => {
  push.mockReset();
  vi.spyOn(incidentsService, "getEvents").mockResolvedValue({ data: { events: [] } } as never);
  vi.spyOn(streamService, "nameList").mockResolvedValue({ data: { list: [] } } as never);
});
afterEach(() => {
  wrapper.unmount();
  delete store.state.zoConfig.incidents_auto_resolve_minutes;
  delete store.state.zoConfig.incidents_rca_enabled;
  vi.restoreAllMocks();
});

describe("Likely cause", () => {
  it("leads with the answer and opens the analysis", async () => {
    const summary = rcaSummary({
      state: "completed",
      outcome: "root_cause_identified",
      confidence: "medium",
      summary: { headline: "A new `image` uses more memory" },
    });
    await show({}, { analysis: analysisOf(summary) });
    expect(part("incident-cause-answer").text()).toBe("A new image uses more memory");
    expect(part("incident-cause").text()).toContain("Medium confidence");
    expect(part("incident-overview-fact-correlated").text()).toBe("Same service");
    await part("incident-cause").find('[data-test="incident-overview-card-link"]').trigger("click");
    expect(wrapper.emitted("open-tab")).toEqual([["incidentAnalysis", undefined]]);
  });

  it("names the labels that grouped it, but only when labels did", async () => {
    const group_values = { k8s_deployment: "a", region: "b" };
    const semanticGroups = [{ id: "region", display: "Region", fields: [] }];
    await show({ key_type: "primary", group_values } as never, { semanticGroups });
    expect(part("incident-cause-labels").text()).toContain("Region");
    wrapper.unmount();
    await show({ key_type: "alert_id", group_values } as never, { semanticGroups });
    expect(part("incident-cause-labels").exists()).toBe(false);
  });

  it("offers a new run after a failed one, and passes it on", async () => {
    await show({}, { analysis: analysisOf(rcaSummary({ state: "failed" })) });
    await part("incident-cause-run").trigger("click");
    expect(wrapper.emitted("reanalyze")).toHaveLength(1);
  });

  it("retries a case's analysis that could not be read, and never runs it from here", async () => {
    const retrySource = vi.fn();
    const fromCase = { id: "case-1", title: null, state: "failed" };
    await show({}, { analysis: analysisOf(null, {}, { fromCase, retrySource }) });
    expect(part("incident-cause-run").exists()).toBe(false);
    await part("incident-cause").find('[data-test="incident-overview-retry"]').trigger("click");
    expect(retrySource).toHaveBeenCalled();
  });

  it("shows what was recorded when it was resolved, and says so when nothing was", async () => {
    await show({
      status: "resolved",
      resolve_cause: "config_change_or_deploy",
      resolve_note: "Rolled back",
      resolved_by: "ana@o2.ai",
    });
    expect(part("incident-cause-recorded").text()).toContain("Rolled back");
    expect(part("incident-cause-recorded").text()).toContain("by ana@o2.ai");
    wrapper.unmount();
    await show({ status: "resolved" });
    expect(part("incident-cause-recorded").text()).toContain("Not recorded");
  });
});

describe("the facts", () => {
  it("names the target, counts firings and links each fact to its tab", async () => {
    await show({ group_values_display: { k8s_deployment: "Ledger" } });
    expect(part("incident-fact-target").text()).toBe("Ledger");
    expect(part("incident-fact-firings").text()).toContain("2");
    expect(part("incident-fact-firings").text()).toContain("from 2 alerts");
    expect(part("incident-overview-step-first").text()).toContain("Dec 9, 2025, 16:03 UTC");
    for (const name of ["target", "firings-link", "first-link"])
      await part(`incident-fact-${name}`).trigger("click");
    expect(wrapper.emitted("open-tab")).toEqual([
      ["serviceGraph", undefined],
      ["alertTriggers", undefined],
      ["activity", FIRST_FIRING_ANCHOR],
    ]);
  });

  it("shows two labels and the rest on demand", async () => {
    await show({
      group_values: { k8s_deployment: "a", k8s_namespace: "b", region: "c", zone: "d" },
    });
    const chips = () => wrapper.findAll('[data-test="incident-fact-dimension"]').length;
    expect(chips()).toBe(2);
    await part("incident-fact-dimensions-more").trigger("click");
    expect(chips()).toBe(4);
  });

  it("counts earlier incidents only, and shows nothing the server did not send", async () => {
    await show();
    expect(part("incident-fact-seen").exists()).toBe(false);
    wrapper.unmount();
    const since = FIRST - 24 * HOUR;
    const last_cause = { incident_id: "x", cause: "config_change_or_deploy", by: null, at: 1 };
    await show({ repeat: { count: 9, position: 4, since, last_cause } as never });
    expect(part("incident-fact-seen-link").text()).toBe("3 times");
    expect(part("incident-fact-seen").text()).toContain("since Dec 8, 2025");
    expect(linkTo("incident-fact-seen-link")).toMatchObject({ query: { view: "recurring" } });
    wrapper.unmount();
    await show({ repeat: { count: 1, position: 1, since, last_cause: null } });
    expect(part("incident-fact-seen").text()).toContain("Not before");
    expect(part("incident-fact-seen-link").exists()).toBe(false);
  });

  it("names the last cause only when an earlier incident recorded it", async () => {
    const since = FIRST - 24 * HOUR;
    for (const [position, at, named] of [
      [3, FIRST - HOUR, true],
      [3, FIRST + HOUR, false],
      [1, FIRST + HOUR, false],
    ] as const) {
      const last_cause = { incident_id: "x", cause: "noisy_threshold", note: null, by: null, at };
      await show({ repeat: { count: 4, position, since, last_cause } as never });
      const seen = part("incident-fact-seen").text();
      expect(seen.includes("Last cause"), `${position} at ${at}`).toBe(named);
      wrapper.unmount();
    }
    await show();
  });
});

describe("the attention banner", () => {
  const silent = [{ id: "a", name: "alert a", destinations: [], folder_id: "f1" }];

  it("fixes each part on its own page", async () => {
    vi.spyOn(oncallService, "teamReachability").mockResolvedValue({
      data: { team_name: "Notify-only", total: 0, reachable: 0 },
    } as never);
    await show(
      { alerts: silent, triggers: [firing("a", FIRST)] },
      { onCall: onCallOf({ response: pageOf() }) },
    );
    expect(part("incident-attention").text()).toContain(
      "The on-call team Notify-only has no members.",
    );
    expect(part("incident-attention").text()).toContain("Nobody gets alerted.");
    await part("incident-attention-add-people").trigger("click");
    await part("incident-attention-add-destination").trigger("click");
    expect(push.mock.calls.map(([to]) => [to.name, to.params])).toEqual([
      ["onCallTeamDetail", { teamId: "team-1", tab: "members" }],
      ["editAlert", { alert_id: "a" }],
    ]);
    expect(push.mock.calls[1][0].query.folder).toBe("f1");
  });

  it("does not claim that nobody was alerted where on-call is unknown", async () => {
    await show({ alerts: silent, triggers: [firing("a", FIRST)] });
    expect(part("incident-attention").text()).toBe(
      "Needs attention.Its alert has no destination.Add destination",
    );
  });
});

describe("Next steps", () => {
  it("lists runbooks and the AI's actions, closed until opened", async () => {
    const proposedActions = [{ title: "Roll back", kind: "rollback", detail: "`kubectl undo`" }];
    await show(
      { alerts: [{ id: "a", name: "oom", runbook_url: "https://wiki.example.com/oom" }] },
      {
        analysis: analysisOf(rcaSummary({ state: "completed" }), {
          latestVerdict: { proposedActions, impactedServices: [] },
        }),
      },
    );
    expect(part("incident-runbooks").text()).toContain("wiki.example.com/oom");
    expect(part("incident-step").text()).toContain("Roll back");
    expect(part("incident-step-detail").exists()).toBe(false);
    await part("rca-fold-row-toggle").trigger("click");
    expect(part("incident-step-detail").text()).toBe("kubectl undo");
  });

  it("folds several runbooks into one row that opens them", async () => {
    const alerts = ["oom", "disk"].map((name) => ({
      id: name,
      name,
      runbook_url: `https://wiki.example.com/${name}`,
    }));
    await show({ alerts });
    expect(part("incident-runbooks").text()).toBe("2 runbooks");
    await part("rca-fold-row-toggle").trigger("click");
    expect(part("incident-runbooks").text()).toContain("wiki.example.com/oom");
    expect(part("incident-runbooks").text()).toContain("wiki.example.com/disk");
  });

  it("links to the alert when it has no runbook, and says when suggestions come", async () => {
    await show({}, { analysis: analysisOf(rcaSummary({ state: "running" })) });
    expect(linkTo("incident-runbooks-add")).toMatchObject({ params: { alert_id: "a" } });
    expect(part("incident-steps-empty").text()).toBe(
      "Suggestions appear when the AI analysis finishes.",
    );
  });

  it.each(["running", "failed"] as const)(
    "keeps an earlier run's actions back while the newest run is %s",
    async (state) => {
      const proposedActions = [{ title: "Roll back", kind: "rollback", detail: "" }];
      const latestVerdict = { proposedActions, impactedServices: [] };
      await show({}, { analysis: analysisOf(rcaSummary({ state }), { latestVerdict }) });
      expect(part("incident-step").exists()).toBe(false);
      expect(part("incident-steps-empty").text()).toBe(
        "Suggestions appear when the AI analysis finishes.",
      );
    },
  );

  it("retries suggestions that could not be read", async () => {
    const retryLatestReport = vi.fn();
    const failed = { latestReportFailed: true, retryLatestReport };
    await show({}, { analysis: analysisOf(rcaSummary({ state: "completed" }), failed) });
    await part("incident-next-steps")
      .find('[data-test="incident-overview-retry"]')
      .trigger("click");
    expect(retryLatestReport).toHaveBeenCalled();
  });
});

describe("On call", () => {
  it("is absent when off, and says when nobody was paged", async () => {
    await show();
    expect(part("incident-oncall-panel").exists()).toBe(false);
    wrapper.unmount();
    await show({}, { onCall: onCallOf() });
    expect(part("incident-oncall-nobody").text()).toBe("Nobody was paged for this incident.");
  });

  it("says nobody answered once the ladder ran out, and links the team", async () => {
    await show({}, { onCall: onCallOf({ response: pageOf({ exhausted_at: FIRST }) }) });
    expect(part("incident-oncall-panel").text()).toContain("Nobody answered");
    expect(linkTo("incident-oncall-team")).toMatchObject({ params: { teamId: "team-1" } });
  });

  it("retries a failed read", async () => {
    const reload = vi.fn();
    await show({}, { onCall: onCallOf({ status: "failed", reload }) });
    await part("incident-oncall-panel")
      .find('[data-test="incident-overview-retry"]')
      .trigger("click");
    expect(reload).toHaveBeenCalled();
  });
});

describe("the rest of the page", () => {
  it("draws every distinct firing in a lane and opens the alert of a mark", async () => {
    await show({
      triggers: [
        firing("a", FIRST),
        firing("a", FIRST),
        firing("a", FIRST + 9 * HOUR),
        firing("b", FIRST),
      ],
    });
    expect(wrapper.findAll('[data-test="incident-firing-timeline-mark"]')).toHaveLength(3);
    expect(linkTo("incident-overview-lane-name")).toMatchObject({ name: "alertDetail" });
    await part("incident-firing-timeline-mark").trigger("click");
    expect(wrapper.emitted("open-tab")).toEqual([["alertTriggers", "a"]]);
  });

  it("hides what changed when the organization has no such data", async () => {
    await show();
    expect(part("incident-changes").exists()).toBe(false);
    expect(part("incident-data-events").attributes("data-state")).toBe("no");
    expect(part("incident-data-logs").text()).toContain("Not checked");
  });

  it("keeps the firings when the events cannot be read, and retries them", async () => {
    const events = vi.spyOn(incidentsService, "getEvents").mockRejectedValue(new Error("down"));
    await show();
    expect(part("incident-moments-list").text()).toContain("First firing of alert a.");
    events.mockResolvedValue({ data: { events: [] } } as never);
    await part("incident-moments").find('[data-test="incident-overview-retry"]').trigger("click");
    await flushPromises();
    expect(part("incident-moments").find('[data-test="incident-overview-retry"]').exists()).toBe(
      false,
    );
  });

  it.each([
    [undefined, null],
    [0, null],
    [60, "Closes automatically after 1 hour with no firing."],
    [1440, "Closes automatically after 24 hours with no firing."],
    [90, "Closes automatically after 90 minutes with no firing."],
  ])("says when it closes on its own: %s minutes", async (minutes, words) => {
    if (minutes !== undefined) store.state.zoConfig.incidents_auto_resolve_minutes = minutes;
    await show();
    expect(part("incident-overview-auto-close").exists()).toBe(words !== null);
    if (words) expect(part("incident-overview-auto-close").text()).toBe(words);
  });
});
