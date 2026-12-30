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

import type { AxiosRequestConfig } from "axios";
import http from "./http";
import analytics from "./product_analytics";
import type { SentTemplate } from "@/utils/alerts/notificationKinds";

export type TargetModule = "alerts" | "anomaly_detections" | "synthetics" | "slos";
export type DowntimeStatus = "scheduled" | "active" | "ended" | "cancelled" | "ended_early";
export type Repeat = "none" | "daily" | "weekly";
export type LogicalOp = "and" | "or";
export type PairOperator = "=" | "!=";
export type SloCorrectionMode = "exclude" | "count_as_good";
export type IncidentMode = "muted" | "none";

export type TargetFolders = { kind: "all" } | { kind: "some"; folder_ids: string[] };

export type DimensionCondition =
  | { type: "group"; op: LogicalOp; items: DimensionCondition[] }
  | { type: "pair"; key: string; operator: PairOperator; value: string };

/** One group of one alert; `group_key` is the hashed label-set identity. */
export interface AlertGroupRef {
  alert_id: string;
  group_key: string;
  /** Captured at mute time; older nodes send none. */
  group_labels?: Record<string, string> | null;
}

/** Set only by "Until it clears"; a null `group_key` ends when no group of the alert is firing. */
export interface EndOnClear {
  alert_id: string;
  group_key?: string | null;
}

export interface DowntimeTarget {
  module: TargetModule;
  folders: TargetFolders;
  tags?: string[];
  ids?: string[];
  slo_mode?: SloCorrectionMode;
  /** Alerts only; absent reads as `muted`. */
  incident_mode?: IncidentMode;
}

export interface DowntimeSchedule {
  repeat: Repeat;
  /** Microseconds UTC. */
  starts_at: number;
  ends_at?: number | null;
  timezone: string;
  /** `HH:MM` in `timezone`, recurring rows only. */
  start_time_local?: string | null;
  duration_secs: number;
  /** ISO weekdays, 1 is Monday. */
  weekdays: number[];
}

export type NotificationEvent = "started" | "ending_soon" | "ended" | "cancelled" | "extended";

export type NotificationEvents = Record<NotificationEvent, boolean>;

export interface DowntimeNotifications {
  destinations: string[];
  events: NotificationEvents;
  ending_soon_lead_secs: number;
  /** Set by the server on an extension follow-up: the id of the downtime it continues. */
  continues?: string;
}

export interface DowntimeNotificationLogEntry {
  window_start: number;
  event: NotificationEvent;
  sent_at: number;
  destinations: string[];
  result?: string;
  /** The template each destination that sent used; absent on rows sent before it was recorded. */
  templates?: SentTemplate[];
}

export interface Downtime {
  id: string;
  org: string;
  folder_id: string;
  name: string;
  reason?: string;
  condition?: DimensionCondition;
  targets: DowntimeTarget[];
  schedule: DowntimeSchedule;
  cancelled_at?: number;
  cancelled_by?: string;
  show_banner: boolean;
  notifications?: DowntimeNotifications;
  origin_region?: string;
  created_by: string;
  created_at: number;
  updated_by: string;
  updated_at: number;
  /** Bumped by every write; an edit that sends the version it loaded is refused once it moved. */
  version?: number;
  /** When set, the downtime mutes only these groups of its alert targets. */
  alert_groups?: AlertGroupRef[] | null;
  end_on_clear?: EndOnClear | null;
}

export interface DowntimeWindow {
  start: number;
  end: number;
}

export interface DowntimeListItem extends Downtime {
  status: DowntimeStatus;
  current_window: DowntimeWindow | null;
  next_window: DowntimeWindow | null;
  matched_alerts: number;
  matched_anomalies: number;
  matched_synthetics: number;
  matched_slos: number;
}

export interface DowntimeCounts {
  active: number;
  scheduled: number;
  recurring: number;
  ended: number;
  cancelled: number;
  ended_early: number;
}

export interface DowntimeListResponse {
  items: DowntimeListItem[];
  total: number;
  counts: DowntimeCounts;
}

export interface PreviewMatch {
  id: string;
  name: string;
  folder_id: string;
  matched_by?: string;
  missing?: string;
  /** SLOs on the detail page: false when the window holds no slice start. */
  applies?: boolean;
}

export interface DowntimeAffected {
  alerts: PreviewMatch[];
  resolved_at_fire_time: PreviewMatch[];
  anomalies: PreviewMatch[];
  synthetics: PreviewMatch[];
  slos: PreviewMatch[];
}

export interface DowntimeDetail extends DowntimeListItem {
  affected: DowntimeAffected;
  notification_log?: DowntimeNotificationLogEntry[];
}

export interface DowntimeRequest {
  folder_id: string;
  name?: string;
  reason?: string;
  condition?: DimensionCondition;
  targets: DowntimeTarget[];
  schedule: DowntimeSchedule;
  show_banner: boolean;
  notifications?: DowntimeNotifications;
  /** The loaded row's version; a newer stored row answers 409. */
  version?: number;
  /** Omitted keeps the stored value on an edit; null clears it. */
  alert_groups?: AlertGroupRef[] | null;
  /** Omitted keeps the stored value on an edit; null clears it. */
  end_on_clear?: EndOnClear | null;
}

/** Exactly one of the two, with the loaded row's version when known. */
export type ExtendDowntimeRequest = ({ by_secs: number } | { until: number }) & {
  version?: number;
};

/** The row that now ends later; for a recurring row, the one-time follow-up it created. */
export interface ExtendDowntimeResponse extends Downtime {
  created_id?: string;
}

export interface PreviewRequest {
  condition?: DimensionCondition;
  targets: DowntimeTarget[];
}

export interface PreviewResponse {
  alerts: PreviewMatch[];
  resolved_at_fire_time: PreviewMatch[];
  anomalies: PreviewMatch[];
  synthetics: PreviewMatch[];
  slos: PreviewMatch[];
  alerts_total: number;
  anomalies_total: number;
  synthetics_total: number;
  slos_total: number;
  undecidable?: Record<string, PreviewMatch[]>;
}

export interface ResourcesRequest {
  condition: DimensionCondition;
  refine_by: string;
}

export interface ResourceValue {
  value: string;
  /** Display name for a `service` value; conditions always store `value`. */
  label?: string;
  last_seen: number;
  streams: string[];
}

export interface ResourcesResponse {
  dimension: string;
  values: ResourceValue[];
  total: number;
  source: "registry" | "search" | string;
}

export interface ValuesRequest {
  /** A semantic group id. */
  key: string;
  /** Case-insensitive prefix; empty lists the top values. */
  prefix: string;
  condition?: DimensionCondition | null;
}

export interface ValueSuggestion {
  value: string;
  /** Display name for a `service` value; conditions always store `value`. */
  label?: string;
  source: "inventory" | "registry" | "search";
  /** Alerts, anomaly detections and SLOs whose identity carries this value. */
  items: number;
  last_seen?: number;
}

export interface ValuesResponse {
  values: ValueSuggestion[];
  /** A source timed out; the list is what answered in time. */
  partial: boolean;
}

export interface ActiveDowntime {
  id: string;
  name: string;
  ends_at: number;
  end_on_clear?: EndOnClear | null;
  alert_groups?: AlertGroupRef[] | null;
  /** The version an End or Extend sends back; absent from an older node. */
  version?: number;
  /** The downtime's own folder, which its routes check access on. */
  folder_id?: string;
  /** Ending it unmutes this row and no other; absent from an older node, which reads as shared. */
  end_here?: boolean;
}

export interface CorrectionRef {
  downtime_id: string;
  name: string;
  status: DowntimeStatus;
  /** `false` when the window is shorter than the SLO's slice and corrects no minutes. */
  applies?: boolean;
}

export interface DowntimeListParams {
  folder_id?: string;
  status?: DowntimeStatus;
  repeat?: Repeat;
  search?: string;
  alert_id?: string;
  page?: number;
  page_size?: number;
}

const base = (org: string) => `/api/v2/${encodeURIComponent(org)}/downtimes`;
const one = (org: string, id: string) => `${base(org)}/${encodeURIComponent(id)}`;

// The route permission check reads the downtime folder from `?folder=`, so every call names it.
const inFolder = (folder?: string) => (folder ? { params: { folder } } : {});

// A cancel at a stale version is a 409 that ends nothing.
const atVersion = (folder?: string, version?: number) =>
  version === undefined ? inFolder(folder) : { params: { ...(folder ? { folder } : {}), version } };

const downtimes = {
  list: (org: string, params: DowntimeListParams = {}, options: AxiosRequestConfig = {}) =>
    http().get<DowntimeListResponse>(base(org), { ...options, params }),
  get: (org: string, id: string, folder?: string) =>
    http().get<DowntimeDetail>(one(org, id), inFolder(folder)),
  create: (org: string, body: DowntimeRequest) =>
    http()
      .post<{ id: string }>(base(org), body, inFolder(body.folder_id))
      .then((res) => {
        analytics.track("downtime_created", {
          repeat: body.schedule.repeat,
          targets: body.targets.length,
          group_scoped: !!body.alert_groups?.length,
          end_on_clear: !!body.end_on_clear,
        });
        return res;
      }),
  update: (org: string, id: string, body: DowntimeRequest) =>
    http()
      .put(one(org, id), body, inFolder(body.folder_id))
      .then((res) => {
        analytics.track("downtime_updated", { repeat: body.schedule.repeat });
        return res;
      }),
  cancel: (org: string, id: string, folder?: string, version?: number) =>
    http()
      .post(`${one(org, id)}/cancel`, undefined, atVersion(folder, version))
      .then((res) => {
        analytics.track("downtime_cancelled");
        return res;
      }),
  extend: (org: string, id: string, body: ExtendDowntimeRequest, folder?: string) =>
    http()
      .post<ExtendDowntimeResponse>(`${one(org, id)}/extend`, body, inFolder(folder))
      .then((res) => {
        analytics.track("downtime_extended", { mode: "by_secs" in body ? "by" : "until" });
        return res;
      }),
  test: (org: string, id: string, destinations: string[], folder?: string) =>
    http()
      .post<{ destination: string; ok: boolean; unsupported?: boolean; error?: string }[]>(
        `${one(org, id)}/test`,
        { destinations },
        inFolder(folder),
      )
      .then((res) => {
        analytics.track("downtime_notification_test_sent", { count: destinations.length });
        return res;
      }),
  remove: (org: string, id: string, folder?: string) =>
    http()
      .delete(one(org, id), inFolder(folder))
      .then((res) => {
        analytics.track("downtime_deleted", { count: 1 });
        return res;
      }),
  move: (org: string, downtimeIds: string[], dstFolderId: string, folder?: string) =>
    http()
      .patch(
        `${base(org)}/move`,
        { downtime_ids: downtimeIds, dst_folder_id: dstFolderId },
        inFolder(folder),
      )
      .then((res) => {
        analytics.track("downtime_moved", { count: downtimeIds.length });
        return res;
      }),
  preview: (org: string, body: PreviewRequest, folder?: string) =>
    http().post<PreviewResponse>(`${base(org)}/preview`, body, inFolder(folder)),
  resources: (org: string, body: ResourcesRequest, folder?: string) =>
    http().post<ResourcesResponse>(`${base(org)}/resources`, body, inFolder(folder)),
  values: (org: string, body: ValuesRequest, folder?: string) =>
    http().post<ValuesResponse>(`${base(org)}/values`, body, inFolder(folder)),
};

export default downtimes;
