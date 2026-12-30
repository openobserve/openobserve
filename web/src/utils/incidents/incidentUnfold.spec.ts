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
import "@/locales";
import { gt } from "@/types/i18n";
import type { IncidentAlert } from "@/services/incidents";
import {
  alertLiveState,
  incidentDay,
  incidentFiringCounts,
  incidentLiveSummary,
  incidentRangeEnd,
  incidentTime,
  liveRowsOf,
  incidentLiveWords,
  maxOf,
  minOf,
  type IncidentAlertRow,
} from "./incidentUnfold";
import { rcaFiringScope } from "@/components/alerts/rca/rcaLight";

const T0 = Date.UTC(2026, 10, 11, 15, 15, 0) * 1000;
const min = (m: number) => T0 + m * 60_000_000;

const firing = (alertId: string, at: number, name = alertId): IncidentAlert => ({
  incident_id: "inc",
  alert_id: alertId,
  alert_name: name,
  alert_fired_at: at,
  correlation_reason: "service_discovery",
  created_at: at,
});

describe("incident times", () => {
  beforeEach(() => void vi.useFakeTimers({ now: Date.UTC(2026, 11, 30) }));
  afterEach(() => void vi.useRealTimers());

  it("leaves the year out until it is another one", () => {
    expect(incidentTime("UTC", T0)).toBe("Nov 11, 15:15");
    expect(incidentDay("UTC", T0)).toBe("Nov 11");
    const lastYear = Date.UTC(2025, 11, 9, 16, 3) * 1000;
    expect(incidentTime("UTC", lastYear)).toBe("Dec 9, 2025, 16:03");
    expect(incidentDay("UTC", lastYear)).toBe("Dec 9, 2025");
  });

  it("takes the year of the viewer's zone", () => {
    const newYear = Date.UTC(2025, 11, 31, 20) * 1000;
    expect(incidentTime("Asia/Tokyo", newYear)).toBe("Jan 1, 05:00");
  });

  it("repeats the day at the end of a range only when it changed", () => {
    expect(incidentRangeEnd("UTC", T0, min(60))).toBe("16:15");
    expect(incidentRangeEnd("UTC", T0, min(24 * 60))).toBe("Nov 12, 15:15");
  });
});

describe("incident alert helpers", () => {
  // The backend does not cap trigger rows; spreading this many into Math.max throws RangeError.
  const many = Array.from({ length: 200_000 }, (_, i) => firing("a", T0 + i * 1_000_000));
  it.each([
    ["maxOf", () => maxOf(many.map((f) => f.alert_fired_at)), T0 + 199_999_000_000],
    ["minOf", () => minOf(many.map((f) => f.alert_fired_at)), T0],
    ["rcaFiringScope", () => rcaFiringScope(many)?.lastAt, T0 + 199_999_000_000],
  ])("%s handles 200,000 firings", (_name, run, expected) => {
    expect(run()).toBe(expected);
  });

  describe("each alert's live state", () => {
    const row = (over: Partial<IncidentAlertRow> = {}): IncidentAlertRow => ({
      alert_id: "a",
      enabled: true,
      last_satisfied_at: min(20),
      trigger_condition: { frequency: 5, frequency_type: "minutes", silence: 10 },
      ...over,
    });

    it.each([
      ["within 2 checks plus the silence", row(), min(40), "firing"],
      ["past that window", row(), min(41), "quiet"],
      ["a normal check after the firing", row({ last_outcome: "normal" }), min(21), "quiet"],
      ["a check that errored", row({ last_outcome: "error" }), min(21), "error"],
      ["disabled", row({ enabled: false }), min(21), "disabled"],
      ["never fired", row({ last_satisfied_at: null }), min(30), "quiet"],
      ["a pending check", row({ last_outcome: "pending" }), min(21), "quiet"],
      ["a skipped check", row({ last_outcome: "skipped" }), min(21), "quiet"],
      ["a firing check, however old", row({ last_outcome: "firing" }), min(90), "firing"],
      ["an open firing with an old check", row({ firing_started_at: min(1) }), min(90), "firing"],
      [
        "an errored check while groups fire",
        row({ last_outcome: "error", groups_firing: 2 }),
        min(21),
        "firing",
      ],
      [
        "a cron schedule, every 30 min",
        row({
          trigger_condition: { frequency: 1, frequency_type: "cron", cron: "0 */30 * * * *" },
        }),
        min(75),
        "firing",
      ],
    ])("reads the alert now from one rule: %s", (_case, alert, now, state) => {
      expect(alertLiveState(alert, now).state).toBe(state);
    });

    it("counts the incident's alerts by state; a missing one is unknown, an unread list tells nothing", () => {
      const rows = [
        row(),
        row({ alert_id: "b", last_satisfied_at: min(2) }),
        row({ alert_id: "d", last_outcome: "error" }),
      ];
      const live = incidentLiveSummary(["a", "b", "c", "d"], rows, min(30), min(4));
      expect(live).toEqual({ firing: 1, quiet: 1, unknown: 2, total: 4, lastFiring: min(4) });
      expect(incidentLiveWords(gt, live!, "en-US")?.label).toBe("1 of 4 alerts firing now");
      const quiet = incidentLiveSummary(["b", "c"], rows, min(30));
      expect(incidentLiveWords(gt, quiet!, "en-US")?.label).toBe("1 of 2 alerts quiet now");
      const unknown = incidentLiveSummary(["c"], rows, min(30));
      expect(unknown && incidentLiveWords(gt, unknown, "en-US")).toBeNull();
      expect(incidentLiveSummary([], rows, min(30))).toBeNull();
      const unread = liveRowsOf({
        list: [row({ last_satisfied_at: undefined })],
        status_unavailable: true,
      });
      expect(incidentLiveSummary(["a"], unread, min(30))).toBeNull();
      expect(liveRowsOf({ list: rows })).toBe(rows);
      const many = { firing: 1200, quiet: 0, unknown: 0, total: 1500 };
      expect(incidentLiveWords(gt, many, "de-DE")?.label).toBe("1.200 of 1.500 alerts firing now");
    });
  });

  it("counts distinct firings and alerts for the header", () => {
    const triggers = [
      firing("a", min(0)),
      firing("a", min(0)),
      firing("a", min(5)),
      firing("b", min(1)),
    ];
    expect(incidentFiringCounts(triggers)).toEqual({ firings: 3, alerts: 2 });
    expect(incidentFiringCounts([])).toEqual({ firings: 0, alerts: 0 });
  });
});
