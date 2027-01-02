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
import {
  isAnalysisLive,
  isSecurityCase,
  muteTargets,
  severityWord,
  suggestedResolveCause,
} from "./incidentHeader";
import { firingFixture, incidentFixture, OPENED_AT, rcaFixture } from "./incidentHeader.fixtures";

const t = i18n.global.t as unknown as TranslateFn;

describe("suggestedResolveCause", () => {
  it("offers the headline of a finished analysis that found a cause", () => {
    expect(suggestedResolveCause(rcaFixture())).toBe(
      "A new image uses more memory than its limit.",
    );
  });

  it.each([null, undefined, rcaFixture({ outcome: "inconclusive" }), rcaFixture({ summary: {} })])(
    "offers nothing when no cause was found",
    (rca) => expect(suggestedResolveCause(rca)).toBeNull(),
  );

  it("offers the previous result while a new analysis runs", () => {
    const previous = { outcome: "contributing_factor", headline: "Disk is full." };
    expect(
      suggestedResolveCause(rcaFixture({ state: "running", outcome: null, summary: { previous } })),
    ).toBe("Disk is full.");
  });
});

it("knows a security case by its related cases, also when it has none", () => {
  expect(isSecurityCase(incidentFixture({ related_cases: [] }))).toBe(true);
  expect(isSecurityCase(incidentFixture())).toBe(false);
});

describe("muteTargets", () => {
  it("lists each alert once, the latest firing first, with its groups", () => {
    const targets = muteTargets(
      [
        firingFixture({ group_key: "k1", labels: { pod: "a" } }),
        firingFixture({ alert_id: "a2", alert_name: "crash", alert_fired_at: OPENED_AT + 5 }),
        firingFixture({ group_key: "k2", labels: { pod: "b" }, alert_fired_at: OPENED_AT + 3 }),
        firingFixture({ group_key: "k1", labels: { pod: "a" }, alert_fired_at: OPENED_AT + 1 }),
      ],
      [{ id: "a1", folder_id: "ops" }],
    );

    expect(targets).toEqual([
      { alertId: "a2", name: "crash", folderId: undefined },
      {
        alertId: "a1",
        name: "pod_oom_killed",
        folderId: "ops",
        groupKey: "k2",
        groups: [
          { key: "k2", labelsText: "pod=b" },
          { key: "k1", labelsText: "pod=a" },
        ],
      },
    ]);
  });

  it("leaves out alerts that do not live here", () => {
    const firings = [
      firingFixture({ alert_kind: "external" }),
      firingFixture({ alert_kind: "autoobserve" }),
    ];
    expect(muteTargets(firings, [])).toEqual([]);
  });
});

it("names each severity, and has no word for one it does not know", () => {
  expect(["P1", "P2", "P3", "P4"].map((s) => severityWord(t, s as "P1"))).toEqual([
    "Critical",
    "High",
    "Medium",
    "Low",
  ]);
  expect(severityWord(t, "P9" as "P1")).toBeNull();
});

it("does not call a run that stopped reporting live", () => {
  expect(isAnalysisLive(rcaFixture({ state: "running", stale: false }))).toBe(true);
  expect(isAnalysisLive(rcaFixture({ state: "running", stale: true }))).toBe(false);
  expect(isAnalysisLive(null)).toBe(false);
});
