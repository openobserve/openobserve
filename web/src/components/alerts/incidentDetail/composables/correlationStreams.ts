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

import { queryClient } from "@/composables/query/queryClient";
import { alertRowFilter, isAlertStream } from "@/plugins/correlation/alertSignal";
import type {
  Incident,
  IncidentAlertDefinition,
  IncidentCorrelatedStreams,
} from "@/services/incidents";
import serviceStreamsApi, {
  type CorrelationResponse,
  type FieldAlias,
  type StreamInfo,
} from "@/services/service_streams";
import { streamSchemaQuery } from "@/services/stream.queries";

/** Alert streams left out of a tab because they can't carry their alert's condition. */
export interface BlockedStreams {
  logs: string[];
  traces: string[];
}

/** The answer marks itself so its readers can tell it from the server's. */
type FallbackCorrelation = CorrelationResponse & { correlation_method: "frontend-fallback" };

/** One stream searched under its alert's condition, or null when it can't carry it. */
const withAlertCondition = async (
  stream: StreamInfo,
  kind: keyof BlockedStreams,
): Promise<StreamInfo | null> => {
  const filter = await alertRowFilter(stream);
  const own = stream.filters ?? {};
  // The traces tab searches by fields only, so it carries a condition only as field values.
  const asFields = kind === "traces" && !!filter.where;
  const clash = Object.entries(filter.fields ?? {}).some(
    ([field, value]) => field in own && own[field] !== value,
  );
  if (filter.blocked || (asFields && (!filter.fields || clash))) return null;
  return {
    ...stream,
    filters: asFields ? { ...own, ...filter.fields } : own,
    alert_condition: kind === "logs" ? filter.where : undefined,
    alert_pinned: kind === "logs" ? filter.pinned : undefined,
  };
};

/** Puts each alert's condition on its own stream; one that can't carry it is left out and named. */
export const carryAlertConditions = async (
  data: IncidentCorrelatedStreams,
): Promise<{ data: IncidentCorrelatedStreams; blocked: BlockedStreams }> => {
  const blocked: BlockedStreams = { logs: [], traces: [] };
  const carry = async (streams: StreamInfo[], kind: keyof BlockedStreams) => {
    const kept: StreamInfo[] = [];
    for (const stream of streams) {
      const carried = isAlertStream(stream) ? await withAlertCondition(stream, kind) : stream;
      if (carried) kept.push(carried);
      else blocked[kind].push(stream.stream_name);
    }
    return kept;
  };
  const logStreams = await carry(data.logStreams ?? [], "logs");
  const traceStreams = await carry(data.traceStreams ?? [], "traces");
  return { data: { ...data, logStreams, traceStreams }, blocked };
};

/** The stream's field for a dimension: its semantic group's, else one whose name has every part of the id. */
const fieldForDimension = (
  dimension: string,
  groups: FieldAlias[],
  fields: Set<string>,
): { field: string; aliases: string[] } | null => {
  const group = groups.find((candidate) => candidate.id === dimension);
  const [first, ...aliases] = (group?.fields ?? []).filter((field) => fields.has(field));
  if (first) return { field: first, aliases };
  const parts = dimension.split("-").map((part) => part.toLowerCase());
  const byName = [...fields].find(
    (field) => !field.startsWith("_") && parts.every((part) => field.toLowerCase().includes(part)),
  );
  return byName ? { field: byName, aliases: [] } : null;
};

const STREAM_TYPE_LABEL: Record<string, string> = { logs: "Logs", metrics: "Metrics" };

/** When the server finds no service: the first alert's own stream, filtered by the incident's dimensions. */
export const fallbackCorrelation = async (
  org: string,
  incident: Incident,
  firstAlert: IncidentAlertDefinition | undefined,
  force: boolean,
): Promise<IncidentCorrelatedStreams | null> => {
  if (!firstAlert) return null;
  const dimensions = incident.group_values ?? {};
  const streamType = firstAlert.stream_type || "logs";
  const streamName = firstAlert.stream_name || "default";
  try {
    const options = streamSchemaQuery(org, streamName, streamType);
    // Retry is the user asking again, so a field added since the last read must show up.
    if (force) {
      await queryClient.invalidateQueries({
        queryKey: options.queryKey,
        exact: true,
        refetchType: "none",
      });
    }
    const schema = await queryClient.fetchQuery(options);
    // The user-defined schema, when the stream has one, is the set of fields the logs page shows.
    const columns: { name: string }[] = schema.uds_schema?.length
      ? schema.uds_schema
      : schema.schema || schema.fields || [];
    const fields = new Set(columns.map((column) => column.name));
    const { data: groups } = await serviceStreamsApi.getSemanticGroups(org);

    const filters: Record<string, string> = {};
    const filterAliases: Record<string, string[]> = {};
    for (const [dimension, value] of Object.entries(dimensions)) {
      const match = fieldForDimension(dimension, groups, fields);
      if (!match) continue;
      filters[match.field] = value;
      if (match.aliases.length) filterAliases[match.field] = match.aliases;
    }
    if (Object.keys(filters).length === 0) return null;

    const stream: StreamInfo = {
      stream_name: streamName,
      stream_type: STREAM_TYPE_LABEL[streamType] ?? "Traces",
      filters,
      filter_aliases: filterAliases,
    };
    const only = (type: string) => (streamType === type ? [stream] : []);
    const correlationData: FallbackCorrelation = {
      service_name: `dimension-match-${dimensions.service || "unknown"}`,
      matched_dimensions: dimensions,
      additional_dimensions: {},
      related_streams: {
        logs: only("logs"),
        metrics: only("metrics"),
        traces: only("traces"),
        profiles: [],
      },
      correlation_method: "frontend-fallback",
    };
    return {
      serviceName: correlationData.service_name,
      // The synthetic name above is internal; titles show the service's own.
      displayServiceName: incident.group_values_display?.service || dimensions.service || undefined,
      matchedDimensions: dimensions,
      additionalDimensions: {},
      logStreams: only("logs"),
      metricStreams: only("metrics"),
      traceStreams: only("traces"),
      correlationData,
    };
  } catch (error) {
    // The tabs then say that nothing correlated was found.
    console.error("Failed to build the fallback correlation:", error);
    return null;
  }
};
