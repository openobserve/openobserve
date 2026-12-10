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

// Fixtures for a saved AutoResolve. Times are microseconds.

import type {
  AutoResolveSaved,
  AutoResolveSavedTrigger,
  AutoResolveVersion,
  AutoResolveVersionRow,
} from "@/services/autoresolve";

/** A link that is on and never moved: the AutoResolve starts when the alert Gateway 5xx fires. */
export function autoresolveSavedTrigger(
  overrides: Partial<AutoResolveSavedTrigger> = {},
): AutoResolveSavedTrigger {
  return {
    id: "t-1",
    kind: "alert",
    alert_id: "a-5xx",
    alert_name: "Gateway 5xx",
    alert_enabled: true,
    enabled: true,
    approved_by: "ada@example.com",
    approved_at_us: 1_700_000_300_000_000,
    version_n: 1,
    version_moved_by: null,
    version_moved_at_us: null,
    ...overrides,
  };
}

/** A saved AutoResolve with no links and one version, so a person starts it. */
export function autoresolveSaved(overrides: Partial<AutoResolveSaved> = {}): AutoResolveSaved {
  return {
    id: "s1",
    name: "Restart payments pods",
    version_n: 1,
    goal: "Restart the payments pods that are crash-looping",
    connections: [{ id: "c1", name: "Cluster" }],
    triggers: [],
    created_by: "ana@example.com",
    created_at_us: 1_700_000_000_000_000,
    updated_at_us: 1_700_000_600_000_000,
    from_run_id: null,
    triggers_fire_here: true,
    approvers: [],
    ...overrides,
  };
}

/** One row of the versions list: the first version, with no link on it. */
export function autoresolveVersionRow(
  overrides: Partial<AutoResolveVersionRow> = {},
): AutoResolveVersionRow {
  return {
    n: 1,
    saved_by: "ana@example.com",
    saved_at_us: 1_700_000_000_000_000,
    alerts: 0,
    last_move: null,
    ...overrides,
  };
}

/** What the first version of `autoresolveSaved()` runs. */
export function autoresolveVersion(
  overrides: Partial<AutoResolveVersion> = {},
): AutoResolveVersion {
  return {
    n: 1,
    goal: "Restart the payments pods that are crash-looping",
    connections: [{ id: "c1", name: "Cluster" }],
    saved_by: "ana@example.com",
    saved_at_us: 1_700_000_000_000_000,
    ...overrides,
  };
}
