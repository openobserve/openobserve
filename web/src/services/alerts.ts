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
import { refreshOrgSummarySoon } from "./orgSummaryRefresh";
import analytics from "./product_analytics";
import type {
  AckAlertRequest,
  AckAlertResponse,
  AlertAcksResponse,
  AlertActionError,
  CompositeAlertValidationRequest,
  CompositeAlertValidationResponse,
  CompositeAlertReferenceResponse,
  CompositeTimelineResponse,
  ExtendAlertMuteRequest,
  ExtendAlertMuteResponse,
  MuteAlertRequest,
  MuteAlertResponse,
  UnackAlertRequest,
  UnackAlertResponse,
} from "@/ts/interfaces/alert";
import type {
  EvaluateAlertRequest,
  EvaluateAlertResponse,
} from "@/utils/alerts/alertEvaluate.types";

const alertPath = (org: string, alertId: string) =>
  `/api/v2/${org}/alerts/${encodeURIComponent(alertId)}`;

// The route permission check reads the alert folder from `?folder=`.
const inFolder = (folder?: string) => (folder ? { params: { folder } } : {});

// A cancel at a stale version is a 409 `version_changed` that ends nothing.
const atVersion = (folder?: string, version?: number): AxiosRequestConfig =>
  version === undefined ? inFolder(folder) : { params: { ...(folder ? { folder } : {}), version } };

const ALERT_ACTION_CODES = new Set<string>([
  "ack_refused",
  "mute_refused",
  "not_firing",
  "firing_changed",
  "downtime_cap",
  "already_muted",
  "version_changed",
  "not_a_quick_mute",
]);

const alerts = {
  list: (
    page_num: number,
    page_size: number,
    sort_by: string,
    desc: boolean,
    name: string,
    org_identifier: string,
  ) => {
    return http().get(
      `/api/${org_identifier}/alerts?page_num=${page_num}&page_size=${page_size}&sort_by=${sort_by}&desc=${desc}&name=${name}`,
    );
  },
  listByFolderId: (
    page_num: number,
    page_size: number,
    sort_by: string,
    desc: boolean,
    name: string,
    org_identifier: string,
    folder_id?: string,
    query?: string,
    alert_type?: string,
    include_dependencies?: boolean,
    options?: { silentForbidden?: boolean },
  ) => {
    let url = `/api/v2/${org_identifier}/alerts?sort_by=${sort_by}&desc=${desc}&name=${name}`;
    if (folder_id) {
      url += `&folder=${folder_id}`;
    }
    if (query) {
      url += `&alert_name_substring=${encodeURIComponent(query)}`;
    }
    if (alert_type) {
      url += `&alert_type=${alert_type}`;
    }
    // Opt in to the destinations/template fields (dependency view only) — the
    // backend keeps them off the default list response otherwise.
    if (include_dependencies) {
      url += `&include_dependencies=true`;
    }
    return options ? http().get(url, options) : http().get(url);
  },
  /** Every folder's alerts carrying all the given tags; the backend ANDs them. */
  listByTags: (org_identifier: string, tags: string[]) =>
    http().get(`/api/v2/${org_identifier}/alerts`, { params: { tags: tags.join(",") } }),
  create: (org_identifier: string, stream_name: string, stream_type: string, data: any) => {
    return http()
      .post(`/api/${org_identifier}/${stream_name}/alerts?type=${stream_type}`, data)
      .then((res) => {
        analytics.track("alert_created");
        refreshOrgSummarySoon(org_identifier);
        return res;
      });
  },
  update: (org_identifier: string, stream_name: string, stream_type: string, data: any) => {
    return http().put(
      `/api/${org_identifier}/${stream_name}/alerts/${encodeURIComponent(
        data.name,
      )}?type=${stream_type}`,
      data,
    );
  },
  get_with_name: (org_identifier: string, stream_name: string, alert_name: string) => {
    return http().get(
      `/api/${org_identifier}/${stream_name}/alerts/${encodeURIComponent(alert_name)}`,
    );
  },
  delete: (org_identifier: string, stream_name: string, alert_name: string, type: string) => {
    let url = `/api/${org_identifier}/${stream_name}/alerts/${encodeURIComponent(alert_name)}`;
    if (type != "") {
      url += "?type=" + type;
    }
    return http().delete(url);
  },
  toggleState: (
    org_identifier: string,
    stream_name: string,
    alert_name: string,
    enable: boolean,
    stream_type: string,
  ) => {
    const url = `/api/${org_identifier}/${stream_name}/alerts/${encodeURIComponent(
      alert_name,
    )}/enable?value=${enable}&type=${stream_type}`;
    return http().put(url);
  },

  preview: (
    org_identifier: string,
    stream_name: string,
    alert_name: string,
    stream_type: string,
  ) => {
    const url = `/api/${org_identifier}/${stream_name}/alerts/${encodeURIComponent(
      alert_name,
    )}/preview?type=${stream_type}`;
    return http().get(url);
  },
  create_by_alert_id: (
    org_identifier: string,
    data: any,
    folder_id?: any,
    options?: AxiosRequestConfig,
  ) => {
    let url = `/api/v2/${org_identifier}/alerts`;
    if (folder_id) {
      url += `?folder=${folder_id}`;
    }
    return (options ? http().post(url, data, options) : http().post(url, data)).then((res) => {
      analytics.track("alert_created");
      refreshOrgSummarySoon(org_identifier);
      return res;
    });
  },
  /** With `version` (the editor's `If-Match`), the save fails with 409 once someone else saved. */
  update_by_alert_id: (
    org_identifier: string,
    data: any,
    folder_id?: any,
    version?: string | null,
  ) => {
    let url = `/api/v2/${org_identifier}/alerts/${data.id}`;
    if (folder_id) {
      url += `?folder=${folder_id}`;
    }
    if (data.alert_type === "composite") {
      const { id: _id, ...body } = data;
      return http()
        .put(url, body)
        .then((res) => {
          analytics.track("alert_updated");
          return res;
        });
    }
    const request = version
      ? http().put(url, data, { headers: { "If-Match": version } })
      : http().put(url, data);
    return request.then((res) => {
      analytics.track("alert_updated");
      return res;
    });
  },
  delete_by_alert_id: (
    org_identifier: string,
    alert_id: string,
    folder_id?: any,
    options?: { silentForbidden?: boolean },
  ) => {
    let url = `/api/v2/${org_identifier}/alerts/${alert_id}`;
    if (folder_id) {
      url += `?folder=${folder_id}`;
    }
    return (options ? http().delete(url, options) : http().delete(url)).then((res) => {
      analytics.track("alert_deleted", { count: 1 });
      return res;
    });
  },
  toggle_state_by_alert_id: (
    org_identifier: string,
    alert_id: string,
    enable: boolean,
    folder_id?: any,
  ) => {
    let url = `/api/v2/${org_identifier}/alerts/${alert_id}/enable?value=${enable}`;
    if (folder_id) {
      url += `&folder=${folder_id}`;
    }
    return http()
      .patch(url)
      .then((res) => {
        analytics.track(enable ? "alert_enabled" : "alert_disabled", { count: 1 });
        return res;
      });
  },
  bulkToggleState: (org_identifier: string, enable: boolean, data: any, folder_id?: string) => {
    let url = `/api/v2/${org_identifier}/alerts/bulk/enable?value=${enable}`;
    if (folder_id) {
      url += `&folder=${folder_id}`;
    }
    return http()
      .post(url, data)
      .then((res) => {
        const count = res.data?.successful?.length ?? 0;
        if (count > 0) analytics.track(enable ? "alert_enabled" : "alert_disabled", { count });
        return res;
      });
  },
  bulkDelete: (org_identifier: string, data: any, folder_id?: string) => {
    let url = `/api/v2/${org_identifier}/alerts/bulk`;
    if (folder_id) {
      url += `?folder=${folder_id}`;
    }
    return http()
      .delete(url, { data, silentAuthzUnavailable: true })
      .then((res) => {
        const count = res.data?.successful?.length ?? 0;
        if (count > 0) analytics.track("alert_deleted", { count });
        return res;
      });
  },
  /** Every alert attached to one SLO (Feature 5). Filters on the indexed
   *  `slo_id` column server-side, and unlike the burn-pair lookup it includes
   *  DISABLED alerts — the SLO page must show them so they can be re-enabled.
   *
   *  `alert_type=slo` is not redundant with `slo_id`. Omitted, the filter
   *  defaults to `all`, and on enterprise builds `list_alerts` then APPENDS
   *  every anomaly-detection config in the org to the response — those rows are
   *  merged in after the SQL WHERE clause and so never saw the `slo_id`
   *  predicate at all. Callers use this list to say how many alerts an SLO
   *  delete destroys, and to show what is attached to an SLO; both would be
   *  wrong. `AlertTypeFilter::Slo` is a real SQL predicate
   *  (`SloId.is_not_null()`), and it also excludes the anomaly merge, which
   *  only runs for `all` and `anomaly_detection`. */
  list_by_slo: (org_identifier: string, slo_id: string) => {
    return http().get(
      `/api/v2/${org_identifier}/alerts?slo_id=${encodeURIComponent(slo_id)}&alert_type=slo`,
    );
  },
  get_by_alert_id: (
    org_identifier: string,
    alert_id: string,
    folder_id?: any,
    options?: { silentForbidden?: boolean },
  ) => {
    // A teardown-time watcher can reach here with no id; that must not become
    // a GET /alerts/undefined on the wire.
    if (!alert_id) return Promise.reject(new Error("alert_id is required"));
    let url = `/api/v2/${org_identifier}/alerts/${alert_id}`;
    if (folder_id) {
      url += `?folder=${folder_id}`;
    }
    return options ? http().get(url, options) : http().get(url);
  },
  validateComposite: (
    org_identifier: string,
    data: CompositeAlertValidationRequest,
  ): Promise<{ data: CompositeAlertValidationResponse }> => {
    return http().post<CompositeAlertValidationResponse>(
      `/api/v2/${org_identifier}/alerts/composites/validate`,
      data,
    );
  },
  getCompositeReferences: (
    org_identifier: string,
    alert_id: string,
  ): Promise<{ data: CompositeAlertReferenceResponse }> => {
    return http().get<CompositeAlertReferenceResponse>(
      `/api/v2/${org_identifier}/alerts/${encodeURIComponent(alert_id)}/composite-references`,
    );
  },
  getCompositeTimeline: (
    org_identifier: string,
    alert_id: string,
    from: number,
    to: number,
  ): Promise<{ data: CompositeTimelineResponse }> => {
    return http().get<CompositeTimelineResponse>(
      `/api/v2/${org_identifier}/alerts/${encodeURIComponent(alert_id)}/composite-timeline`,
      { params: { from, to } },
    );
  },
  //this endpoint is not used as we are using the common service to move the alerts across folders
  move_to_another_folder: (org_identifier: string, data: any, folder_id?: any) => {
    let url = `/api/v2/${org_identifier}/alerts/move`;
    if (folder_id) {
      url += `?folder=${folder_id}`;
    }
    return http().patch(url, data);
  },
  getHistory: (org_identifier: string, query: any) => {
    const params = new URLSearchParams();
    if (query.anomaly_id) params.append("anomaly_id", query.anomaly_id);
    if (query.alert_id) params.append("alert_id", query.alert_id);
    if (query.alert_ids) params.append("alert_ids", query.alert_ids);
    if (query.outcome) params.append("outcome", query.outcome);
    if (query.siem) params.append("siem", "true");
    if (query.downtime_id) params.append("downtime_id", query.downtime_id);
    if (query.status) params.append("status", query.status);
    if (query.start_time) params.append("start_time", query.start_time);
    if (query.end_time) params.append("end_time", query.end_time);
    params.append("from", query.from || "0");
    params.append("size", query.size || "100");
    if (query.sort_by) params.append("sort_by", query.sort_by);
    if (query.sort_order) params.append("sort_order", query.sort_order);
    return http().get(`/api/v2/${org_identifier}/alerts/history?${params}`);
  },
  /** Evaluation counts per time bucket, alert and outcome (`interval` in seconds). */
  getHistorySummary: (
    org_identifier: string,
    query: AlertHistorySummaryQuery,
    signal?: AbortSignal,
  ) => {
    const params = new URLSearchParams({
      start_time: String(query.start_time),
      end_time: String(query.end_time),
    });
    if (query.interval) params.append("interval", String(query.interval));
    if (query.alert_ids) params.append("alert_ids", query.alert_ids);
    if (query.siem) params.append("siem", "true");
    return http().get(`/api/v2/${org_identifier}/alerts/history/summary?${params}`, { signal });
  },
  // Semantic field groups management
  getSemanticGroups: (org_identifier: string) => {
    return http().get(`/api/${org_identifier}/alerts/deduplication/semantic-groups`);
  },
  previewSemanticGroupsDiff: (org_identifier: string, groups: any[]) => {
    return http().post(
      `/api/${org_identifier}/alerts/deduplication/semantic-groups/preview-diff`,
      groups,
    );
  },
  saveSemanticGroups: (org_identifier: string, groups: any[]) => {
    return http().put(`/api/${org_identifier}/alerts/deduplication/semantic-groups`, groups);
  },
  trigger_alert: (org_identifier: string, alert_id: string, folder_id?: string) => {
    let url = `/api/v2/${org_identifier}/alerts/${alert_id}/trigger`;
    if (folder_id) {
      url += `?folder=${folder_id}`;
    }
    return http()
      .patch(url)
      .then((res) => {
        analytics.track("alert_manually_triggered");
        return res;
      });
  },
  // Dry run of an unsaved alert: the server searches as the caller, writes and sends nothing.
  // The Test it panel says what a 403 refused, so the access boundary stays out of it.
  // `track: false` for dry runs the UI starts by itself, so the event counts only user-pressed tests.
  evaluate: (
    org: string,
    body: EvaluateAlertRequest,
    folder?: string,
    signal?: AbortSignal,
    { track = true }: { track?: boolean } = {},
  ) =>
    http()
      .post<EvaluateAlertResponse>(`/api/v2/${encodeURIComponent(org)}/alerts/evaluate`, body, {
        ...inFolder(folder),
        signal,
        silentForbidden: true,
      })
      .then((res) => {
        if (track) analytics.track("alert_test_run_completed");
        return res;
      }),
  generate_sql: (org_identifier: string, data: any) => {
    return http().post(`/api/v2/${org_identifier}/alerts/generate_sql`, data);
  },
  // POST /api/v2/{org}/alerts/{id}/clone — clones regular alert or anomaly config
  clone_by_id: (
    org_identifier: string,
    alert_id: string,
    data: { name?: string; folder_id?: string; stream_type?: string; stream_name?: string },
    folder_id?: any,
  ) => {
    let url = `/api/v2/${org_identifier}/alerts/${alert_id}/clone`;
    if (folder_id) {
      url += `?folder=${folder_id}`;
    }
    return http()
      .post(url, data)
      .then((res) => {
        analytics.track("alert_created");
        refreshOrgSummarySoon(org_identifier);
        return res;
      });
  },
  // POST /api/v2/{org}/alerts/{id}/export — returns config with runtime fields stripped
  export_by_id: (org_identifier: string, alert_id: string) => {
    return http().post(`/api/v2/${org_identifier}/alerts/${alert_id}/export`);
  },
  // PATCH /api/v2/{org}/alerts/{id}/retrain — triggers model retrain (anomaly configs only)
  retrain_by_id: (org_identifier: string, alert_id: string) => {
    return http()
      .patch(`/api/v2/${org_identifier}/alerts/${alert_id}/retrain`)
      .then((res) => {
        analytics.track("anomaly_detection_training_started");
        return res;
      });
  },
  // GET /api/v2/{org}/alerts/{id}/groups — per-group states of a multi-alert,
  // most severe first, plus the PRE-cap counts the "N of M firing" chip needs.
  // Empty list for alerts that have not opted in to per-group evaluation.
  list_groups: (org_identifier: string, alert_id: string) => {
    return http().get(`/api/v2/${org_identifier}/alerts/${alert_id}/groups`);
  },
  // GET /api/v2/{org}/alerts/{id}/groups/transitions — per-group level history
  // (M-8). Reads the durable transitions table, not the triggers stream, so
  // history survives a group being reaped. Omit group_key for every group.
  list_group_transitions: (
    org_identifier: string,
    alert_id: string,
    group_key?: string,
    limit = 100,
    start_time?: number,
    end_time?: number,
  ) => {
    const params = new URLSearchParams();
    if (group_key) params.append("group_key", group_key);
    params.append("limit", String(limit));
    if (start_time !== undefined) params.append("start_time", String(start_time));
    if (end_time !== undefined) params.append("end_time", String(end_time));
    return http().get(
      `/api/v2/${org_identifier}/alerts/${alert_id}/groups/transitions?${params.toString()}`,
    );
  },
  ackAlert: (org: string, alertId: string, body: AckAlertRequest, folder?: string) =>
    http().post<AckAlertResponse>(`${alertPath(org, alertId)}/ack`, body, inFolder(folder)),
  unackAlert: (org: string, alertId: string, body: UnackAlertRequest, folder?: string) =>
    http().post<UnackAlertResponse>(`${alertPath(org, alertId)}/unack`, body, inFolder(folder)),
  listAlertAcks: (org: string, alertId: string, folder?: string) =>
    http().get<AlertAcksResponse>(`${alertPath(org, alertId)}/acks`, inFolder(folder)),
  muteAlert: (org: string, alertId: string, body: MuteAlertRequest, folder?: string) =>
    http().post<MuteAlertResponse>(`${alertPath(org, alertId)}/mute`, body, inFolder(folder)),
  extendAlertMute: (
    org: string,
    alertId: string,
    downtimeId: string,
    body: ExtendAlertMuteRequest,
    folder?: string,
  ) =>
    http().post<ExtendAlertMuteResponse>(
      `${alertPath(org, alertId)}/mute/${encodeURIComponent(downtimeId)}/extend`,
      body,
      inFolder(folder),
    ),
  cancelAlertMute: (
    org: string,
    alertId: string,
    downtimeId: string,
    folder?: string,
    version?: number,
  ) =>
    http().post(
      `${alertPath(org, alertId)}/mute/${encodeURIComponent(downtimeId)}/cancel`,
      undefined,
      atVersion(folder, version),
    ),
};

export default alerts;

/** The typed 403/409 body of an ack or mute call, or null for any other failure. */
export function alertActionErrorOf(error: unknown): AlertActionError | null {
  const response = (error as { response?: { status?: number; data?: unknown } } | null)?.response;
  if (response?.status !== 403 && response?.status !== 409) return null;
  const code = (response.data as { code?: unknown } | null)?.code;
  return typeof code === "string" && ALERT_ACTION_CODES.has(code)
    ? (response.data as AlertActionError)
    : null;
}

/** Evaluation counts per bucket; times in microseconds, `interval` in seconds. */
export interface AlertHistorySummaryQuery {
  start_time: number;
  end_time: number;
  interval?: number;
  alert_ids?: string;
  siem?: boolean;
}

export interface AlertHistoryQuery {
  // string | number because the callers build these differently and the wrapper
  // must not change what any of them sends.
  start_time: string | number;
  end_time: string | number;
  from: string | number;
  size: string | number;
  alert_id?: string;
  downtime_id?: string;
  status?: string;
  sort_by?: string;
  sort_order?: string;
  [extra: string]: unknown;
}
