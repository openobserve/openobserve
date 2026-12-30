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

export const SESSION_REPLAY_RESOURCES_STREAM = "_o2_sessionreplay_resources";

/** Streams the server marks is_internal that hold the customer's own data; USER_SOURCED_STREAM_NAMES in usage.rs must hold the same names. */
export const USER_SOURCED_STREAM_NAMES = [
  "_o2_dbm_server",
  "_rumdata",
  "_rumlog",
  "_sessionreplay",
  "_o2_sessionreplay_resources",
  "synthetics_results",
  "synthetics_step_results",
] as const;

export const USER_DATA_STREAM_TYPES = ["logs", "metrics", "traces", "profiles"] as const;

export type UserDataStreamType = (typeof USER_DATA_STREAM_TYPES)[number];

/** The stream-list row fields that decide whether a stream holds user data. */
export interface StreamOwnership {
  name?: string;
  stream_type?: string;
  is_internal?: boolean;
}

const USER_SOURCED_NAMES: ReadonlySet<string> = new Set(USER_SOURCED_STREAM_NAMES);

// the service graph derives traces_service_graph_* metrics from any traces, sample ones included
const DERIVED_STREAM_PREFIX = "traces_service_graph_";

const META_ORG = "_meta";

/** Mirrors INTERNAL_STREAM_NAMES in usage.rs: every stream name O2 writes itself. */
const INTERNAL_STREAM_NAMES: ReadonlySet<string> = new Set([
  "usage",
  "audit",
  "stats",
  "triggers",
  "_o2_siem_triggers",
  "_o2_siem_risk",
  "errors",
  "data_retention_usage",
  "cloud_events",
  "_agent_signals",
  "_redaction_evidence",
  "_evaluator",
  "_llm_scores",
  "_llm_experiment",
  "_anomalies",
]);

/** The other names is_system_stream in usage.rs marks internal in every org, and those only in `_meta`. */
const SYSTEM_STREAM_NAMES: ReadonlySet<string> = new Set([
  "_rumdata",
  "_rumlog",
  "_sessionreplay",
  "synthetics_results",
  "synthetics_step_results",
  "slo_slices",
]);
const META_SYSTEM_STREAM_NAMES: ReadonlySet<string> = new Set([
  "self_profiles",
  "auto_investigate_decisions",
]);

export function isUserDataStreamType(streamType: string): streamType is UserDataStreamType {
  return (USER_DATA_STREAM_TYPES as readonly string[]).includes(streamType);
}

/** Mirrors is_user_data_stream in usage.rs: the server's is_internal already depends on the org, so meta-only names stay user data elsewhere. */
export function isUserDataStream(
  stream: StreamOwnership | null | undefined,
  fallbackType = "",
): boolean {
  return (
    isUserDataStreamType(stream?.stream_type ?? fallbackType) &&
    (stream?.is_internal !== true || USER_SOURCED_NAMES.has(stream?.name ?? "")) &&
    !(stream?.name ?? "").startsWith(DERIVED_STREAM_PREFIX)
  );
}

/** Mirrors is_system_stream in usage.rs, for rows that carry a name but no is_internal flag. */
export function isSystemStreamName(org: string, name: string): boolean {
  if (name.startsWith("_o2_")) return true;
  if (INTERNAL_STREAM_NAMES.has(name))
    return name.startsWith("_") || name === "triggers" || name === "usage" || org === META_ORG;
  if (SYSTEM_STREAM_NAMES.has(name)) return true;
  return org === META_ORG && META_SYSTEM_STREAM_NAMES.has(name);
}

/** isUserDataStream for a stream known only by org, name and type, such as a resources search hit. */
export function isUserDataStreamName(org: string, name: string, streamType: string): boolean {
  return isUserDataStream({
    name,
    stream_type: streamType,
    is_internal: isSystemStreamName(org, name),
  });
}

/** The rows of a stream list that hold user data. */
export function userDataStreams<T extends StreamOwnership>(
  list: readonly T[] | undefined | null,
): T[] {
  return (list ?? []).filter((s) => isUserDataStream(s));
}

interface OrgSummaryStreams {
  num_streams?: number | null;
  num_user_streams?: number | null;
}

/** Whether an org summary reports a user data stream; a summary without num_user_streams counts every stream. */
export function summaryHasUserData(
  summary: { streams?: OrgSummaryStreams | null } | null | undefined,
): boolean {
  const streams = summary?.streams;
  return !!(streams?.num_user_streams ?? streams?.num_streams);
}
