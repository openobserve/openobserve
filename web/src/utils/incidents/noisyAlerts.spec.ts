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
import type { DigestRecord } from "@/components/alert_calibration/digests";
import type { DismissalView } from "@/components/alert_calibration/dismissals";
import i18n from "@/locales";
import type { TranslateFn } from "@/types/i18n";
import { noisyAlertReason, noisyAlertsOf } from "./noisyAlerts";

const t = i18n.global.t as unknown as TranslateFn;
const run = { emitted_at: 200 };
const record = (over: Partial<DigestRecord>) =>
  ({
    _timestamp: 200,
    kind: "finding",
    rule_id: "noise",
    severity: "warning",
    schema_version: 2,
    ...over,
  }) as DigestRecord;
const dismissed = (id: string) => ({ items: [{ id, state: "active" } as DismissalView] });
const none = { items: [] };

describe("noisyAlertsOf", () => {
  it("joins every pattern found for one alert", () => {
    const alerts = noisyAlertsOf(
      run,
      [
        record({ alert_id: "a", alert_name: "Disk", pattern: "short_blips" }),
        record({ alert_id: "a", alert_name: "Disk", pattern: "recovery_hold" }),
        record({ alert_id: "a", alert_name: "Disk", pattern: "short_blips" }),
        record({ alert_id: "b", alert_name: "CPU", pattern: "a_later_builds_pattern" }),
      ],
      none,
    );

    expect([...alerts.keys()].sort()).toEqual(["a", "b"]);
    expect([...alerts.get("a")!.patterns].sort()).toEqual(["recovery_hold", "short_blips"]);
    expect(alerts.get("b")!.patterns).toEqual([]);
  });

  it("leaves out other rules, other runs and findings without an alert", () => {
    const alerts = noisyAlertsOf(
      run,
      [
        record({ alert_id: "a", rule_id: "failure" }),
        record({ alert_id: "b", _timestamp: 100 }),
        record({ alert_name: "nameless" }),
      ],
      none,
    );

    expect(alerts.size).toBe(0);
  });

  it("leaves out what was dismissed since the run", () => {
    const records = [
      record({ alert_id: "a", finding_id: "f1" } as Partial<DigestRecord>),
      record({ alert_id: "b", finding_id: "f2" } as Partial<DigestRecord>),
    ];

    expect([...noisyAlertsOf(run, records, dismissed("f1")).keys()]).toEqual(["b"]);
  });
});

describe("noisyAlertReason", () => {
  it("uses calibration's own names, or says the alert is noisy when none is known", () => {
    expect(noisyAlertReason(t, { patterns: ["short_blips", "recovery_hold"] })).toBe(
      `${t("alertCalibration.noisePattern.shortBlips")}, ${t("alertCalibration.noisePattern.recoveryHold")}`,
    );
    expect(noisyAlertReason(t, { patterns: [] })).toBe("Noisy alert");
  });
});
