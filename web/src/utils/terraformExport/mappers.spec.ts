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

import { describe, expect, it } from "vitest";
import { HclExpr, renderBlock } from "./hcl";
import { FIXTURES } from "./__fixtures__/apiObjects";
import { compositeExpression, urlHasCredential, urlIsSecret } from "./mappers/alerting";
import { clock, goDuration, rfc3339, type MapContext } from "./mappers/shared";
import { RESOURCE_TYPES } from "./resourceTypes";

interface Captured {
  secrets: string[];
  files: Record<string, string>;
  reviews: string[];
}

/** A context where `exported` lists the `type:id` pairs present in the export. */
function context(exported: string[] = [], name = "x"): MapContext & Captured {
  const captured: Captured = { secrets: [], files: {}, reviews: [] };
  return {
    ...captured,
    org: "default",
    name,
    ref: (type, id, attr) =>
      id && exported.includes(`${type}:${id}`)
        ? new HclExpr(`openobserve_${type}.ref.${attr}`)
        : undefined,
    secret: (suffix) => {
      captured.secrets.push(suffix);
      return new HclExpr(`var.${name}_${suffix}`);
    },
    file: (dir, ext, content) => {
      captured.files[`${dir}/${name}.${ext}`] = content;
      return new HclExpr(`file("${dir}/${name}.${ext}")`);
    },
    review: (reason) => captured.reviews.push(reason),
  };
}

/** The rendered resource block of a fixture object. */
function render(type: string, index = 0, ctx = context()): string {
  const def = RESOURCE_TYPES.find((d) => d.type === type)!;
  const fixture = FIXTURES[type][index];
  return renderBlock(
    "resource",
    [`openobserve_${type}`, ctx.name],
    def.map(fixture.detail ?? fixture.row, ctx),
  );
}

describe("shared conversions", () => {
  it("formats microseconds as RFC 3339 without a zero fraction", () => {
    expect(rfc3339(1767225600000000)).toBe("2026-01-01T00:00:00Z");
    expect(rfc3339(0)).toBeUndefined();
  });

  it("formats microseconds as a Go duration", () => {
    expect(goDuration(604800000000)).toBe("168h");
    expect(goDuration(45000000000)).toBe("12h30m");
    expect(goDuration(90000000)).toBe("1m30s");
  });

  it("formats minutes past midnight as a clock", () => {
    expect(clock(540)).toBe("09:00");
    expect(clock(1440)).toBe("24:00");
  });

  it("treats URLs with credentials or a path-secret host as secret", () => {
    expect(urlIsSecret("https://hooks.slack.com/services/T/B/X")).toBe(true);
    expect(urlIsSecret("https://example.com/hook?token=abc")).toBe(true);
    expect(urlIsSecret("https://user:pw@example.com/hook")).toBe(true);
    expect(urlIsSecret("https://api.telegram.org/bot123:abc/sendMessage")).toBe(true);
    expect(urlIsSecret("https://hooks.zapier.com/hooks/catch/1/key")).toBe(true);
    expect(urlIsSecret("https://events.example.com/v2/enqueue")).toBe(true);
    expect(urlIsSecret("https://events.pagerduty.com/v2/enqueue")).toBe(false);
    expect(urlIsSecret("https://intake.example.com/")).toBe(false);
    expect(urlIsSecret("not a url")).toBe(true);
  });
});

describe("mappers", () => {
  it("alert: conditions, folder and destinations by reference, defaults left out", () => {
    const out = render(
      "alert",
      0,
      context(["folder:alerts/team_alerts", "alert_destination:slack-platform"]),
    );
    expect(out).toContain("folder_id    = openobserve_folder.ref.folder_id");
    expect(out).toContain("openobserve_alert_destination.ref.name");
    expect(out).toContain('"oncall-email"');
    expect(out).toContain("conditions = jsonencode({");
    expect(out).toContain('value    = "10"');
    expect(out).toContain('offset = "1d"');
    expect(out).not.toMatch(/row_template_type|frequency_type|last_triggered_at|updated_at/);
  });

  it("alert: a real-time alert carries no pending or recovery settings", () => {
    const out = render("alert", 1);
    expect(out).toContain("is_real_time = true");
    expect(out).not.toMatch(/pending_period_sec|notify_on_recovery|keep_firing_for/);
    expect(out).toContain("$${threshold}");
  });

  it("composite_alert: child ids become interpolated references", () => {
    expect(render("composite_alert", 0, context(["alert:2fXkZ8QlmNbYcV1pR3sT"]))).toContain(
      'expression               = "({${openobserve_alert.ref.alert_id}} && {3gYlA9RmnOcZdW2qS4tU})"',
    );
    expect(compositeExpression("{a} || {b}", context())).toBe("{a} || {b}");
  });

  it("anomaly_alert: filters as an attribute list, trained fields left out", () => {
    const out = render("anomaly_alert");
    expect(out).toContain("filters = [");
    expect(out).toContain('alert_direction          = "below"');
    expect(out).not.toMatch(/training_window_days|is_trained|status/);
  });

  it("alert_destination: headers and a credential URL become variables", () => {
    const slack = context([], "slack_platform");
    expect(render("alert_destination", 0, slack)).toContain("url      = var.slack_platform_url");
    const hook = context([], "pagerduty_webhook");
    const out = render("alert_destination", 1, hook);
    expect(out).toContain("headers         = var.pagerduty_webhook_headers");
    expect(out).not.toContain("Token abc");
    expect(out).toContain("url             = var.pagerduty_webhook_url");
    expect(render("alert_destination", 2)).toContain('emails   = ["oncall@example.com"]');
    const telegram = render("alert_destination", 3, context([], "telegram"));
    expect(telegram).toContain("url      = var.telegram_url");
    expect(telegram).not.toContain("path-token");
  });

  it("alert_template: a JSON body goes to a file byte for byte, text stays inline", () => {
    const ctx = context([], "slack");
    expect(render("alert_template", 2, ctx)).toContain('body = file("templates/slack.json")');
    expect(ctx.files["templates/slack.json"]).toBe(FIXTURES.alert_template[2].row.body);
    expect(ctx.reviews).toEqual([]);
    expect(render("alert_template", 3)).toContain(
      'body  = "<p>{alert_name} fired at {timestamp}</p>"',
    );
  });

  it("alert_template: a literal key moves to a variable and replace() restores it", () => {
    const ctx = context([], "pagerduty_events");
    const out = render("alert_template", 1, ctx);
    expect(out).toContain(
      'body = replace(file("templates/pagerduty_events.json"), "__O2_SECRET_1__", var.pagerduty_events_body_routing_key_1)',
    );
    const file = ctx.files["templates/pagerduty_events.json"];
    expect(file).not.toContain("literal-routing-key");
    // The file with the placeholder put back is the stored body, byte for byte.
    expect(file.replace("__O2_SECRET_1__", "literal-routing-key")).toBe(
      FIXTURES.alert_template[1].row.body,
    );
    expect(ctx.secrets).toEqual(["body_routing_key_1"]);
    expect(ctx.reviews).toHaveLength(1);
  });

  it("alert_template: a placeholder never collides with text already in the body", () => {
    const ctx = context([], "t");
    const def = RESOURCE_TYPES.find((d) => d.type === "alert_template")!;
    const body = '{"note": "__O2_SECRET_1__", "token": "abc"}';
    const out = renderBlock(
      "resource",
      ["openobserve_alert_template", "t"],
      def.map({ name: "t", body }, ctx),
    );
    expect(out).toContain('"___O2_SECRET_1___"');
    expect(ctx.files["templates/t.json"]).toBe(
      '{"note": "__O2_SECRET_1__", "token": "___O2_SECRET_1___"}',
    );
  });

  it("treats a templated or unparsable target with a query or userinfo as carrying a credential", () => {
    expect(urlHasCredential("{{BASE_URL}}/ping?api_key=k1")).toBe(true);
    expect(urlHasCredential("https://user:pw@{{HOST}}/x")).toBe(true);
    expect(urlHasCredential("https://{{TENANT}}.shop.test/login?token=t")).toBe(true);
    expect(urlHasCredential("{{BASE_URL}}/login")).toBe(false);
    expect(urlHasCredential("{{HOST}}:8080/health")).toBe(false);
    expect(urlHasCredential("https://{{TENANT}}.shop.test/a@b")).toBe(false);
    expect(urlHasCredential("db.internal:5432")).toBe(false);
    expect(urlHasCredential("admin:pw@db.internal:5432")).toBe(true);
    expect(urlHasCredential("root:pw@10.0.0.1:22")).toBe(true);
    expect(urlHasCredential("user:pw@host.example.com/health")).toBe(true);
    expect(urlHasCredential("https://example.com/a@b")).toBe(false);
  });

  it("finds userinfo in single-slash and backslash http URLs the parser repairs", () => {
    for (const url of [
      "https:/user:pw@host/",
      "https:/user:pw@host/x",
      "https:\\/user:pw@host/",
      "https:/\\user:pw@host",
    ]) {
      expect(urlHasCredential(url)).toBe(true);
      expect(urlIsSecret(url)).toBe(true);
    }
    expect(urlHasCredential("https:/host/health")).toBe(false);
  });

  it("alert_template: a key value with an escaped quote moves out whole", () => {
    const ctx = context([], "t");
    const def = RESOURCE_TYPES.find((d) => d.type === "alert_template")!;
    const body = '{"password": "ab\\"cd", "text": "{alert_name}"}';
    def.map({ name: "t", body }, ctx);
    expect(ctx.files["templates/t.json"]).toBe(
      '{"password": "__O2_SECRET_1__", "text": "{alert_name}"}',
    );
    expect(ctx.files["templates/t.json"]).not.toContain("cd");
  });

  it("alert_template: an escaped value is re-escaped by jsonencode() so the user enters the raw value", () => {
    const ctx = context([], "t");
    const out = render("alert_template", 0, ctx);
    expect(out).toContain(
      'replace(file("templates/t.json"), "__O2_SECRET_1__", trimsuffix(trimprefix(jsonencode(var.t_body_password_1), "\\""), "\\""))',
    );
    expect(ctx.reviews[0]).not.toContain("JSON-escaped");
  });

  it("alert_template: an escape jsonencode() would write differently asks for the escaped form", () => {
    const ctx = context([], "t");
    const def = RESOURCE_TYPES.find((d) => d.type === "alert_template")!;
    // `\/` decodes to `/`, which jsonencode() writes bare, so the raw value would not round-trip.
    def.map({ name: "t", body: '{"token": "a\\/b"}' }, ctx);
    const out = renderBlock(
      "resource",
      ["openobserve_alert_template", "t"],
      def.map({ name: "t", body: '{"token": "a\\/b"}' }, context([], "t")),
    );
    expect(out).toContain('"__O2_SECRET_1__", var.t_body_token_1)');
    expect(ctx.reviews[0]).toContain("JSON-escaped");
  });

  it("synthetic: a target with a query key or userinfo becomes a variable, a path does not", () => {
    const def = RESOURCE_TYPES.find((d) => d.type === "synthetic")!;
    const base = FIXTURES.synthetic[0].detail;
    const keyed = renderBlock(
      "resource",
      ["openobserve_synthetic", "s"],
      def.map({ ...base, target: "https://api.example.com/ping?api_key=k1" }, context([], "s")),
    );
    expect(keyed).toContain("target             = var.s_target");
    expect(keyed).not.toContain("k1");
    const user = renderBlock(
      "resource",
      ["openobserve_synthetic", "s"],
      def.map({ ...base, target: "https://u:p@host/health" }, context([], "s")),
    );
    expect(user).toContain("var.s_target");
    const plain = renderBlock(
      "resource",
      ["openobserve_synthetic", "s"],
      def.map({ ...base, target: "https://example.com/health/deep" }, context([], "s")),
    );
    expect(plain).toContain('"https://example.com/health/deep"');
    const tcp = renderBlock(
      "resource",
      ["openobserve_synthetic", "s"],
      def.map({ ...base, type: "tcp", target: "db.internal:5432" }, context([], "s")),
    );
    expect(tcp).toContain('"db.internal:5432"');
  });

  it("alert_calibration_config: only values that differ from the defaults", () => {
    expect(render("alert_calibration_config")).toBe(
      'resource "openobserve_alert_calibration_config" "x" {\n  frequency_minutes = 60\n}',
    );
  });

  it("slo: a single-query count indicator and a time-slice indicator", () => {
    expect(render("slo", 0)).toContain('good_expr   = "status < 500"');
    expect(render("slo", 1)).toContain("absent_is_bad  = true");
  });

  it("synthetic: config as jsonencode, auth and variable values as variables", () => {
    const ctx = context(["alert_destination:slack-platform"], "homepage");
    const out = render("synthetic", 0, ctx);
    expect(out).toContain("config = jsonencode({");
    expect(out).toContain("password = var.homepage_auth_password");
    expect(out).toContain("value  = var.homepage_variable_1");
    expect(out).not.toContain('"secret"');
    expect(out).toContain("value = var.homepage_config_headers_1_value");
    // The server encrypts every header value, so every one becomes a variable.
    expect(out).toContain("value = var.homepage_config_headers_0_value");
    expect(out).not.toContain("plain-config-secret");
    expect(out).toContain("destinations       = [openobserve_alert_destination.ref.name]");
    expect(ctx.secrets).toContain("config_headers_1_value");
  });

  it("synthetic: the page reads the check's detail, since the list row has no config", () => {
    const def = RESOURCE_TYPES.find((d) => d.type === "synthetic")!;
    expect(def.detail).toBeDefined();
    const fromRow = renderBlock(
      "resource",
      ["openobserve_synthetic", "x"],
      def.map(FIXTURES.synthetic[0].row, context()),
    );
    expect(fromRow).not.toContain("config");
  });

  it("alert: an SLO alert reads its SLO by reference and has no count gate", () => {
    const out = render("alert", 2, context(["slo:slo0001"]));
    expect(out).toContain('type = "slo"');
    expect(out).toContain("slo_id            = openobserve_slo.ref.slo_id");
    expect(out).not.toMatch(/\n {4}threshold/);
  });

  it("status_page: visibility by name, password as a variable, checks by reference", () => {
    const ctx = context(["synthetic:syn0001"], "status");
    const out = render("status_page", 0, ctx);
    expect(out).toContain('visibility         = "password"');
    expect(out).toContain("password           = var.status_password");
    expect(out).toContain("check_ids = [openobserve_synthetic.ref.synthetic_id]");
  });

  it("downtime: schedule times as RFC 3339 and events by name", () => {
    const out = render("downtime");
    expect(out).toContain('starts_at        = "2026-01-01T00:00:00Z"');
    expect(out).toContain("weekdays         = [6]");
    expect(out).toContain('events       = ["started", "ended"]');
    expect(out).toContain('folder_ids = ["default"]');
  });

  it("folder: type, description and icon", () => {
    expect(render("folder", 1)).toContain('icon        = "🚀"');
    expect(render("folder", 2)).toContain('folder_type = "alerts"');
  });

  it("dashboard: document in a pretty-printed file, folder by reference", () => {
    const ctx = context(["folder:dashboards/7123abcdef"], "checkout");
    const def = RESOURCE_TYPES.find((d) => d.type === "dashboard")!;
    const row = { ...FIXTURES.dashboard[0].detail, folder_id: "7123abcdef" };
    const out = renderBlock("resource", ["openobserve_dashboard", "checkout"], def.map(row, ctx));
    expect(out).toContain("folder_id      = openobserve_folder.ref.folder_id");
    expect(JSON.parse(ctx.files["dashboards/checkout.json"]).dashboardId).toBe("7123dash01");
    expect(ctx.files["dashboards/checkout.json"]).toContain('\n  "title"');
  });

  it("report: dashboards by reference, start as RFC 3339", () => {
    const out = render("report", 0, context(["dashboard:7123dash01"]));
    expect(out).toContain("dashboard_id = openobserve_dashboard.ref.dashboard_id");
    expect(out).toContain('start   = "2026-01-01T08:00:00Z"');
    expect(out).toContain('emails  = ["team@example.com"]');
    expect(out).toContain('type = "weeks"');
  });

  it("saved_view: data as jsonencode", () => {
    expect(render("saved_view")).toContain("data = jsonencode({");
  });

  it("function: VRL and JS bodies go to files", () => {
    const vrl = context([], "redact_email");
    expect(render("function", 0, vrl)).toContain('function = file("functions/redact_email.vrl")');
    const js = context([], "uppercase");
    expect(render("function", 1, js)).toContain('language = "js"');
  });

  it("pipeline: nodes and edges as blocks, v2 conditions wrapped, references used", () => {
    const out = render("pipeline", 0, context(["function:redact_email"]));
    expect(out).toContain("function_name = openobserve_function.ref.name");
    expect(out).toContain('destination_name = "splunk"');
    expect(out).toContain("version = 2");
    expect(out.match(/\n {2}edge \{/g)).toHaveLength(3);
  });

  it("pipeline_destination: esbulk index and headers as a variable", () => {
    const out = render("pipeline_destination", 0, context([], "splunk"));
    expect(out).toContain('output_format       = "esbulk"');
    expect(out).toContain('output_format_index = "logs"');
    expect(out).toContain("headers             = var.splunk_headers");
  });

  it("regex_pattern: pattern escaped", () => {
    expect(render("regex_pattern")).toContain('pattern     = "[a-z]+@[a-z]+\\\\.com"');
  });

  it("oncall_team, schedule and escalation policy", () => {
    expect(render("oncall_team")).toContain('timezone    = "Europe/Berlin"');
    const schedule = render("oncall_schedule", 0, context(["oncall_team:team0001"]));
    expect(schedule).toContain("team_id  = openobserve_oncall_team.ref.id");
    expect(schedule).toContain('shift_length = "168h"');
    expect(schedule).toContain('days       = ["mon", "tue", "wed", "thu", "fri"]');
    const policy = render("oncall_escalation_policy");
    expect(policy).toContain("triage_budget_seconds = 120");
    expect(policy).toContain('p3 = "off"');
    expect(policy).not.toContain("allow_promotion");
    expect(policy).toContain('rotation_ids  = ["primary"]');
    expect(policy).toContain("whole_team    = true");
    expect(policy).toContain("after_seconds = 300");
  });

  it("incident_integration: config as jsonencode, token never written", () => {
    const out = render("incident_integration", 1);
    expect(out).toContain('source_type = "grafana"');
    expect(out).not.toContain("o2iat");
  });

  it("role and group: permissions as a set attribute, roles by reference", () => {
    expect(render("role")).toContain('permission = "AllowAll"');
    expect(render("group", 0, context(["role:sre"]))).toContain(
      "roles = [openobserve_role.ref.name]",
    );
  });

  it("org_settings: read-only settings left out, cross links as an attribute list", () => {
    const out = render("org_settings");
    expect(out).toContain('fields = ["trace_id"]');
    expect(out).not.toMatch(
      /streaming_aggregation_enabled|min_auto_refresh_interval|trace_id_field_name/,
    );
  });

  it("stream: partition keys with hash buckets, retired keys left out", () => {
    const out = render("stream");
    expect(out).toContain("hash_buckets = 16");
    expect(out).not.toContain('"old"');
    expect(out).toContain('distinct_value_fields  = ["service"]');
  });
});
