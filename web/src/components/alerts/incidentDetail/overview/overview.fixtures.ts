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

import { reactive } from "vue";
import type { IncidentAlert, IncidentWithAlerts, RcaSummary } from "@/services/incidents";
import type { OnCallResponse } from "@/ts/interfaces/oncall";
import { raw } from "@/types/i18n";
import type { IncidentAnalysisState } from "../composables/useIncidentAnalysis";
import type { IncidentLiveView } from "../composables/useIncidentLive";
import type { IncidentOnCallView } from "../composables/useIncidentOnCall";
import type { ChangeRow } from "./changeEvents";
import type { IncidentChangesView } from "./useIncidentChanges";

export const MINUTE = 60_000_000;
export const HOUR = 60 * MINUTE;
/** 2025-12-09 16:03 UTC */
export const FIRST = Date.parse("2025-12-09T16:03:00Z") * 1000;
export const NOW = FIRST + 20 * HOUR;

export const firing = (id: string, at: number, extra: Partial<IncidentAlert> = {}) =>
  ({
    incident_id: "inc-1",
    alert_id: id,
    alert_name: `alert ${id}`,
    alert_fired_at: at,
    correlation_reason: "primary_match",
    created_at: at,
    ...extra,
  }) as IncidentAlert;

export const incidentOf = (extra: Partial<IncidentWithAlerts> = {}): IncidentWithAlerts => ({
  id: "inc-1",
  org_id: "default",
  status: "open",
  severity: "P1",
  key_type: "Primary",
  group_values: { k8s_deployment: "ledger", k8s_namespace: "shop" },
  alert_count: 1,
  first_alert_at: FIRST,
  last_alert_at: FIRST + HOUR,
  created_at: FIRST,
  updated_at: FIRST + HOUR,
  rca: null,
  alerts: [{ id: "a", name: "alert a", destinations: ["slack"] }],
  triggers: [],
  ...extra,
});

export const pageOf = (extra: Partial<OnCallResponse> = {}) =>
  ({
    id: "resp-1",
    team_id: "team-1",
    priority: 1,
    state: "triggered",
    opened_at: FIRST,
    responder_role: "owner",
    ...extra,
  }) as OnCallResponse;

export const onCallOf = (extra: Partial<IncidentOnCallView> = {}) =>
  reactive({
    status: "ready",
    response: null,
    responses: [],
    liaisons: [],
    teamNameFor: (id: string | null) => (id ? `Team ${id}` : "Unrouted"),
    reload: () => Promise.resolve(),
    ...extra,
  }) as unknown as IncidentOnCallView;

export const liveOf = (extra: Partial<IncidentLiveView> = {}) =>
  reactive({
    now: NOW,
    zone: "UTC",
    rows: null,
    alertsNow: null,
    chip: null,
    momentOf: (us: number) => raw(String(us)),
    untilOf: (us: number) => raw(String(us)),
    spanOf: () => "",
    ...extra,
  }) as unknown as IncidentLiveView;

export const analysisOf = (
  summary: RcaSummary | null = null,
  rca: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) =>
  reactive({
    rca: {
      summary,
      latestVerdict: null,
      latestReportLoading: false,
      latestReportFailed: false,
      retryLatestReport: () => {},
      triggering: false,
      ...rca,
    },
    record: null,
    fromCase: null,
    retrySource: () => {},
    ...extra,
  }) as unknown as IncidentAnalysisState;

export const change = (reason: string, at: number, extra: Partial<ChangeRow> = {}): ChangeRow => ({
  key: `${reason}-${at}`,
  at,
  source: "event",
  warning: false,
  badge: raw(reason),
  text: raw(`${reason} happened`),
  object: "ledger-1",
  ...extra,
});

export const changesOf = (extra: Partial<IncidentChangesView> = {}) =>
  reactive({
    rows: [],
    eventsState: "ready",
    deploysState: "none",
    earliest: null,
    retry: () => {},
    ...extra,
  }) as unknown as IncidentChangesView;
