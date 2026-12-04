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
import { bool, jsonValue, num, refOr, rfc3339, str, strings, type MapContext } from "./shared";

const DEFAULT_FOLDER = "default";
const JSON_INDENT = 2;

/** `folder_id` for a dashboards-folder member: a reference, or nothing for the default folder. */
function dashboardFolder(ctx: MapContext, folderId: unknown) {
  const id = str(folderId);
  if (!id || id === DEFAULT_FOLDER) return undefined;
  return ctx.ref("folder", `dashboards/${id}`, "folder_id") ?? id;
}

/** The dashboard document of a GET response, which nests it under `v<version>`. */
export function dashboardDocument(row: any): unknown {
  return row?.[`v${row?.version}`] ?? row?.dashboard ?? null;
}

export function mapFolder(row: any): HclBody {
  return new HclBody()
    .attr("name", str(row.name))
    .attr("folder_type", str(row.folder_type), "dashboards")
    .attr("description", str(row.description))
    .attr("icon", str(row.icon));
}

export function mapDashboard(row: any, ctx: MapContext): HclBody {
  const doc = dashboardDocument(row);
  return new HclBody()
    .attr("folder_id", dashboardFolder(ctx, row.folder_id))
    .attr(
      "dashboard_json",
      ctx.file("dashboards", "json", `${JSON.stringify(doc, null, JSON_INDENT)}\n`),
    );
}

export function mapSavedView(row: any): HclBody {
  const data = jsonValue(row.data);
  return new HclBody()
    .attr("name", str(row.view_name))
    .attr("view_type", str(row.view_type), "logs")
    .attr(
      "data",
      data !== undefined && typeof data === "object" && data !== null
        ? jsonencode(data)
        : (str(row.data) ?? jsonencode({})),
    );
}

function reportDashboard(body: HclBody, d: any, ctx: MapContext) {
  const range = d.timerange ?? {};
  const absolute = range.type === "absolute";
  body
    .attr("dashboard_id", refOr(ctx, "dashboard", d.dashboard, "dashboard_id"))
    .attr("folder_id", dashboardFolder(ctx, d.folder))
    .attr("tabs", strings(d.tabs) ?? ["default"])
    .attr("report_type", str(d.report_type), "pdf")
    .attr("email_attachment_type", str(d.email_attachment_type), "standard")
    .attr("period", absolute ? undefined : str(range.period), "1w")
    .attr("from", absolute ? rfc3339(range.from) : undefined)
    .attr("to", absolute ? rfc3339(range.to) : undefined)
    .attr("attachment_width", num(d.attachment_dimensions?.width))
    .attr("attachment_height", num(d.attachment_dimensions?.height));
  for (const v of Array.isArray(d.variables) ? d.variables : [])
    body.block("variable", (b) =>
      b
        .attr("key", String(v.key ?? ""))
        .attr("value", String(v.value ?? ""))
        .attr("id", str(v.id)),
    );
}

export function mapReport(row: any, ctx: MapContext): HclBody {
  const freq = row.frequency ?? {};
  const type = str(freq.type);
  const body = new HclBody()
    .attr("name", str(row.name))
    .attr("folder_id", str(row.folder_id), DEFAULT_FOLDER)
    .attr("title", str(row.title))
    .attr("description", str(row.description))
    .attr("message", str(row.message))
    .attr("enabled", bool(row.enabled), true)
    .attr("image_preview", bool(row.imagePreview), false)
    .attr("start", rfc3339(row.start))
    .attr("timezone", str(row.timezone), "UTC")
    .attr("timezone_offset", num(row.timezoneOffset), 0)
    .attr(
      "emails",
      strings((Array.isArray(row.destinations) ? row.destinations : []).map((d: any) => d?.email)),
    )
    .block("frequency", (b) =>
      b
        .attr("type", type)
        .attr("interval", type === "once" || type === "cron" ? undefined : num(freq.interval), 1)
        .attr("cron", type === "cron" ? str(freq.cron) : undefined)
        .attr("align_time", bool(freq.align_time), true),
    );
  for (const d of Array.isArray(row.dashboards) ? row.dashboards : [])
    body.block("dashboard", (b) => reportDashboard(b, d, ctx));
  return body;
}
