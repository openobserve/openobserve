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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import OnCallOverview from "@/components/oncall/OnCallOverview.vue";
import i18n from "@/locales";
import enMessages from "@/locales/languages/en-US.json";
import store from "@/test/unit/helpers/store";
import type { CauseGroup, OnCallResponse, OnCallResponseEvent } from "@/ts/interfaces/oncall";
import type { OverviewAlert } from "@/utils/oncallOverview";

const resolveRoute = vi.fn((_to: unknown) => ({ href: "/web/logs?stream=app" }));
vi.mock("vue-router", () => ({
  useRouter: () => ({ resolve: (to: unknown) => resolveRoute(to) }),
}));

const streamTraceRows = vi.hoisted(() => vi.fn());
vi.mock("@/plugins/correlation/correlationStream", () => ({ streamTraceRows }));

const copyToClipboard = vi.hoisted(() => vi.fn());
vi.mock("@/utils/clipboard", () => ({ copyToClipboard }));

vi.mock("@/services/search", () => ({
  default: { metrics_query: vi.fn().mockResolvedValue({ data: { data: { result: [] } } }) },
}));

const refreshChart = vi.fn();
const stubs = {
  PreviewAlert: {
    name: "PreviewAlert",
    methods: { refreshData: refreshChart },
    props: [
      "query",
      "sqlChartType",
      "seriesLabels",
      "formData",
      "windowStartMicros",
      "windowEndMicros",
    ],
    template: "<div />",
  },
  OCodeBlock: { name: "OCodeBlock", props: ["code"], template: "<pre>{{ code }}</pre>" },
  RouterLink: {
    name: "RouterLink",
    props: ["to"],
    template: '<a :target="$attrs.target" :rel="$attrs.rel"><slot /></a>',
  },
};

const MIN = 60 * 1_000_000;

beforeEach(() => streamTraceRows.mockReset());
const now = () => Date.now() * 1000;

const page = (over: Partial<OnCallResponse> = {}): OnCallResponse => ({
  id: "resp_1",
  org_id: "default",
  subject: { subject_type: "alert", source_id: "alert_1" },
  team_id: "team_1",
  priority: 2,
  state: "triggered",
  opened_at: now() - 60 * MIN,
  responder_role: "owner",
  ...over,
});

const event = (kind: OnCallResponseEvent["kind"], body: string): OnCallResponseEvent => ({
  kind,
  at: now(),
  actor: "agent",
  body,
});

const SQL_ALERT: OverviewAlert = {
  name: "Slow requests",
  description: "More than 50 slow requests for one host.",
  stream_name: "envoy_gateway",
  stream_type: "logs",
  query_condition: {
    type: "sql",
    sql: "SELECT authority, count(*) AS cnt FROM envoy_gateway GROUP BY authority HAVING cnt > 50",
  },
  trigger_condition: { operator: ">=", threshold: 1, period: 10, frequency: 10 },
};

const VERDICT =
  "The alert is a false positive: automation read the secrets, not a human. (medium) — recommended downgrade: tune the alert filter to exclude this automation. · medium · decisive: logs";

const CAUSE: CauseGroup = {
  cause: "noisy_threshold",
  count: 2,
  note: "Raised the threshold",
  last_response_id: "resp_0",
  last_closed_at: now() - 2 * 24 * 60 * MIN,
};

function render(props: Record<string, unknown> = {}) {
  return mount(OnCallOverview, {
    props: {
      orgId: "default",
      response: page(),
      events: [],
      alert: SQL_ALERT,
      alertMissing: false,
      priorCauses: [],
      firingHistory: [],
      hasReport: false,
      incidentTitle: null,
      heldUntilMicros: null,
      triageRuns: false,
      ...props,
    },
    global: { plugins: [i18n, store], stubs },
  });
}

const find = (wrapper: ReturnType<typeof render>, id: string) =>
  wrapper.find(`[data-test="oncall-overview-${id}"]`);

describe("OnCallOverview", () => {
  describe("AI slot", () => {
    it("says in one quiet line that no triage ran", () => {
      const wrapper = render();

      expect(find(wrapper, "ai-off").text()).toBe("No AI analysis for this page");
      expect(find(wrapper, "ai-running").exists()).toBe(false);
      expect(find(wrapper, "verdict").exists()).toBe(false);
    });

    it("says nothing until the reads that decide the AI state answer", () => {
      const wrapper = render({ aiPending: true });

      expect(find(wrapper, "ai-off").exists()).toBe(false);
      expect(find(wrapper, "ai-running").exists()).toBe(false);
    });

    it("shows one line with the elapsed time while triage holds the page", () => {
      const wrapper = render({
        response: page({ opened_at: now() - 3 * MIN }),
        heldUntilMicros: now() + MIN,
      });

      expect(find(wrapper, "ai-running").text()).toContain(
        `${enMessages.brand.autobot} is investigating`,
      );
      expect(find(wrapper, "ai-running").text()).toContain("3m");
      expect(find(wrapper, "verdict").exists()).toBe(false);
    });

    it("says no AI ran on a fresh page whose ladder runs no agent", () => {
      const wrapper = render({ response: page({ opened_at: now() - 2 * MIN }), triageRuns: false });

      expect(find(wrapper, "ai-running").exists()).toBe(false);
      expect(find(wrapper, "ai-off").exists()).toBe(true);
    });

    it("shows the running line on a fresh page whose ladder runs an agent", () => {
      const wrapper = render({ response: page({ opened_at: now() - 2 * MIN }), triageRuns: true });

      expect(find(wrapper, "ai-running").exists()).toBe(true);
      expect(find(wrapper, "ai-off").exists()).toBe(false);
    });

    it("shows the verdict headline, chips, next step and a link to the full report", async () => {
      const wrapper = render({ events: [event("ai_verdict", VERDICT)], hasReport: true });

      expect(find(wrapper, "verdict-headline").text()).toBe("The alert is a false positive.");
      expect(find(wrapper, "verdict-chip-false-page").exists()).toBe(true);
      expect(find(wrapper, "verdict-chip-confidence").exists()).toBe(true);
      expect(find(wrapper, "verdict-chip-evidence").exists()).toBe(true);
      expect(find(wrapper, "ai-off").exists()).toBe(false);
      expect(find(wrapper, "next-step").text()).toContain(
        "Tune the alert filter to exclude this automation.",
      );

      await find(wrapper, "full-report").trigger("click");
      expect(wrapper.emitted("open-tab")).toEqual([["report"]]);
    });

    it("leaves out the full report link when the page has no report", () => {
      const wrapper = render({ events: [event("ai_verdict", VERDICT)] });

      expect(find(wrapper, "full-report").exists()).toBe(false);
    });
  });

  describe("What fired", () => {
    it("summarises the rule, its schedule and the description, with the query collapsed", () => {
      const wrapper = render();

      expect(find(wrapper, "rule").text()).toBe(
        "count(*) > 50 per authority in envoy_gateway · every 10m",
      );
      expect(find(wrapper, "description").text()).toContain("More than 50 slow requests");
      expect(find(wrapper, "query").exists()).toBe(true);
      expect(wrapper.findComponent({ name: "PreviewAlert" }).exists()).toBe(true);
    });

    it("names the charted series after the worst group's HAVING value", () => {
      const wrapper = render();

      expect(wrapper.findComponent({ name: "PreviewAlert" }).props("seriesLabels")).toEqual({
        value: "cnt · worst group",
      });
    });

    it("lists the description's Next steps as the runbook", () => {
      const wrapper = render({
        alert: {
          ...SQL_ALERT,
          description: "Lead.\n\n*Next steps*\n1. Check the ingesters.\n2. Check the queriers.",
        },
      });

      expect(
        find(wrapper, "steps")
          .findAll("li")
          .map((li) => li.text()),
      ).toEqual(["Check the ingesters.", "Check the queriers."]);
    });

    it("says the alert is deleted and offers no chart or buttons", () => {
      const wrapper = render({ alert: null, alertMissing: true });

      expect(find(wrapper, "alert-gone").exists()).toBe(true);
      expect(wrapper.findComponent({ name: "PreviewAlert" }).exists()).toBe(false);
      expect(find(wrapper, "actions").exists()).toBe(false);
    });

    const incidentPage = page({
      subject: { subject_type: "incident", source_id: "inc_1" },
      incident_id: "inc_1",
    });

    it("links an incident page to its incident alone when none of its alerts can be read", () => {
      const wrapper = render({
        response: incidentPage,
        alert: null,
        incidentTitle: "Checkout is down",
        incidentAlert: null,
        incidentAlertLoading: false,
      });

      expect(find(wrapper, "incident-link").text()).toContain("Checkout is down");
      expect(find(wrapper, "incident-link").attributes("target")).toBe("_blank");
      expect(find(wrapper, "what-fired").exists()).toBe(false);
      expect(find(wrapper, "rule").exists()).toBe(false);
      expect(find(wrapper, "actions").exists()).toBe(false);
      expect(wrapper.findComponent({ name: "PreviewAlert" }).exists()).toBe(false);
    });

    it("skeletons an incident page's alert while it loads", () => {
      const wrapper = render({ response: incidentPage, alert: null, incidentAlertLoading: true });

      expect(find(wrapper, "incident-link").exists()).toBe(true);
      expect(wrapper.findComponent({ name: "OSkeleton" }).exists()).toBe(true);
      expect(wrapper.findComponent({ name: "PreviewAlert" }).exists()).toBe(false);
    });

    it("shows an incident page's first alert under its incident link", () => {
      const wrapper = render({
        response: incidentPage,
        alert: null,
        incidentTitle: "Checkout is down",
        incidentAlert: SQL_ALERT,
        incidentAlertId: "alert_9",
        incidentAlertLoading: false,
      });

      expect(find(wrapper, "incident-link").exists()).toBe(true);
      expect(find(wrapper, "rule").text()).toContain("in envoy_gateway");
      expect(find(wrapper, "query").exists()).toBe(true);
      expect(find(wrapper, "explore").attributes("target")).toBe("_blank");
      expect(find(wrapper, "edit-alert").exists()).toBe(true);
      expect(wrapper.findComponent({ name: "PreviewAlert" }).exists()).toBe(true);
    });

    it("opens the editor in the alert's own folder", () => {
      const wrapper = render({ alert: { ...SQL_ALERT, folder_id: "folder_7" } });

      expect(find(wrapper, "edit-alert").exists()).toBe(true);
      expect(resolveRoute).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "alertList",
          query: expect.objectContaining({ folder: "folder_7" }),
        }),
      );
    });

    const COUNT_ALERT: OverviewAlert = {
      ...SQL_ALERT,
      query_condition: { type: "sql", sql: "SELECT * FROM envoy_gateway WHERE status = 500" },
      trigger_condition: { operator: ">", threshold: 0, period: 10, frequency: 10 },
    };
    const answer = async (wrapper: ReturnType<typeof render>, empty: boolean) => {
      wrapper.findComponent({ name: "PreviewAlert" }).vm.$emit("data-state", empty);
      await flushPromises();
    };
    // The window line gains a date when it crosses midnight, so pin the clock; only Date, as flushPromises needs real timers.
    const at = (iso: string) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(iso));
    };
    afterEach(() => vi.useRealTimers());

    it("draws a row-count rule as bars and asks nothing more while the chart has points", async () => {
      const wrapper = render({ alert: COUNT_ALERT });
      await answer(wrapper, false);

      expect(wrapper.findComponent({ name: "PreviewAlert" }).props("sqlChartType")).toBe("bar");
      expect(wrapper.findComponent({ name: "PreviewAlert" }).props("seriesLabels")).toEqual({
        value: "Matching rows",
      });
      expect(find(wrapper, "chart-empty").exists()).toBe(false);
      expect(streamTraceRows).not.toHaveBeenCalled();
    });

    it("replaces an empty chart with one line naming the window and the last match", async () => {
      at("2026-12-11T12:00:00Z");
      streamTraceRows.mockResolvedValueOnce([{ zo_last: now() - 3 * 24 * 60 * MIN }]);
      const wrapper = render({ alert: COUNT_ALERT });
      await answer(wrapper, true);

      expect(streamTraceRows).toHaveBeenCalledWith(
        expect.objectContaining({
          sql: "SELECT max(_timestamp) AS zo_last FROM envoy_gateway WHERE status = 500",
          streamType: "logs",
        }),
      );
      const line = find(wrapper, "chart-empty").text();
      expect(line).toBe("No matching rows 10:30–12:00 · last match 3 days ago");
      expect(wrapper.findComponent({ name: "PreviewAlert" }).isVisible()).toBe(false);
    });

    it("names only the window when nothing matched in the searched range", async () => {
      at("2026-12-11T12:00:00Z");
      streamTraceRows.mockResolvedValueOnce([{ zo_last: null }]);
      const wrapper = render({ alert: COUNT_ALERT });
      await answer(wrapper, true);

      expect(find(wrapper, "chart-empty").text()).toBe("No matching rows 10:30–12:00");
    });

    it("dates the window's start when the window crosses midnight", async () => {
      at("2026-12-11T01:00:00Z");
      streamTraceRows.mockResolvedValueOnce([{ zo_last: null }]);
      const wrapper = render({ alert: COUNT_ALERT });
      await answer(wrapper, true);

      expect(find(wrapper, "chart-empty").text()).toBe(
        "No matching rows Dec 10, 2026, 23:30–01:00",
      );
    });

    it("says an empty PromQL chart had no data in the window, without a log search", async () => {
      const wrapper = render({
        alert: {
          stream_name: "cpu",
          stream_type: "metrics",
          query_condition: {
            type: "promql",
            promql: "up",
            promql_condition: { operator: ">=", value: 1 },
          },
          trigger_condition: { period: 10, frequency: 10 },
        },
      });
      await answer(wrapper, true);

      expect(find(wrapper, "chart-empty").text()).toMatch(/^No data /);
      expect(streamTraceRows).not.toHaveBeenCalled();
      expect(wrapper.findComponent({ name: "PreviewAlert" }).props("seriesLabels")).toBeNull();
    });

    it("runs the alert's own query once when the rewritten chart query fails", async () => {
      const wrapper = render();
      const preview = () => wrapper.findComponent({ name: "PreviewAlert" });
      expect(preview().props("query")).toContain("zo_bucket");

      preview().vm.$emit("data-state", true);
      preview().vm.$emit("query-error", "column not found");
      await flushPromises();
      expect(preview().props("query")).toBe(SQL_ALERT.query_condition?.sql);
      expect(preview().isVisible()).toBe(true);
      expect(preview().props("formData").trigger_condition).toMatchObject({
        operator: ">=",
        threshold: 1,
      });

      preview().vm.$emit("query-error", "still failing");
      await flushPromises();
      expect(preview().props("query")).toBe(SQL_ALERT.query_condition?.sql);
    });

    it("runs a PromQL alert's own query when the rewritten worst-series query fails", async () => {
      const wrapper = render({
        alert: {
          stream_name: "cpu",
          stream_type: "metrics",
          query_condition: {
            type: "promql",
            promql: "up",
            promql_condition: { operator: ">=", value: 1 },
          },
          trigger_condition: { period: 10, frequency: 10 },
        },
      });
      const preview = () => wrapper.findComponent({ name: "PreviewAlert" });
      expect(preview().props("query")).not.toBe("up");

      preview().vm.$emit("query-error", "bad rewrite");
      await flushPromises();
      expect(preview().props("query")).toBe("up");
      expect(find(wrapper, "chart-loading").exists()).toBe(true);

      preview().vm.$emit("query-error", "still failing");
      await flushPromises();
      expect(find(wrapper, "chart-loading").exists()).toBe(false);
    });

    it("moves an open page's chart window up to each re-read", async () => {
      const wrapper = render({ readAt: Date.now() - 60_000 });
      const preview = () => wrapper.findComponent({ name: "PreviewAlert" });
      const before = preview().props("windowEndMicros");

      let endAtRefresh = 0;
      refreshChart.mockImplementation(function (this: { windowEndMicros: number }) {
        endAtRefresh = this.windowEndMicros;
      });
      await wrapper.setProps({ readAt: Date.now() });
      await flushPromises();
      expect(endAtRefresh).toBeGreaterThan(before);
      refreshChart.mockReset();
    });

    it("says the alert could not be read instead of loading forever", () => {
      const wrapper = render({ alert: null, alertFailed: true });

      expect(find(wrapper, "alert-failed").text()).toBe("Could not load the alert.");
      expect(wrapper.findComponent({ name: "PreviewAlert" }).exists()).toBe(false);
    });

    it("covers the chart with a skeleton until its first load answers", async () => {
      const wrapper = render({ alert: COUNT_ALERT });
      const preview = () => wrapper.findComponent({ name: "PreviewAlert" });
      expect(find(wrapper, "chart-loading").exists()).toBe(true);
      expect(preview().exists()).toBe(true);
      // Transparent, not hidden or clipped, so the renderer's visibility check still lets its query run.
      expect(preview().classes()).toContain("opacity-0");
      expect(preview().classes()).not.toContain("invisible");

      await answer(wrapper, false);
      expect(find(wrapper, "chart-loading").exists()).toBe(false);
      expect(preview().classes()).not.toContain("opacity-0");
    });

    it("reveals the chart on its first streamed points, before the load finishes", async () => {
      const wrapper = render({ alert: COUNT_ALERT });
      const preview = () => wrapper.findComponent({ name: "PreviewAlert" });
      expect(find(wrapper, "chart-loading").exists()).toBe(true);

      preview().vm.$emit("data-progress");
      await flushPromises();
      expect(find(wrapper, "chart-loading").exists()).toBe(false);
      expect(preview().classes()).not.toContain("opacity-0");
    });

    it("keeps the skeleton while the alert's own query reruns after a rewritten one failed", async () => {
      const wrapper = render();
      const preview = () => wrapper.findComponent({ name: "PreviewAlert" });
      preview().vm.$emit("query-error", "column not found");
      await flushPromises();
      expect(find(wrapper, "chart-loading").exists()).toBe(true);

      preview().vm.$emit("data-state", false);
      await flushPromises();
      expect(find(wrapper, "chart-loading").exists()).toBe(false);
    });

    it("drops the skeleton so the renderer's error shows when nothing is left to retry", async () => {
      const wrapper = render();
      const preview = () => wrapper.findComponent({ name: "PreviewAlert" });
      preview().vm.$emit("query-error", "column not found");
      await flushPromises();
      preview().vm.$emit("query-error", "stream not found");
      await flushPromises();
      expect(find(wrapper, "chart-loading").exists()).toBe(false);
    });

    it("shows a failed refresh of an empty chart instead of the empty line", async () => {
      const wrapper = render({ alert: COUNT_ALERT });
      await answer(wrapper, true);
      expect(find(wrapper, "chart-empty").exists()).toBe(true);

      wrapper.findComponent({ name: "PreviewAlert" }).vm.$emit("query-error", "stream not found");
      await flushPromises();
      expect(find(wrapper, "chart-empty").exists()).toBe(false);
      expect(wrapper.findComponent({ name: "PreviewAlert" }).isVisible()).toBe(true);
    });

    it("brings the chart back when a later load has points", async () => {
      const wrapper = render({ alert: COUNT_ALERT });
      streamTraceRows.mockResolvedValueOnce([]);
      await answer(wrapper, true);
      await answer(wrapper, false);

      expect(find(wrapper, "chart-empty").exists()).toBe(false);
      expect(wrapper.findComponent({ name: "PreviewAlert" }).isVisible()).toBe(true);
    });
  });

  describe("chart window and line", () => {
    const preview = (wrapper: ReturnType<typeof render>) =>
      wrapper.findComponent({ name: "PreviewAlert" });

    it("measures a `> 0` any-row rule against its HAVING threshold", () => {
      const wrapper = render({
        alert: {
          ...SQL_ALERT,
          query_condition: {
            type: "sql",
            sql: "SELECT authority, count(*) AS cnt FROM envoy_gateway GROUP BY authority HAVING count(*) > 100",
          },
          trigger_condition: { operator: ">", threshold: 0, period: 10, frequency: 10 },
        },
      });

      expect(preview(wrapper).props("formData").trigger_condition).toMatchObject({
        operator: ">",
        threshold: 100,
      });
    });

    it("ends a closed page's chart shortly after it closed, not today", () => {
      const closedAt = now() - 90 * 24 * 60 * MIN;
      const wrapper = render({
        response: page({ opened_at: closedAt - 60 * MIN, closed_at: closedAt, state: "resolved" }),
      });

      expect(preview(wrapper).props("windowEndMicros")).toBe(closedAt + 30 * MIN);
    });

    it("searches back to the window's start for the last match on a page older than a week", async () => {
      const openedAt = now() - 10 * 24 * 60 * MIN;
      streamTraceRows.mockResolvedValueOnce([{ zo_last: openedAt - 60 * MIN }]);
      const wrapper = render({
        response: page({ opened_at: openedAt }),
        alert: {
          ...SQL_ALERT,
          query_condition: { type: "sql", sql: "SELECT * FROM envoy_gateway WHERE status = 500" },
          trigger_condition: { operator: ">", threshold: 0, period: 10, frequency: 10 },
        },
      });
      wrapper.findComponent({ name: "PreviewAlert" }).vm.$emit("data-state", true);
      await flushPromises();

      expect(streamTraceRows).toHaveBeenLastCalledWith(
        expect.objectContaining({ startTime: openedAt - 30 * MIN }),
      );
    });
  });

  describe("runbook", () => {
    it("opens the alert's runbook in a new tab", () => {
      const wrapper = render({
        alert: { ...SQL_ALERT, runbook_url: "https://wiki.example.com/rb" },
      });

      const link = find(wrapper, "runbook");
      expect(link.attributes("href")).toBe("https://wiki.example.com/rb");
      expect(link.attributes("target")).toBe("_blank");
      expect(find(wrapper, "add-runbook").exists()).toBe(false);
    });

    it("copies the runbook link beside it", async () => {
      const wrapper = render({
        alert: { ...SQL_ALERT, runbook_url: "https://wiki.example.com/rb" },
      });

      await find(wrapper, "runbook-copy").trigger("click");
      expect(copyToClipboard).toHaveBeenCalledWith(
        "https://wiki.example.com/rb",
        expect.any(Function),
      );
    });

    it("offers no copy button without a runbook", () => {
      const wrapper = render();

      expect(find(wrapper, "runbook-copy").exists()).toBe(false);
    });

    it("falls back to the runbook the page carried when it opened", () => {
      const wrapper = render({ response: page({ runbook_url: "https://wiki.example.com/old" }) });

      expect(find(wrapper, "runbook").attributes("href")).toBe("https://wiki.example.com/old");
    });

    it("never turns a non-web link into a button", () => {
      const wrapper = render({ alert: { ...SQL_ALERT, runbook_url: "javascript:alert(1)" } });

      expect(find(wrapper, "runbook").exists()).toBe(false);
    });

    // Like every alert Edit, it is offered to all and the editor's save is the permission check.
    it("offers Add runbook wherever the alert can be opened in the editor", () => {
      const wrapper = render();

      expect(find(wrapper, "add-runbook").exists()).toBe(true);
      expect(find(wrapper, "add-runbook").attributes("target")).toBe("_blank");
    });
  });

  describe("Last time this fired", () => {
    it("is absent when no earlier page recorded a cause", () => {
      const wrapper = render();

      expect(find(wrapper, "last-time").exists()).toBe(false);
    });

    it("names the last cause and opens that page or the full history", async () => {
      const wrapper = render({ priorCauses: [CAUSE] });

      expect(find(wrapper, "last-time").text()).toContain("Raised the threshold");
      await find(wrapper, "last-open").trigger("click");
      await find(wrapper, "all-causes").trigger("click");
      expect(wrapper.emitted("open-response")).toEqual([["resp_0"]]);
      expect(wrapper.emitted("open-tab")).toEqual([["causes"]]);
    });
  });

  it("does not call a page noise when a person once recorded a cause for it", () => {
    const quiet = Array.from({ length: 5 }, (_, i) =>
      page({ id: `r${i}`, state: "resolved", opened_at: now() - (i + 1) * 24 * 60 * MIN }),
    );
    const wrapper = render({ firingHistory: quiet, priorCauses: [CAUSE] });

    expect(find(wrapper, "noise").exists()).toBe(false);
  });

  it("flags a page that never needed a person", () => {
    const quiet = Array.from({ length: 5 }, (_, i) =>
      page({ id: `r${i}`, state: "resolved", opened_at: now() - (i + 1) * 24 * 60 * MIN }),
    );
    const wrapper = render({ firingHistory: quiet });

    expect(find(wrapper, "noise").text()).toContain(
      "Last 5 firings: never acknowledged · always cleared on its own",
    );
    expect(find(wrapper, "tune-alert").attributes("target")).toBe("_blank");
  });
});
