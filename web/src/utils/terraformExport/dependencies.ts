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

import type { ExportItem } from "./resourceTypes";

/** Another exported object, by its type and its item id. */
export interface ObjectRef {
  type: string;
  id: string;
}

type DepsOf = (obj: any, item: ExportItem) => ObjectRef[];

const DEFAULT_FOLDER = "default";

const names = (type: string, values: unknown): ObjectRef[] =>
  (Array.isArray(values) ? values : [])
    .filter((v): v is string => typeof v === "string" && v !== "")
    .map((id) => ({ type, id }));

const one = (type: string, value: unknown): ObjectRef[] =>
  typeof value === "string" && value !== "" ? [{ type, id: value }] : [];

const folder = (kind: "alerts" | "dashboards", value: unknown): ObjectRef[] =>
  typeof value === "string" && value !== "" && value !== DEFAULT_FOLDER
    ? [{ type: "folder", id: `${kind}/${value}` }]
    : [];

const alertDeps: DepsOf = (obj, item) => [
  ...names("alert_destination", obj?.destinations),
  ...names("alert_destination", obj?.recovery_destinations),
  ...one("alert_template", obj?.template),
  ...folder("alerts", obj?.folder_id ?? obj?.folderId ?? item.folder),
  ...one("slo", obj?.query_condition?.slo_condition?.slo_id),
  ...one("oncall_team", obj?.oncall_team),
];

/** The child alert ids a composite expression names, as `{id}` operands. */
const compositeChildren = (expression: unknown): string[] =>
  typeof expression === "string"
    ? [...expression.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1].trim())
    : [];

/** What each type's object references, matching the references its mapper writes. */
const DEPENDENCIES: Record<string, DepsOf> = {
  alert: alertDeps,
  composite_alert: (obj, item) => [
    ...alertDeps(obj, item),
    ...compositeChildren(obj?.composite_condition?.expression).flatMap((id) => [
      { type: "alert", id },
      { type: "composite_alert", id },
    ]),
  ],
  anomaly_alert: (obj) => [
    ...names("alert_destination", obj?.alert_destinations),
    ...folder("alerts", obj?.folder_id),
  ],
  alert_destination: (obj) => one("alert_template", obj?.template),
  slo: (obj) => [...folder("alerts", obj?.folder_id), ...one("alert", obj?.config?.alert_id)],
  synthetic: (obj) => names("alert_destination", obj?.destinations),
  status_page: (obj) =>
    (Array.isArray(obj?.components) ? obj.components : []).flatMap((c: any) =>
      names("synthetic", c?.check_ids),
    ),
  downtime: (obj) => names("alert_destination", obj?.notifications?.destinations),
  dashboard: (obj, item) => folder("dashboards", obj?.folder_id ?? item.folder),
  report: (obj) =>
    (Array.isArray(obj?.dashboards) ? obj.dashboards : []).flatMap((d: any) => [
      ...one("dashboard", d?.dashboard),
      ...folder("dashboards", d?.folder),
    ]),
  pipeline: (obj) =>
    (Array.isArray(obj?.nodes) ? obj.nodes : []).flatMap((n: any) => [
      ...(n?.data?.node_type === "function" ? one("function", n.data.name) : []),
      ...(n?.data?.node_type === "remote_stream"
        ? one("pipeline_destination", n.data.destination_name)
        : []),
    ]),
  oncall_schedule: (obj) => one("oncall_team", obj?.team_id),
  oncall_escalation_policy: (obj) => [
    ...one("oncall_team", obj?.team_id),
    ...names("alert_destination", (obj?.policy ?? obj)?.destinations),
  ],
  incident_integration: (obj) => names("alert_destination", obj?.destinations),
  group: (obj) => names("role", obj?.roles),
};

/** The objects `obj` of `type` references, which an export with dependencies also carries. */
export function dependenciesOf(type: string, obj: unknown, item: ExportItem): ObjectRef[] {
  return DEPENDENCIES[type]?.(obj, item) ?? [];
}
