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

import { HclBody, jsonencode } from "../hcl";
import { destinationUrl } from "./alerting";
import { bool, jsonValue, num, refOr, str, stringMap, type MapContext } from "./shared";

const JS_TRANS_TYPE = 1;
const V2_CONDITIONS = 2;

export function mapFunction(row: any, ctx: MapContext): HclBody {
  const js = Number(row.transType) === JS_TRANS_TYPE;
  return new HclBody()
    .attr("name", str(row.name))
    .attr("language", js ? "js" : "vrl", "vrl")
    .attr("params", str(row.params), "row")
    .attr("function", ctx.file("functions", js ? "js" : "vrl", String(row.function ?? "")));
}

/** A condition node's document as the provider writes it: v2 is wrapped back into `{version, conditions}`. */
export function nodeConditions(data: any): unknown {
  const conditions = jsonValue(data?.conditions);
  if (conditions === undefined || conditions === null) return undefined;
  return Number(data?.version) === V2_CONDITIONS
    ? { version: V2_CONDITIONS, conditions }
    : conditions;
}

function pipelineNode(body: HclBody, node: any, ctx: MapContext) {
  const data = node.data ?? {};
  const type = str(data.node_type);
  const conditions = type === "condition" ? nodeConditions(data) : undefined;
  body
    .attr("id", str(node.id))
    .attr("type", type)
    .attr("io_type", str(node.io_type))
    .attr("position_x", num(node.position?.x))
    .attr("position_y", num(node.position?.y));
  if (type === "stream")
    body.attr("stream_name", str(data.stream_name)).attr("stream_type", str(data.stream_type));
  if (type === "function")
    body
      .attr("function_name", refOr(ctx, "function", data.name, "name"))
      .attr("after_flatten", bool(data.after_flatten), true);
  if (type === "remote_stream")
    body.attr(
      "destination_name",
      refOr(ctx, "pipeline_destination", data.destination_name, "name"),
    );
  if (conditions !== undefined) body.attr("conditions", jsonencode(conditions));
}

export function mapPipeline(row: any, ctx: MapContext): HclBody {
  const body = new HclBody()
    .attr("name", str(row.name))
    .attr("description", str(row.description))
    .attr("enabled", bool(row.enabled))
    .attr("stream_name", str(row.source?.stream_name))
    .attr("stream_type", str(row.source?.stream_type));
  for (const node of Array.isArray(row.nodes) ? row.nodes : [])
    body.block("node", (b) => pipelineNode(b, node, ctx));
  for (const edge of Array.isArray(row.edges) ? row.edges : [])
    body.block("edge", (b) => b.attr("from", str(edge.source)).attr("to", str(edge.target)));
  return body;
}

/** `output_format` and its one setting: a plain string, or `{esbulk: {index}}` / `{stringseparated: {separator}}`. */
function outputFormat(raw: unknown): { format?: string; index?: string; separator?: string } {
  if (typeof raw === "string") return { format: raw };
  if (!raw || typeof raw !== "object") return {};
  const [format, setting] = Object.entries(raw)[0] ?? [];
  return {
    format,
    index: typeof (setting as any)?.index === "string" ? (setting as any).index : undefined,
    separator:
      typeof (setting as any)?.separator === "string" ? (setting as any).separator : undefined,
  };
}

export function mapPipelineDestination(row: any, ctx: MapContext): HclBody {
  const out = outputFormat(row.output_format);
  const body = new HclBody()
    .attr("name", str(row.name))
    .attr("url", destinationUrl(ctx, row.url))
    .attr("method", str(row.method))
    .attr("skip_tls_verify", bool(row.skip_tls_verify), false)
    .attr("destination_type", str(row.destination_type_name))
    .attr("output_format", out.format, "json");
  // An empty index or separator is a valid setting, so these two are written even when empty.
  return body
    .keep("output_format_index", out.index)
    .keep("output_format_separator", out.separator)
    .attr(
      "headers",
      stringMap(row.headers) &&
        ctx.secret("headers", `HTTP headers of destination ${ctx.name}`, "map(string)"),
    )
    .attr("metadata", stringMap(row.metadata));
}

export function mapRegexPattern(row: any): HclBody {
  return new HclBody()
    .attr("name", str(row.name))
    .attr("pattern", str(row.pattern))
    .attr("description", str(row.description));
}
