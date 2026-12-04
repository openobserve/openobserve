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

import { HclBody, type HclValue } from "../hcl";
import { bool, num, refsOrNames, str, strings, type MapContext } from "./shared";

/** Each partition key as the provider's `{field, type, hash_buckets}`; a retired key cannot be configured. */
function partitionKeys(raw: unknown): Record<string, HclValue>[] | undefined {
  const keys = Array.isArray(raw) ? raw : [];
  const out = keys
    .filter((k: any) => k && typeof k.field === "string" && !k.disabled)
    .map((k: any) => {
      const hash = typeof k.types === "object" && k.types ? num(k.types.hash) : undefined;
      const type = hash !== undefined ? "hash" : typeof k.types === "string" ? k.types : "value";
      const entry: Record<string, HclValue> = { field: k.field };
      if (type !== "value") entry.type = type;
      if (hash !== undefined) entry.hash_buckets = hash;
      return entry;
    });
  return out.length ? out : undefined;
}

export function mapStream(row: any): HclBody {
  const s = row.settings ?? {};
  const distinct = (Array.isArray(s.distinct_value_fields) ? s.distinct_value_fields : []).map(
    (f: any) => (typeof f === "string" ? f : f?.name),
  );
  return new HclBody()
    .attr("name", str(row.name))
    .attr("stream_type", str(row.stream_type))
    .attr("data_retention", num(s.data_retention), 0)
    .attr("max_query_range", num(s.max_query_range), 0)
    .attr("flatten_level", num(s.flatten_level))
    .attr("partition_keys", partitionKeys(s.partition_keys))
    .attr("full_text_search_keys", strings(s.full_text_search_keys))
    .attr("index_fields", strings(s.index_fields))
    .attr("bloom_filter_fields", strings(s.bloom_filter_fields))
    .attr("defined_schema_fields", strings(s.defined_schema_fields))
    .attr("enable_distinct_fields", bool(s.enable_distinct_fields), false)
    .attr("distinct_value_fields", strings(distinct))
    .attr("store_original_data", bool(s.store_original_data), false)
    .attr("index_original_data", bool(s.index_original_data), false)
    .attr("index_all_values", bool(s.index_all_values), false)
    .attr("approx_partition", bool(s.approx_partition), false)
    .attr("enable_log_patterns_extraction", bool(s.enable_log_patterns_extraction), false);
}

export function mapRole(row: any): HclBody {
  const permissions = (Array.isArray(row.permissions) ? row.permissions : [])
    .filter((p: any) => typeof p?.object === "string" && typeof p?.permission === "string")
    .map((p: any) => ({ object: p.object, permission: p.permission }));
  return new HclBody()
    .attr("name", str(row.name))
    .attr("permissions", permissions)
    .attr("users", strings(row.users));
}

export function mapGroup(row: any, ctx: MapContext): HclBody {
  return new HclBody()
    .attr("name", str(row.name))
    .attr("roles", refsOrNames(ctx, "role", row.roles))
    .attr("users", strings(row.users));
}

export function mapOrgSettings(row: any): HclBody {
  const s = row?.data ?? row ?? {};
  const crossLinks = (Array.isArray(s.cross_links) ? s.cross_links : []).map((link: any) => {
    const entry: Record<string, HclValue> = {
      name: String(link.name ?? ""),
      url: String(link.url ?? ""),
    };
    const fields = strings(
      (link.fields ?? []).map((f: any) => (typeof f === "string" ? f : f?.name)),
    );
    if (fields) entry.fields = fields;
    return entry;
  });
  return new HclBody()
    .attr("scrape_interval", num(s.scrape_interval))
    .attr("trace_id_field_name", str(s.trace_id_field_name), "trace_id")
    .attr("span_id_field_name", str(s.span_id_field_name), "span_id")
    .attr("toggle_ingestion_logs", bool(s.toggle_ingestion_logs), false)
    .attr("enable_streaming_search", bool(s.enable_streaming_search), false)
    .attr("light_mode_theme_color", str(s.light_mode_theme_color))
    .attr("dark_mode_theme_color", str(s.dark_mode_theme_color))
    .attr("max_series_per_query", num(s.max_series_per_query))
    .attr("usage_stream_enabled", bool(s.usage_stream_enabled), false)
    .attr("red_insights_enabled", bool(s.red_insights_enabled), false)
    .attr("ai_rca_thread_tool_output", bool(s.ai_rca_thread_tool_output), false)
    .attr("claim_parser_function", str(s.claim_parser_function))
    .attr("cross_links", crossLinks);
}
