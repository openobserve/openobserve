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

import { HclBody, HclExpr, HclTemplate, hclString, jsonencode } from "../hcl";
import {
  bool,
  jsonValue,
  num,
  refOr,
  refsOrNames,
  rfc3339,
  str,
  stringMap,
  strings,
  textValue,
  type MapContext,
} from "./shared";

const DEFAULT_FOLDER = "default";
// The wire spells two operators in snake case; the provider, like alertTerraform.ts, wants PascalCase.
const OPERATORS: Record<string, string> = { contains: "Contains", not_contains: "NotContains" };
const DOWNTIME_EVENTS = ["started", "ending_soon", "ended", "cancelled", "extended"] as const;
// A credential field holding a literal value rather than a `{placeholder}`.
const LITERAL_KEY_FIELD =
  /("(routing_key|integration_key|service_key|api_key|apikey|api_token|token|password|secret)"\s*:\s*")((?![{$])(?:[^"\\]|\\.)+)"/gi;
// Endpoints whose path carries no credential: the key travels in the payload instead.
const TOKEN_FREE_URLS = new Set(["https://events.pagerduty.com/v2/enqueue"]);

/** `folder_id` for an object in an alerts folder: a folder reference, or nothing for the default folder. */
export function alertFolder(ctx: MapContext, folderId: unknown): HclExpr | string | undefined {
  const id = str(folderId);
  if (!id || id === DEFAULT_FOLDER) return undefined;
  return ctx.ref("folder", `alerts/${id}`, "folder_id") ?? id;
}

// Schemes the URL parser treats as special: it reads `https:/u:p@host` as `https://u:p@host`.
const SPECIAL_SCHEMES = new Set(["http:", "https:", "ws:", "wss:", "ftp:"]);

/** True for a URL with userinfo or a query string, the two places a credential sits in any URL. */
export function urlHasCredential(url: string): boolean {
  // The text check runs on every value: `user:pw@host:22`, `https:/u:p@host` and `{{HOST}}` targets parse oddly.
  const authority = url.replace(/^[A-Za-z][A-Za-z0-9+.-]*:[\\/]*/, "").split(/[/\\?#]/)[0];
  if (url.includes("?") || authority.includes("@")) return true;
  if (url.includes("{")) return false;
  try {
    const parsed = new URL(url);
    if (!SPECIAL_SCHEMES.has(parsed.protocol)) return false;
    return Boolean(parsed.username || parsed.password || parsed.search);
  } catch {
    return false;
  }
}

/** False only for a URL that cannot hold a credential: no userinfo or query, and no path or a known one. */
export function urlIsSecret(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (urlHasCredential(url)) return true;
    if (parsed.pathname === "/" || parsed.pathname === "") return false;
    return !TOKEN_FREE_URLS.has(`${parsed.origin}${parsed.pathname}`);
  } catch {
    return true;
  }
}

/** The destination URL inline, or as a sensitive variable when it carries a credential. */
export function destinationUrl(ctx: MapContext, url: unknown) {
  const text = str(url);
  if (!text || !urlIsSecret(text)) return text;
  return ctx.secret("url", `URL of destination ${ctx.name}; its path may carry a credential`);
}

const operator = (value: unknown) => {
  const text = str(value);
  return text && (OPERATORS[text] ?? text);
};

function condition(body: HclBody, raw: any) {
  body
    .attr("column", str(raw?.column))
    .attr("operator", operator(raw?.operator))
    .attr("value", textValue(raw?.value))
    .attr("ignore_case", bool(raw?.ignore_case), false);
}

function queryCondition(body: HclBody, qc: any, ctx: MapContext) {
  const conditions = jsonValue(qc?.conditions);
  const hasConditions =
    conditions !== null &&
    conditions !== undefined &&
    !(Array.isArray(conditions) && conditions.length === 0) &&
    !(typeof conditions === "object" && Object.keys(conditions).length === 0);
  body
    .attr("type", str(qc?.type), "custom")
    .attr("conditions", hasConditions ? jsonencode(conditions) : undefined)
    .attr("sql", str(qc?.sql))
    .attr("promql", str(qc?.promql))
    .attr("promql_warning_value", num(qc?.promql_warning_value))
    .attr("promql_multi_alert", bool(qc?.promql_multi_alert), false)
    .attr("promql_rule_mode", bool(qc?.promql_rule_mode), false)
    .attr("vrl_function", str(qc?.vrl_function))
    .attr("search_event_type", str(qc?.search_event_type));
  if (qc?.promql_condition)
    body.block("promql_condition", (b) => condition(b, qc.promql_condition));
  const agg = qc?.aggregation;
  if (agg)
    body.block("aggregation", (b) => {
      b.attr("function", str(agg.function))
        .attr("group_by", strings(agg.group_by))
        .attr("multi_alert", bool(agg.multi_alert), false)
        .attr("warning_value", num(agg.warning_value));
      if (agg.having) b.block("having", (h) => condition(h, agg.having));
    });
  for (const range of Array.isArray(qc?.multi_time_range) ? qc.multi_time_range : [])
    body.block("multi_time_range", (b) => b.attr("offset", str(range?.offSet ?? range?.offset)));
  const slo = qc?.slo_condition;
  if (slo)
    body.block("slo_condition", (b) =>
      b
        .attr("slo_id", refOr(ctx, "slo", slo.slo_id, "slo_id"))
        .attr("kind", str(slo.kind))
        .attr("operator", str(slo.operator))
        .attr("critical", num(slo.critical))
        .attr("warning", num(slo.warning))
        // Only a burn-rate alert has the two windows; the provider refuses them otherwise.
        .attr("long_window_secs", slo.kind === "burn_rate" ? num(slo.long_window_secs) : undefined)
        .attr(
          "short_window_secs",
          slo.kind === "burn_rate" ? num(slo.short_window_secs) : undefined,
        )
        .attr("multi_alert", bool(slo.multi_alert), false),
    );
}

function triggerCondition(body: HclBody, tc: any, isSlo: boolean, aggregated: boolean) {
  // The API sends a count gate on SLO alerts and a trigger-side warning on aggregation
  // alerts; the provider refuses both, so they are dropped as alertTerraform.ts does.
  body
    .attr("period", num(tc?.period))
    .attr("operator", isSlo ? undefined : operator(tc?.operator))
    .attr("threshold", isSlo ? undefined : num(tc?.threshold))
    .attr("warning_threshold", aggregated ? undefined : num(tc?.warning_threshold))
    .attr("notify_on_warning", bool(tc?.notify_on_warning), true)
    .attr("frequency_type", str(tc?.frequency_type), "minutes")
    .attr("frequency", str(tc?.frequency_type) === "cron" ? undefined : num(tc?.frequency))
    .attr("cron", str(tc?.cron))
    .attr("timezone", str(tc?.timezone))
    .attr("silence", num(tc?.silence), 0)
    .attr("tolerance_in_secs", num(tc?.tolerance_in_secs))
    .attr("align_time", bool(tc?.align_time), true);
}

function alertNotifications(body: HclBody, row: any, ctx: MapContext) {
  body
    .attr("destinations", refsOrNames(ctx, "alert_destination", row.destinations))
    .attr("template", refOr(ctx, "alert_template", row.template, "name"))
    .attr("context_attributes", stringMap(row.context_attributes))
    .attr("creates_incident", bool(row.creates_incident), false)
    .attr("workflows", strings(row.workflows))
    .attr("priority", num(row.priority))
    .attr("tags", strings(row.tags));
}

export function mapAlert(row: any, ctx: MapContext): HclBody {
  const realTime = row.is_real_time === true;
  const isSlo = row.query_condition?.type === "slo";
  const body = new HclBody()
    .attr("name", str(row.name))
    .attr("stream_type", str(row.stream_type))
    .attr("stream_name", str(row.stream_name))
    .attr("folder_id", alertFolder(ctx, row.folder_id))
    .attr("description", str(row.description))
    .attr("enabled", bool(row.enabled))
    .attr("is_real_time", realTime, false)
    .attr("owner", str(row.owner));
  alertNotifications(body, row, ctx);
  body
    .attr("row_template", str(row.row_template))
    .attr("row_template_type", str(row.row_template_type), "String")
    .attr("tz_offset", num(row.tz_offset), 0)
    .attr("runbook_url", str(row.runbook_url))
    .attr("oncall_team", refOr(ctx, "oncall_team", row.oncall_team, "id"));
  // A real-time alert refuses the pending, recovery and repeat settings.
  if (!realTime)
    body
      .attr("pending_period_sec", num(row.pending_period_sec), 0)
      .attr("notify_on_recovery", bool(row.notify_on_recovery), false)
      .attr(
        "recovery_destinations",
        refsOrNames(ctx, "alert_destination", row.recovery_destinations),
      )
      .attr("keep_firing_for", num(row.keep_firing_for), 0)
      .attr("suppress_repeats", bool(row.suppress_repeats), false);
  body.block("query_condition", (b) => queryCondition(b, row.query_condition, ctx));
  const aggregated = Boolean(row.query_condition?.aggregation);
  body.block("trigger_condition", (b) =>
    triggerCondition(b, row.trigger_condition, isSlo, aggregated),
  );
  const dedup = row.deduplication;
  if (dedup)
    body.block("deduplication", (b) =>
      b
        .attr("enabled", bool(dedup.enabled))
        .attr("fingerprint_fields", strings(dedup.fingerprint_fields))
        .attr("time_window_minutes", num(dedup.time_window_minutes)),
    );
  return body;
}

/** The server's `{alert_id}` operands, each turned into a reference when that alert is exported. */
export function compositeExpression(expression: string, ctx: MapContext): HclTemplate | string {
  const parts: (string | HclExpr)[] = [];
  let last = 0;
  let referenced = false;
  for (const match of expression.matchAll(/\{([^{}]+)\}/g)) {
    const id = match[1].trim();
    const ref = ctx.ref("alert", id, "alert_id") ?? ctx.ref("composite_alert", id, "alert_id");
    if (!ref) continue;
    parts.push(`${expression.slice(last, match.index)}{`, ref, "}");
    last = match.index! + match[0].length;
    referenced = true;
  }
  if (!referenced) return expression;
  parts.push(expression.slice(last));
  return new HclTemplate(parts.filter((part) => part !== ""));
}

export function mapCompositeAlert(row: any, ctx: MapContext): HclBody {
  const cond = row.composite_condition ?? {};
  const body = new HclBody()
    .attr("name", str(row.name))
    .attr("expression", str(cond.expression) && compositeExpression(cond.expression, ctx))
    .attr("folder_id", alertFolder(ctx, row.folderId ?? row.folder_id))
    .attr("description", str(row.description))
    .attr("enabled", bool(row.enabled));
  alertNotifications(body, row, ctx);
  return body
    .attr("silence", num(row.trigger_condition?.silence), 0)
    .attr("pending_period_sec", num(row.pending_period_sec), 0)
    .attr("stale_child_policy", str(cond.stale_child_policy), "use_last_state")
    .attr("warning_counts_as_firing", bool(cond.warning_counts_as_firing), true);
}

function anomalyFilters(row: any) {
  const filters = jsonValue(row.filters);
  if (row.query_mode === "custom_sql" || !Array.isArray(filters) || filters.length === 0)
    return undefined;
  return filters.map((f: any) => ({
    field: String(f?.field ?? ""),
    operator: String(f?.operator ?? ""),
    value: textValue(f?.value) ?? "",
  }));
}

export function mapAnomalyAlert(row: any, ctx: MapContext): HclBody {
  return new HclBody()
    .attr("name", str(row.name))
    .attr("stream_type", str(row.stream_type))
    .attr("stream_name", str(row.stream_name))
    .attr("folder_id", alertFolder(ctx, row.folder_id))
    .attr("description", str(row.description))
    .attr("enabled", bool(row.enabled))
    .attr("owner", str(row.owner))
    .attr("priority", num(row.priority))
    .attr("tags", strings(row.tags))
    .attr("filters", anomalyFilters(row))
    .attr("custom_sql", row.query_mode === "custom_sql" ? str(row.custom_sql) : undefined)
    .attr("detection_function", str(row.detection_function))
    .attr("detection_function_field", str(row.detection_function_field))
    .attr("histogram_interval", str(row.histogram_interval))
    .attr("schedule_interval", str(row.schedule_interval))
    .attr("detection_window_seconds", num(row.detection_window_seconds))
    .attr("training_window_days", num(row.training_window_days), 28)
    .attr("retrain_interval_days", num(row.retrain_interval_days), 7)
    .attr("alert_budget_per_day", num(row.alert_budget_per_day))
    .attr("band_width", num(row.band_width))
    .attr("alert_direction", str(row.alert_direction), "both")
    .attr("alert_window_buckets", num(row.alert_window_buckets), 1)
    .attr("alert_window_fire_pct", num(row.alert_window_fire_pct), 100)
    .attr("alert_window_recover_pct", num(row.alert_window_recover_pct))
    .attr("alert_enabled", bool(row.alert_enabled))
    .attr("alert_destinations", refsOrNames(ctx, "alert_destination", row.alert_destinations));
}

export function mapAlertDestination(row: any, ctx: MapContext): HclBody {
  const type = str(row.type) ?? "http";
  const body = new HclBody()
    .attr("name", str(row.name))
    .attr("type", type, "http")
    .attr("template", refOr(ctx, "alert_template", row.template, "name"));
  if (type === "email") return body.attr("emails", strings(row.emails));
  if (type === "sns")
    return body
      .attr("sns_topic_arn", str(row.sns_topic_arn))
      .attr("aws_region", str(row.aws_region));
  // Headers carry auth; metadata is left unset, which keeps the server's map and its keys.
  return body
    .attr("url", destinationUrl(ctx, row.url))
    .attr("method", str(row.method), "post")
    .attr("skip_tls_verify", bool(row.skip_tls_verify), false)
    .attr(
      "headers",
      stringMap(row.headers) &&
        ctx.secret("headers", `HTTP headers of destination ${ctx.name}`, "map(string)"),
    );
}

/** A string as Go's encoding/json writes it, which is what Terraform's jsonencode() produces. */
const goJsonString = (value: string) =>
  JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

/** The JSON string body `escaped` decodes to, or undefined when it is not a valid one. */
const decodeJsonString = (escaped: string): string | undefined => {
  try {
    const value = JSON.parse(`"${escaped}"`);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
};

/** The body with each literal key value swapped for a placeholder, and the expressions that put each back. */
export function extractTemplateKeys(body: string, ctx: MapContext) {
  const swaps: {
    placeholder: string;
    value: HclExpr;
    variable: HclExpr;
    field: string;
    escaped: boolean;
  }[] = [];
  const text = body.replace(
    LITERAL_KEY_FIELD,
    (_match, head: string, field: string, value: string) => {
      let placeholder = `__O2_SECRET_${swaps.length + 1}__`;
      while (body.includes(placeholder)) placeholder = `_${placeholder}_`;
      const decoded = decodeJsonString(value);
      // jsonencode() re-escapes a raw value exactly when the stored escapes are the ones Go writes.
      const raw =
        !value.includes("\\") || (decoded !== undefined && goJsonString(decoded) === `"${value}"`);
      const variable = ctx.secret(
        `body_${field.toLowerCase()}_${swaps.length + 1}`,
        raw
          ? `Value of ${field} in the body of template ${ctx.name}`
          : `Value of ${field} in the body of template ${ctx.name}, JSON-escaped as it appears inside the string`,
      );
      const quote = hclString('"');
      const expr =
        value.includes("\\") && raw
          ? new HclExpr(`trimsuffix(trimprefix(jsonencode(${variable.text}), ${quote}), ${quote})`)
          : variable;
      swaps.push({ placeholder, value: expr, variable, field, escaped: !raw });
      return `${head}${placeholder}"`;
    },
  );
  return { text, swaps };
}

export function mapAlertTemplate(row: any, ctx: MapContext): HclBody {
  const raw = String(row.body ?? "");
  const { text, swaps } = extractTemplateKeys(raw, ctx);
  const parsed = jsonValue(text);
  // The provider compares the body as text, so the file holds it byte for byte.
  const isDocument = parsed !== undefined && typeof parsed === "object" && parsed !== null;
  let body: HclExpr | string = isDocument ? ctx.file("templates", "json", text) : text;
  // replace() puts each key back from its variable, so the rendered body equals the stored one.
  for (const swap of swaps) {
    const base = body instanceof HclExpr ? body.text : hclString(body);
    body = new HclExpr(`replace(${base}, ${hclString(swap.placeholder)}, ${swap.value.text})`);
    const form = swap.escaped ? ", JSON-escaped as it appears inside the string" : "";
    ctx.review(
      `set ${swap.variable.text}${form}: its body's \`${swap.field}\` was moved out of the file`,
    );
  }
  return new HclBody()
    .attr("name", str(row.name))
    .attr("type", str(row.type), "http")
    .attr("title", str(row.title))
    .attr("body", body);
}

export function mapAlertCalibrationConfig(row: any): HclBody {
  return new HclBody()
    .attr("enabled", bool(row.enabled), true)
    .attr("frequency_minutes", num(row.frequency_minutes), 1440)
    .attr("window_minutes", num(row.window_minutes), 43200);
}

function downtimeSchedule(body: HclBody, s: any) {
  const repeat = str(s?.repeat) ?? "none";
  body
    .attr("repeat", repeat, "none")
    .attr("starts_at", rfc3339(s?.starts_at))
    .attr("ends_at", rfc3339(s?.ends_at))
    .attr("timezone", str(s?.timezone), "UTC")
    .attr("start_time_local", repeat === "none" ? undefined : str(s?.start_time_local))
    .attr("duration_secs", repeat === "none" ? undefined : num(s?.duration_secs))
    .attr("weekdays", repeat === "weekly" && Array.isArray(s?.weekdays) ? s.weekdays : undefined);
}

export function mapDowntime(row: any, ctx: MapContext): HclBody {
  const condition = jsonValue(row.condition);
  const body = new HclBody()
    .attr("name", str(row.name))
    .attr("reason", str(row.reason))
    .attr("folder_id", str(row.folder_id), DEFAULT_FOLDER)
    .attr("show_banner", bool(row.show_banner), true)
    .attr("condition", condition ? jsonencode(condition) : undefined)
    .block("schedule", (b) => downtimeSchedule(b, row.schedule));
  for (const target of Array.isArray(row.targets) ? row.targets : [])
    body.block("target", (b) =>
      b
        .attr("module", str(target.module))
        .attr(
          "folder_ids",
          target.folders?.kind === "some" ? strings(target.folders.folder_ids) : undefined,
        )
        .attr("ids", strings(target.ids))
        .attr("tags", strings(target.tags))
        .attr("incident_mode", str(target.incident_mode), "muted")
        .attr("slo_mode", str(target.slo_mode)),
    );
  const n = row.notifications;
  if (n)
    body.block("notifications", (b) =>
      b
        .attr("destinations", refsOrNames(ctx, "alert_destination", n.destinations))
        .attr(
          "events",
          DOWNTIME_EVENTS.filter((event) => n.events?.[event] === true),
        )
        .attr("ending_soon_lead_secs", num(n.ending_soon_lead_secs), 600),
    );
  return body;
}
