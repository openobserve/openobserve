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

import type { AlertSectionId } from "./alertFormSections";
import type { AlertSettingId } from "./alertSettingTiers";
import type { AlertSuggestionId } from "./alertSuggestions";

/** The settings a link or a suggestion in the alert form jumps to. */
export type AlertFindId =
  | AlertSuggestionId
  | Extract<AlertSettingId, "cooldown" | "suppressRepeats" | "suppressWhen">
  | "destinations"
  | "checkEvery";

export interface AlertFindEntry {
  section: AlertSectionId;
  /** data-test ids of the control in preference order; the first one on screen gets focus. */
  targets: readonly string[];
}

export const ALERT_FIND_ENTRIES: Record<AlertFindId, AlertFindEntry> = {
  destinations: { section: "notify", targets: ["alert-destinations-select"] },
  checkEvery: {
    section: "condition",
    targets: ["alert-check-every-input", "alert-check-every-unit-select"],
  },
  cooldown: { section: "condition", targets: ["alert-settings-silence-duration-input"] },
  holdFor: { section: "condition", targets: ["alert-settings-pending-period-input"] },
  suppressRepeats: { section: "condition", targets: ["alert-suppress-repeats-toggle"] },
  suppressWhen: { section: "condition", targets: ["alert-suppression-editor"] },
  keepFiring: { section: "condition", targets: ["alert-settings-keep-firing-for-input"] },
  ruleExpression: { section: "condition", targets: ["alert-prom-rule-mode"] },
  recovery: { section: "notify", targets: ["alert-notify-on-recovery-toggle"] },
  oncall: { section: "notify", targets: ["alert-oncall-team-select"] },
  priority: { section: "notify", targets: ["alert-priority-select"] },
};
