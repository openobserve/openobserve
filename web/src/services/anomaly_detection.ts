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

import http from "./http";
import { shareInFlight } from "@/utils/forbiddenReads";
import analytics from "./product_analytics";
import type { AnomalyExploreQuery } from "@/types/anomalyExplore";

const anomaly_detection = {
  list: (org_identifier: string) => {
    const key = `${org_identifier}/anomaly_detection`;
    return shareInFlight(key, () =>
      http().get(`/api/${org_identifier}/anomaly_detection`, { rememberForbidden: key }),
    );
  },

  getConfig: (org_identifier: string, anomaly_id: string) => {
    return http().get(`/api/${org_identifier}/anomaly_detection/${anomaly_id}`);
  },

  // GET /api/v2/{org}/alerts/{id} — falls back to anomaly table when ID not in alerts
  get: (org_identifier: string, anomaly_id: string) => {
    return http().get(`/api/v2/${org_identifier}/alerts/${anomaly_id}`);
  },

  // POST /api/v2/{org}/alerts — delegates to anomaly config creation when alert_type is "anomaly_detection"
  // The folder travels as ?folder=: it is what the permission gate authorizes,
  // so the body copy alone would create the config in the default folder.
  create: (org_identifier: string, data: object, folder_id?: string) => {
    let url = `/api/v2/${org_identifier}/alerts`;
    if (folder_id) {
      url += `?folder=${encodeURIComponent(folder_id)}`;
    }
    return http()
      .post(url, data)
      .then((res) => {
        analytics.track("alert_created");
        return res;
      });
  },

  // PUT /api/v2/{org}/alerts/{id} — delegates to anomaly config update when alert_type is "anomaly_detection"
  update: (org_identifier: string, anomaly_id: string, data: object) => {
    return http()
      .put(`/api/v2/${org_identifier}/alerts/${anomaly_id}`, data)
      .then((res) => {
        analytics.track("alert_updated");
        return res;
      });
  },

  // DELETE /api/v2/{org}/alerts/{id} — falls back to anomaly config delete when ID not in alerts
  delete: (org_identifier: string, anomaly_id: string) => {
    return http().delete(`/api/v2/${org_identifier}/alerts/${anomaly_id}`);
  },

  // Pause (enabled=false) or Resume (enabled=true) via unified alerts update endpoint
  toggleEnabled: (org_identifier: string, anomaly_id: string, enabled: boolean) => {
    return http().put(`/api/v2/${org_identifier}/alerts/${anomaly_id}`, {
      alert_type: "anomaly_detection",
      anomaly_config: { enabled },
    });
  },

  triggerTraining: (org_identifier: string, anomaly_id: string) => {
    return http()
      .post(`/api/${org_identifier}/anomaly_detection/${anomaly_id}/train`, {})
      .then((res) => {
        analytics.track("anomaly_detection_training_started");
        return res;
      });
  },

  cancelTraining: (org_identifier: string, anomaly_id: string) => {
    return http().delete(`/api/${org_identifier}/anomaly_detection/${anomaly_id}/train`);
  },

  triggerDetection: (org_identifier: string, anomaly_id: string) => {
    return http().post(`/api/${org_identifier}/anomaly_detection/${anomaly_id}/detect`, {});
  },

  getHistory: (org_identifier: string, anomaly_id: string, limit: number = 100) => {
    return http().get(
      `/api/${org_identifier}/anomaly_detection/${anomaly_id}/history?limit=${limit}`,
    );
  },

  /** State, summary and data link of a detector; one bucket as start and end with pad 0 links that bucket only. */
  explore: (
    org_identifier: string,
    anomaly_id: string,
    query: AnomalyExploreQuery = {},
    options: { silentForbidden?: boolean } = {},
  ) => {
    return http().get(`/api/${org_identifier}/anomaly_detection/${anomaly_id}/explore`, {
      params: query,
      ...options,
    });
  },

  // Bulk endpoint — returns history for ALL configs in one request
  getAllHistory: (org_identifier: string, limit: number = 20) => {
    return http().get(`/api/${org_identifier}/anomaly_detection/history?limit=${limit}`);
  },
};

export default anomaly_detection;
