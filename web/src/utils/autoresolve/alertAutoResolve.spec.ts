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

import { describe, expect, it } from "vitest";
import { autoresolveSaved, autoresolveSavedTrigger } from "@/test/unit/fixtures/autoresolveSaved";
import { autoresolveSummary } from "@/test/unit/helpers/alertAutoResolve";
import { raw } from "@/types/i18n";
import {
  alertAutoResolveBlocked,
  approvalAskedIn,
  attachableSaved,
  holdAutoResolveNotSaved,
  incidentRunner,
  linkedAlerts,
  takeAutoResolveNotSaved,
  linkForAlert,
  mayChangeThroughAll,
  savedByAlert,
} from "./alertAutoResolve";

const FIRES = autoresolveSavedTrigger({ id: "t-fires" });
const SUGGESTED = autoresolveSavedTrigger({ id: "t-suggested", kind: "incident" });
const P99 = autoresolveSavedTrigger({ id: "t-p99", alert_id: "a-p99", alert_name: "Latency p99" });
const GONE = autoresolveSavedTrigger({ id: "t-gone", alert_id: "a-gone", alert_name: null });
const UNSEEN = autoresolveSavedTrigger({
  id: "t-unseen",
  alert_id: "a-unseen",
  alert_name: null,
  alert_enabled: null,
  alert_hidden: true,
});

describe("alertAutoResolve", () => {
  it("an alert's link is the one that runs it when it holds both kinds", () => {
    expect(linkForAlert(autoresolveSaved({ triggers: [SUGGESTED, FIRES] }), "a-5xx")).toBe(FIRES);
    expect(linkForAlert(autoresolveSaved({ triggers: [SUGGESTED] }), "a-5xx")).toBe(SUGGESTED);
    expect(linkForAlert(autoresolveSaved({ triggers: [P99] }), "a-5xx")).toBeNull();
  });

  it("the other alerts are named once each, without this alert or a deleted one", () => {
    const saved = autoresolveSaved({
      triggers: [FIRES, P99, { ...P99, id: "t-p99-incident", kind: "incident" }, GONE],
    });

    expect(linkedAlerts(saved, "a-5xx")).toEqual({ names: ["Latency p99"], hidden: 0 });
    expect(linkedAlerts(saved, "a-p99")).toEqual({ names: ["Gateway 5xx"], hidden: 0 });
  });

  it("an alert the person cannot see is counted once, and never as a deleted one", () => {
    const saved = autoresolveSaved({
      triggers: [FIRES, UNSEEN, { ...UNSEEN, id: "t-unseen-incident", kind: "incident" }, GONE],
    });

    expect(linkedAlerts(saved, "a-5xx")).toEqual({ names: [], hidden: 1 });
    expect(linkedAlerts(saved)).toEqual({ names: ["Gateway 5xx"], hidden: 1 });
  });

  it.each([
    ["every MCP may be changed through", [{ id: "c1", name: "Cluster" }], true],
    [
      "one MCP may not",
      [
        { id: "c1", name: "Cluster" },
        { id: "c9", name: "Deploys" },
      ],
      false,
    ],
    ["one MCP was removed", [{ id: "c1", name: "Cluster", removed: true }], false],
  ])("may change through all: %s", (_case, connections, may) => {
    expect(mayChangeThroughAll(autoresolveSaved({ connections }), autoresolveSummary())).toBe(may);
  });

  it("nothing may be changed while the summary is unknown", () => {
    expect(mayChangeThroughAll(autoresolveSaved(), undefined)).toBe(false);
  });

  it("attachable leaves out what the person may not attach and what the alert already starts", () => {
    const mine = autoresolveSaved({ id: "s-mine", triggers: [P99] });
    const here = autoresolveSaved({ id: "s-here", triggers: [FIRES] });
    const notMine = autoresolveSaved({ id: "s-not", connections: [{ id: "c9", name: "Deploys" }] });

    expect(attachableSaved([mine, here, notMine], autoresolveSummary(), "a-5xx")).toEqual([mine]);
  });

  it("only a switched-on alert link takes the run of an alert that opens incidents", () => {
    const alert = { id: "a-5xx", creates_incident: true };
    const runs = autoresolveSaved({ id: "s-runs", triggers: [FIRES] });
    const paused = autoresolveSaved({ id: "s-paused", triggers: [{ ...FIRES, enabled: false }] });
    const suggested = autoresolveSaved({ id: "s-suggested", triggers: [SUGGESTED] });

    expect(incidentRunner([paused, suggested, runs], alert)).toBe(runs);
    expect(incidentRunner([paused, suggested], alert)).toBeNull();
    expect(incidentRunner([runs], { ...alert, creates_incident: false })).toBeNull();
  });

  it("groups the saved AutoResolves by alert, once for an alert with two links", () => {
    const both = autoresolveSaved({ id: "s-both", triggers: [FIRES, SUGGESTED, P99] });
    const one = autoresolveSaved({ id: "s-one", triggers: [P99] });
    const none = autoresolveSaved({ id: "s-none" });

    const byAlert = savedByAlert([both, one, none]);

    expect(byAlert.get("a-5xx")).toEqual([both]);
    expect(byAlert.get("a-p99")).toEqual([both, one]);
    expect(byAlert.size).toBe(2);
  });

  it.each([
    ["a real-time, anomaly or composite alert", { unsupported: true }, {}, "unsupported"],
    ["a region that does not run alerts", {}, { triggers_fire_here: false }, "region"],
    ["no MCP to act through", {}, { connections: [] }, "noMcps"],
    ["nothing in the way", {}, {}, null],
  ])("the text box is blocked by %s", (_case, alert, summary, blocked) => {
    expect(alertAutoResolveBlocked(alert, autoresolveSummary(summary))).toBe(blocked);
  });

  it("only the alert's kind blocks the text box before the summary is known", () => {
    expect(alertAutoResolveBlocked({ unsupported: true }, undefined)).toBe("unsupported");
    expect(alertAutoResolveBlocked({}, undefined)).toBeNull();
  });

  it.each([
    ["Slack when approval is on and a channel is chosen", {}, "slack"],
    ["the run page when no channel is chosen", { has_slack_channel: false }, "runPage"],
    ["the run page when Slack approval is off", { slack_approval_available: false }, "runPage"],
    [
      "the run page when Slack approval is off, whatever channel was chosen before",
      { slack_approval_available: false, has_slack_channel: true },
      "runPage",
    ],
  ])("approval is asked in %s", (_case, summary, where) => {
    expect(approvalAskedIn(autoresolveSummary(summary))).toBe(where);
  });

  it("says nothing about where approval is asked before the summary is known", () => {
    expect(approvalAskedIn(undefined)).toBeNull();
    expect(approvalAskedIn(null)).toBeNull();
  });

  it("what a save could not write is handed to its own alert's edit page, once", () => {
    const held = {
      alertId: "a-new",
      fixes: [
        {
          draft: { goal: "Restart it", connectionIds: ["c1"], name: "Restart it" },
          refusal: raw("Cluster was removed."),
        },
      ],
      picks: [],
    };
    holdAutoResolveNotSaved(held);

    expect(takeAutoResolveNotSaved("a-other")).toBeNull();
    expect(takeAutoResolveNotSaved("a-new")).toEqual(held);
    expect(takeAutoResolveNotSaved("a-new")).toBeNull();
  });
});
