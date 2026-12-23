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

import { orgKey } from "@/composables/query/keys";

export const telemetryAdvisorKeys = {
  all: (org: string) => orgKey(org, "telemetryAdvisor"),
  config: (org: string) => orgKey(org, "telemetryAdvisor", "config"),
  /** Everything a run or an ignore changes: every read but the config. */
  results: (org: string) => orgKey(org, "telemetryAdvisor", "results"),
  summary: (org: string) => orgKey(org, "telemetryAdvisor", "results", "summary"),
  findings: (org: string, params: Record<string, unknown>) =>
    orgKey(org, "telemetryAdvisor", "results", "findings", params),
  streams: (org: string, params: Record<string, unknown>) =>
    orgKey(org, "telemetryAdvisor", "results", "streams", params),
  stream: (org: string, type: string, stream: string) =>
    orgKey(org, "telemetryAdvisor", "results", "stream", type, stream),
  usage: (org: string, type: string, stream: string) =>
    orgKey(org, "telemetryAdvisor", "results", "stream", type, stream, "usage"),
  fields: (org: string, type: string, stream: string, params: Record<string, unknown>) =>
    orgKey(org, "telemetryAdvisor", "results", "stream", type, stream, "fields", params),
  valueFields: (org: string, type: string, stream: string) =>
    orgKey(org, "telemetryAdvisor", "results", "stream", type, stream, "valueFields"),
  patterns: (org: string, stream: string) =>
    orgKey(org, "telemetryAdvisor", "results", "stream", "logs", stream, "patterns"),
  labelMerge: (org: string, stream: string, labels: string[]) =>
    orgKey(org, "telemetryAdvisor", "results", "stream", "metrics", stream, "labelMerge", labels),
  ignores: (org: string) => orgKey(org, "telemetryAdvisor", "results", "ignores"),
  rules: (org: string) => orgKey(org, "telemetryAdvisor", "results", "rules"),
  rulePreview: (org: string, body: Record<string, unknown>) =>
    orgKey(org, "telemetryAdvisor", "results", "rules", "preview", body),
  fleetTargets: (org: string, params: Record<string, unknown>) =>
    orgKey(org, "telemetryAdvisor", "results", "rules", "fleetTargets", params),
  fleetDiff: (org: string, body: Record<string, unknown>) =>
    orgKey(org, "telemetryAdvisor", "results", "rules", "fleetDiff", body),
  ruleEffect: (org: string, id: string) =>
    orgKey(org, "telemetryAdvisor", "results", "rules", "effect", id),
};
