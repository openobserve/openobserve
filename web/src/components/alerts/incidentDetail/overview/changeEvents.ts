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

import type { DeployMarker } from "@/services/service_versions";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import {
  dashboardDeploys,
  deployBuildLabel,
} from "@/enterprise/components/ServiceVersions/deployMarkers";
import { quoteSqlLiteral } from "@/utils/telemetryCorrelation";
import { quoteStream } from "@/views/Infrastructure/kubernetes2/kubernetesQueries";
import {
  col,
  registerStreamColumns,
  selectAs,
  withStreamColumns,
} from "@/views/Infrastructure/kubernetes2/kubernetesFlatten";
import type { ClusterPlace } from "../telemetry/clusterEvents";

const MINUTE_US = 60_000_000;
/** How far before the first firing a change may have caused it. */
export const CHANGE_WINDOW_US = 6 * 60 * MINUTE_US;
/** What is seen this early in the window was already going on before it. */
const ALREADY_THERE_US = 5 * MINUTE_US;
export const CHANGE_ROWS = 200;

/** Equal events of one object, as one row: repeats of a BackOff keep the time of the first. */
export interface ClusterEventRow {
  type: string;
  reason: string;
  kind: string;
  name: string;
  note: string;
  first_seen: number;
}

/** One thing that changed before the incident. */
export interface ChangeRow {
  key: string;
  at: number;
  source: "event" | "deploy";
  warning: boolean;
  /** The event's reason, or "Deploy". */
  badge: I18nText;
  text: I18nText;
  /** The pod, workload or node an event is about; empty for a deploy. */
  object: string;
}

/** Whether the incident's labels say enough to look for events that concern it. */
export const canPlace = (place: ClusterPlace) => !!(place.namespace || place.node);

export function changeEventsSql(
  place: ClusterPlace,
  stream: string,
  columns: ReadonlySet<string>,
): string {
  registerStreamColumns(stream, columns);
  return withStreamColumns(stream, () => {
    const about = (field: string) => col(["regarding", field]);
    const name = about("name");
    const like = (each: string) => quoteSqlLiteral(`${each.replace(/[\\%_]/g, "\\$&")}-%`);
    const named = place.names.map(
      (each) => `${name} = ${quoteSqlLiteral(each)} OR ${name} LIKE ${like(each)}`,
    );
    const scopes = [
      place.namespace &&
        `(${about("namespace")} = ${quoteSqlLiteral(place.namespace)}${
          named.length ? ` AND (${named.join(" OR ")})` : ""
        })`,
      place.node && `(${about("kind")} = 'Node' AND ${name} = ${quoteSqlLiteral(place.node)})`,
    ].filter(Boolean);
    const cluster =
      place.cluster && columns.has("k8s_cluster")
        ? ` AND k8s_cluster = ${quoteSqlLiteral(place.cluster)}`
        : "";
    const fields = [
      selectAs(col(["type"]), "type"),
      selectAs(col(["reason"]), "reason"),
      selectAs(col(["note"]), "note"),
      `${about("kind")} AS kind`,
      `${name} AS name`,
      "_timestamp AS seen",
    ].join(", ");
    return (
      "SELECT type, reason, kind, name, min(seen) AS first_seen, " +
      "first_value(note ORDER BY seen ASC) AS note FROM (" +
      `SELECT ${fields} FROM ${quoteStream(stream)} WHERE ${col(["kind"])} = 'Event'${cluster} ` +
      `AND (${scopes.join(" OR ")})` +
      `) GROUP BY type, reason, kind, name ORDER BY first_seen DESC LIMIT ${CHANGE_ROWS}`
    );
  });
}

/** One row per kind of event and object; a search in parts, or of two streams, can answer it twice. */
export function eventChanges(rows: readonly ClusterEventRow[]): ChangeRow[] {
  const changes = new Map<string, ChangeRow>();
  for (const row of rows) {
    const at = Number(row.first_seen);
    if (!row.reason || !Number.isFinite(at)) continue;
    const key = `event-${row.reason}-${row.kind}-${row.name}`;
    const known = changes.get(key);
    if (known && known.at <= at) continue;
    changes.set(key, {
      key,
      at,
      source: "event",
      warning: row.type === "Warning",
      badge: raw(row.reason),
      text: raw(row.note || row.name),
      object: row.name,
    });
  }
  return [...changes.values()];
}

/** Builds that started in the window; one that already ran is no change. */
export const deployChanges = (
  t: TranslateFn,
  deploys: readonly DeployMarker[],
  service: string,
  window: { start: number; end: number },
): ChangeRow[] =>
  dashboardDeploys(
    deploys.filter(
      ({ kind, at }) => kind !== "pre_existing" && at >= window.start && at <= window.end,
    ),
  ).map((marker) => {
    const version = raw(deployBuildLabel(marker, t));
    return {
      key: `deploy-${service}-${marker.version}-${marker.where_key}-${marker.at}`,
      at: marker.at,
      source: "deploy",
      warning: false,
      badge:
        marker.kind === "rollback"
          ? t("alerts.incidents.v8.overview.changes.rollback")
          : t("alerts.incidents.v8.overview.changes.deploy"),
      text: marker.from_version
        ? t("alerts.incidents.v8.overview.changes.deployedFrom", {
            service: raw(service),
            from: raw(marker.from_version),
            version,
          })
        : t("alerts.incidents.v8.overview.changes.deployed", { service: raw(service), version }),
      object: "",
    };
  });

/** The first warning before the incident; none when it was already going on as the window opens. */
export function earliestSignal(
  rows: readonly ChangeRow[],
  windowStart: number,
  complete: boolean,
): ChangeRow | null {
  if (!complete) return null;
  const warnings = rows.filter((row) => row.source === "event" && row.warning);
  const first = warnings.reduce<ChangeRow | null>(
    (found, row) => (!found || row.at < found.at ? row : found),
    null,
  );
  return first && first.at > windowStart + ALREADY_THERE_US ? first : null;
}
