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
import { vi } from "vitest";
import type { IncidentAlert, IncidentWithAlerts, RcaSummary } from "@/services/incidents";

/** 9 December 2026, 16:03 UTC. */
export const OPENED_AT = 1_796_832_180_000_000;
export const HOUR_US = 3_600_000_000;

export const incidentFixture = (over: Partial<IncidentWithAlerts> = {}): IncidentWithAlerts => ({
  id: "inc-1",
  org_id: "default",
  status: "open",
  severity: "P1",
  title: "pod_oom_killed",
  group_values: { "k8s-deployment": "ledger-operator", "k8s-cluster": "dev-a" },
  first_alert_at: OPENED_AT,
  last_alert_at: OPENED_AT + HOUR_US,
  alert_count: 2,
  created_at: OPENED_AT,
  updated_at: OPENED_AT,
  rca: null,
  alerts: [],
  triggers: [],
  ...over,
});

export const firingFixture = (over: Partial<IncidentAlert> = {}): IncidentAlert => ({
  incident_id: "inc-1",
  alert_id: "a1",
  alert_name: "pod_oom_killed",
  alert_fired_at: OPENED_AT,
  correlation_reason: "primary_match",
  created_at: OPENED_AT,
  ...over,
});

export const rcaFixture = (over: Record<string, unknown> = {}) =>
  ({
    run_id: "r1",
    state: "completed",
    outcome: "root_cause_identified",
    summary: { headline: "A new image uses more memory than its limit." },
    ...over,
  }) as unknown as RcaSummary;

export const byTest = (id: string) =>
  document.body.querySelector<HTMLElement>(`[data-test="${id}"]`);
export const spyOnErrors = () => vi.spyOn(console, "error").mockImplementation(() => {});
