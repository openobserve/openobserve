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

import type { DismissalView } from "@/components/alert_calibration/dismissals";
import { activeIds, openFindings } from "@/components/alert_calibration/dismissals";
import type { DigestRecord, RunRow } from "@/components/alert_calibration/digests";
import { latestEmission } from "@/components/alert_calibration/digests";
import {
  isNoisePattern,
  NOISE_PATTERN_LABEL,
  type NoisePattern,
} from "@/components/alert_calibration/rules";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";

/** An alert the latest calibration run called noisy, and why. */
export interface NoisyAlert {
  alertId: string;
  alertName: string;
  /** Empty when the run named no pattern this build knows. */
  patterns: NoisePattern[];
  /** The finding Alert calibration opens at. */
  findingId?: string;
}

/** The noise findings of `run` that nobody has dismissed, worst alert first. */
export function noisyAlertsOf(
  run: Pick<RunRow, "emitted_at">,
  records: DigestRecord[],
  dismissals: { items: DismissalView[] },
): Map<string, NoisyAlert> {
  // A newer emission without noise must not fall back to what an older one found.
  const emission = records.filter((record) => record._timestamp === run.emitted_at);
  const findings = latestEmission(emission).findings.filter((f) => f.rule_id === "noise");
  const byAlertId = new Map<string, NoisyAlert>();
  for (const finding of openFindings(findings, activeIds(dismissals))) {
    if (!finding.alert_id) continue;
    const alert = byAlertId.get(finding.alert_id) ?? {
      alertId: finding.alert_id,
      alertName: finding.alert_name ?? "",
      patterns: [],
      ...(finding.finding_id ? { findingId: finding.finding_id } : {}),
    };
    if (isNoisePattern(finding.pattern) && !alert.patterns.includes(finding.pattern)) {
      alert.patterns.push(finding.pattern);
    }
    byAlertId.set(finding.alert_id, alert);
  }
  return byAlertId;
}

/** Calibration's own names for what makes the alert noisy, joined; its rule's name without one. */
export const noisyAlertReason = (t: TranslateFn, alert: Pick<NoisyAlert, "patterns">): I18nText =>
  alert.patterns.length
    ? raw(alert.patterns.map((pattern) => t(NOISE_PATTERN_LABEL[pattern])).join(", "))
    : t("alerts.incidents.v8.insights.noisyAlert");
