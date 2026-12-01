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
import { alertFolder, urlHasCredential } from "./alerting";
import { bool, jsonValue, num, refOr, refsOrNames, str, strings, type MapContext } from "./shared";

const VISIBILITIES = ["draft", "public", "password"];
const FREQUENCY_CRON = "cron";
const DEFAULT_FOLDER = "default";
// The server's secret_config_paths for every check type; `*` is each array element.
const CONFIG_SECRET_PATHS = ["/headers/*/value", "/secrets/*/value", "/auth/secret"];

function countSli(body: HclBody, config: any) {
  const source = config?.source ?? {};
  const q = jsonValue(source.query) as any;
  if (!q) return;
  if (source.mode === "single_query")
    body.block("single_query", (b) =>
      b
        .attr("stream", str(q.stream))
        .attr("stream_type", str(q.stream_type))
        .attr("good_expr", str(q.good_expr))
        .attr("scope", str(q.scope)),
    );
  if (source.mode === "dual_query")
    body.block("dual_query", (b) => {
      for (const side of ["good", "total"] as const)
        b.block(side, (s) =>
          s
            .attr("stream", str(q[side]?.stream))
            .attr("stream_type", str(q[side]?.stream_type))
            .attr("sql", str(q[side]?.sql)),
        );
    });
  if (source.mode === "prom_ql")
    body.block("promql", (b) => b.attr("good", str(q.good)).attr("total", str(q.total)));
}

export function mapSlo(row: any, ctx: MapContext): HclBody {
  const config = jsonValue(row.config) as any;
  const body = new HclBody()
    .attr("name", str(row.name))
    .attr("description", str(row.description))
    .attr("folder_id", alertFolder(ctx, row.folder_id))
    .attr("enabled", bool(row.enabled))
    .attr("owner", str(row.owner))
    .attr("tags", strings(row.tags))
    .attr("target", num(row.target))
    .attr("window_secs", num(row.window_secs))
    .attr("slice_interval_secs", num(row.slice_interval_secs))
    .attr("group_by", strings(row.group_by));
  if (row.sli_type === "count") body.block("count_sli", (b) => countSli(b, config));
  if (row.sli_type === "time_slice")
    body.block("time_slice_sli", (b) =>
      b
        .attr("stream", str(config?.stream))
        .attr("stream_type", str(config?.stream_type))
        .attr("query_language", str(config?.query_language))
        .attr("query", str(config?.query))
        .attr("scope", str(config?.scope))
        .attr("comparator", str(config?.comparator))
        .attr("threshold", num(config?.threshold))
        // A grouped objective cannot use absence as failure; sloTerraform.ts drops it the same way.
        .attr(
          "absent_is_bad",
          row.group_by?.length ? undefined : bool(config?.absent_is_bad),
          false,
        ),
    );
  if (row.sli_type === "alert")
    body.block("alert_sli", (b) =>
      b.attr("alert_id", refOr(ctx, "alert", config?.alert_id, "alert_id")),
    );
  return body;
}

/** A copy of `config` whose secret-bearing strings are sensitive variables instead of values. */
export function redactSyntheticConfig(config: unknown, ctx: MapContext): unknown {
  const copy = structuredClone(config);
  const walk = (node: any, segments: string[], done: string[]) => {
    if (node === null || typeof node !== "object") return;
    const [head, ...rest] = segments;
    const keys = head === "*" ? Object.keys(node) : head in node ? [head] : [];
    for (const key of keys) {
      const at = [...done, key];
      if (rest.length) walk(node[key], rest, at);
      else if (typeof node[key] === "string" && node[key] !== "")
        node[key] = ctx.secret(
          `config_${at.join("_")}`,
          `Secret at /${at.join("/")} in the config of check ${ctx.name}`,
        );
    }
  };
  for (const path of CONFIG_SECRET_PATHS) walk(copy, path.split("/").slice(1), []);
  return copy;
}

/** The check's target, or a sensitive variable when the URL carries userinfo or a query string. */
function syntheticTarget(target: unknown, ctx: MapContext) {
  const text = str(target);
  // A path is normal for a check target, so only the two credential spots count here.
  if (!text || !urlHasCredential(text)) return text;
  return ctx.secret("target", `Target URL of check ${ctx.name}; it carries a credential`);
}

function syntheticAuth(body: HclBody, auth: any, ctx: MapContext) {
  body
    .attr("type", str(auth.type))
    .attr("username", str(auth.username))
    .attr("secret_name", str(auth.secret_name));
  if (auth.type === "basic")
    body.attr("password", ctx.secret("auth_password", `Basic auth password of check ${ctx.name}`));
  if (auth.type === "bearer")
    body.attr("token", ctx.secret("auth_token", `Bearer token of check ${ctx.name}`));
}

export function mapSynthetic(row: any, ctx: MapContext): HclBody {
  const freq = row.frequency ?? {};
  const cron = freq.type === FREQUENCY_CRON;
  const config = jsonValue(row.config);
  const body = new HclBody()
    .attr("name", str(row.name))
    .attr("type", str(row.type))
    .attr("target", syntheticTarget(row.target, ctx))
    .attr("description", str(row.description))
    .attr("folder_id", str(row.folder_id), DEFAULT_FOLDER)
    .attr("locations", strings(row.locations))
    .attr("enabled", bool(row.enabled))
    .attr("tags", strings(row.tags))
    .attr("frequency_type", str(freq.type))
    .attr("frequency_interval", cron ? undefined : num(freq.interval))
    .attr("cron", cron ? str(freq.cron) : undefined)
    .attr("timezone", str(freq.timezone))
    .attr("tz_offset", num(row.tz_offset), 0)
    .attr("retries", num(row.retries))
    .attr("wait_before_retry_secs", num(row.wait_before_retry_secs), 5)
    .attr("alert_if_fails", num(row.alert_if_fails))
    .attr("cooldown_mins", num(row.cooldown_mins))
    .attr("collect_rum_data", bool(row.collect_rum_data), false)
    .attr("session_replay", bool(row.session_replay), false)
    .attr("destinations", refsOrNames(ctx, "alert_destination", row.destinations))
    .attr(
      "config",
      config && typeof config === "object"
        ? jsonencode(redactSyntheticConfig(config, ctx))
        : undefined,
    );
  if (row.auth?.type) body.block("auth", (b) => syntheticAuth(b, row.auth, ctx));
  (Array.isArray(row.cookies) ? row.cookies : []).forEach((c: any, i: number) =>
    body.block("cookie", (b) =>
      b
        .attr("name", str(c.name))
        .attr("domain", str(c.domain))
        .attr("path", str(c.path))
        .attr("http_only", bool(c.http_only), false)
        .attr("secure", bool(c.secure), false)
        .attr(
          "value",
          ctx.secret(`cookie_${i + 1}`, `Value of cookie ${c.name} of check ${ctx.name}`),
        ),
    ),
  );
  (Array.isArray(row.variables) ? row.variables : []).forEach((v: any, i: number) =>
    body.block("variable", (b) =>
      b
        .attr("name", str(v.name))
        .attr("secure", bool(v.secure), false)
        .attr("example", str(v.example))
        .attr(
          "value",
          ctx.secret(`variable_${i + 1}`, `Value of variable ${v.name} of check ${ctx.name}`),
        ),
    ),
  );
  return body;
}

export function mapStatusPage(row: any, ctx: MapContext): HclBody {
  const visibility =
    typeof row.visibility === "number" ? VISIBILITIES[row.visibility] : str(row.visibility);
  const body = new HclBody()
    .attr("name", str(row.name))
    .attr("description", str(row.description))
    .attr("visibility", visibility, "draft")
    .attr(
      "password",
      visibility === "password" && row.password_set
        ? ctx.secret("password", `Password of status page ${ctx.name}`)
        : undefined,
    )
    .attr("brand_name", str(row.brand_name))
    .attr("accent_color", str(row.accent_color))
    .attr("logo_img", str(row.logo_img))
    .attr("favicon_img", str(row.favicon_img))
    .attr("noindex", bool(row.noindex), true)
    .attr("show_uptime_percent", bool(row.show_uptime_percent), true)
    .attr("show_timeline_bars", bool(row.show_timeline_bars), true)
    .attr("show_response_time", bool(row.show_response_time), false)
    .attr("confirm_failures", num(row.confirm_failures), 2)
    .attr("confirm_recovery", num(row.confirm_recovery), 2)
    .attr("confirm_after_secs", num(row.confirm_after_secs));
  for (const c of Array.isArray(row.components) ? row.components : [])
    body.block("component", (b) =>
      b
        .attr("name", str(c.name))
        .attr("description", str(c.description))
        .attr("check_ids", refsOrNames(ctx, "synthetic", c.check_ids, "synthetic_id")),
    );
  return body;
}
