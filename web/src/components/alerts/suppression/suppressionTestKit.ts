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

// Fixtures shared by the "Suppress When" specs.

import type { SuppressionFunction, SuppressionRecord } from "@/ts/interfaces/alert";
import type { SuppressionAlertRow } from "./suppressionEditor";

export const CATALOG: SuppressionFunction[] = [
  {
    name: "alert_firing",
    label: "Alert is firing",
    negated_label: "Alert is not firing",
    description: "True while the picked alert's last run fired or failed to notify.",
    args: [{ name: "alert_id", label: "Alert", type: "alert_id", required: true }],
  },
  {
    name: "any_alert_firing_in_folder",
    label: "Any alert in a folder is firing",
    description: "True while at least one scheduled alert in the folder is firing.",
    args: [{ name: "folder_id", label: "Folder", type: "folder_id", required: true }],
  },
  {
    name: "label_equals",
    label: "Label equals",
    args: [
      { name: "label", label: "Label", type: "string", required: true },
      { name: "limit", label: "Limit", type: "number", required: false },
      { name: "strict", label: "Strict", type: "bool", required: false },
    ],
  },
];

export const ALERTS: SuppressionAlertRow[] = [
  {
    alert_id: "self",
    name: "checkout_api_down",
    folder_id: "platform",
    folder_name: "platform",
    alert_type: "scheduled",
    is_real_time: false,
    last_outcome: "firing",
  },
  {
    alert_id: "a1",
    name: "upstream_down",
    folder_id: "platform",
    folder_name: "platform",
    alert_type: "scheduled",
    is_real_time: false,
    last_outcome: "firing",
  },
  {
    alert_id: "a2",
    name: "upstream_latency_high",
    folder_id: "platform",
    folder_name: "platform",
    alert_type: "scheduled",
    is_real_time: false,
    last_outcome: "normal",
  },
  {
    alert_id: "rt",
    name: "checkout_ws_errors",
    folder_id: "checkout",
    folder_name: "checkout",
    alert_type: "realtime",
    is_real_time: true,
  },
  {
    alert_id: "c1",
    name: "combined",
    folder_id: "platform",
    folder_name: "platform",
    alert_type: "composite",
    is_real_time: false,
  },
];

export const FOLDERS = [
  { folderId: "default", name: "default" },
  { folderId: "platform", name: "platform" },
];

export const TEST_RECORD: SuppressionRecord = {
  conditions: [
    {
      fn: "alert_firing",
      args: { alert_id: "a1" },
      negate: false,
      label: "upstream_down",
      result: false,
      last_outcome: "normal",
      last_run_at: 1_765_968_600_000_000,
    },
  ],
  query: { ran: true, rows: "2+" },
  combine: "or",
  match: "any",
  verdict: true,
};

export const HISTORY_RECORD: SuppressionRecord = {
  summary: "upstream_down firing",
  conditions: [
    {
      fn: "alert_firing",
      args: { alert_id: "a1" },
      negate: false,
      label: "upstream_down",
      result: true,
    },
  ],
  query: { ran: false, rows: null },
  combine: "or",
  match: "any",
  verdict: true,
};
