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
import i18n from "@/locales";
import type { TranslateFn } from "@/types/i18n";
import type { OverviewLanes } from "@/utils/incidents/incidentOverview";
import { firingLanes } from "./firingLanes";

const t = i18n.global.t as unknown as TranslateFn;
const HOUR_US = 3_600_000_000;
const now = 100 * HOUR_US;

const model = (counts: number[]) =>
  ({
    total: counts.reduce((sum, count) => sum + count, 0),
    lanes: counts.map((count, i) => ({
      alertId: `a${i}`,
      name: `Alert ${i}`,
      count,
      last: now - HOUR_US,
    })),
  }) as unknown as OverviewLanes;

describe("firingLanes", () => {
  it("gives each alert its share of the firings", () => {
    const subs = firingLanes(t, [], model([30, 10]), now).map((lane) => lane.sub);
    expect(subs[0]).toContain("30 firings · 75% · last");
    expect(subs[1]).toContain("10 firings · 25% · last");
  });

  it("leaves the share out for the only alert", () => {
    const [lane] = firingLanes(t, [], model([1]), now);
    expect(lane.sub).toContain("1 firing, last");
  });

  it("marks firings of one moment once", () => {
    const at = now - HOUR_US;
    const row = { alert_id: "a0", alert_name: "Alert 0", alert_fired_at: at };
    const [lane] = firingLanes(t, [row, row], model([2]), now);
    expect(lane.marks).toHaveLength(1);
  });
});
