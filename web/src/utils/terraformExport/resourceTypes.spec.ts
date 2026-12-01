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

import { describe, expect, it, vi } from "vitest";
import {
  loadResourceType,
  RESOURCE_TYPES,
  unavailableReason,
  type LoadContext,
  type ResourceTypeDef,
} from "./resourceTypes";

const ORG = "default";

const def = (type: string): ResourceTypeDef => {
  const found = RESOURCE_TYPES.find((d) => d.type === type);
  if (!found) throw new Error(`no type ${type}`);
  return found;
};

const importIdOf = (type: string, row: unknown) => {
  const item = def(type).toItem(row, ORG);
  if (!item) throw new Error(`${type} skipped its row`);
  return def(type).importId(ORG, item);
};

/** A context whose reads answer from `respond`, given the query key after `["org", org]`. */
const ctxWith = (
  respond: (key: readonly unknown[]) => unknown,
  extra: Partial<LoadContext> = {},
): LoadContext => ({
  org: ORG,
  signal: new AbortController().signal,
  zoConfig: {},
  fetchQuery: (async (options: { queryKey: readonly unknown[] }) => {
    const answer = respond(options.queryKey.slice(2));
    if (answer instanceof Error) throw answer;
    return answer;
  }) as LoadContext["fetchQuery"],
  ...extra,
});

const httpError = (status: number, data?: unknown) =>
  Object.assign(new Error(`HTTP ${status}`), { response: { status, data } });

// Each example is the second argument of the provider's `terraform import` line for that type.
const PROVIDER_EXAMPLES: [string, unknown, string][] = [
  ["org_settings", {}, "default"],
  ["alert_calibration_config", {}, "default"],
  [
    "alert",
    { alert_id: "2fXkZ8QlmNbYcV1pR3sT", name: "High error rate", folder_id: "default" },
    "default/2fXkZ8QlmNbYcV1pR3sT",
  ],
  [
    "anomaly_alert",
    { anomaly_id: "3LhlQwAIzEk7kGxqLOHIBgNiQtx", name: "x" },
    "default/3LhlQwAIzEk7kGxqLOHIBgNiQtx",
  ],
  [
    "composite_alert",
    { alert_id: "2fXkZ8QlmNbYcV1pR3sT", name: "x", folder_id: "team" },
    "default/2fXkZ8QlmNbYcV1pR3sT",
  ],
  ["alert_destination", { name: "slack-platform" }, "default/slack-platform"],
  ["alert_template", { name: "slack" }, "default/slack"],
  [
    "folder",
    { folderId: "7123abcdef", name: "Platform", folder_type: "dashboards" },
    "default/dashboards/7123abcdef",
  ],
  ["dashboard", { dashboard_id: "7123abcdef", title: "Errors" }, "default/7123abcdef"],
  ["function", { name: "redact_email" }, "default/redact_email"],
  [
    "pipeline",
    { pipeline_id: "7497861055431835648", name: "redact" },
    "default/7497861055431835648",
  ],
  ["pipeline_destination", { name: "warehouse" }, "default/warehouse"],
  [
    "saved_view",
    { view_id: "3Mpd1xglV84doULvJ4rlY1Ic8ua", view_name: "checkout errors" },
    "default/3Mpd1xglV84doULvJ4rlY1Ic8ua",
  ],
  [
    "report",
    { report_id: "3Mpd1xW9rPHm0RuCIQQiukmZH6y", name: "weekly" },
    "default/3Mpd1xW9rPHm0RuCIQQiukmZH6y",
  ],
  ["slo", { id: "2fXkZ8QlmNbYcV1pR3sT", name: "availability" }, "default/2fXkZ8QlmNbYcV1pR3sT"],
  ["synthetic", { id: "2fXkZ8QlmNbYcV1pR3sT", name: "api up" }, "default/2fXkZ8QlmNbYcV1pR3sT"],
  [
    "downtime",
    { id: "3LidhdqdOAv068f3A3B8XUOAX9w", name: "db upgrade" },
    "default/3LidhdqdOAv068f3A3B8XUOAX9w",
  ],
  ["regex_pattern", { id: "7533183168287866880", name: "email" }, "default/7533183168287866880"],
  ["stream", { name: "app_logs", stream_type: "logs" }, "default/logs/app_logs"],
  ["role", "log_reader", "default/log_reader"],
  ["group", "sre", "default/sre"],
  [
    "oncall_team",
    { id: "3MpcrdSzvKviUkIk0KX0Upoo7i4", name: "payments" },
    "default/3MpcrdSzvKviUkIk0KX0Upoo7i4",
  ],
  [
    "oncall_schedule",
    { team_id: "3MpcANYMegZhxXW8Jl13fg80WAQ", team_name: "payments", schedule: {} },
    "default/3MpcANYMegZhxXW8Jl13fg80WAQ",
  ],
  [
    "oncall_escalation_policy",
    { team_id: "3Mpc95SjKWIkmWtwdDWXi9oCMqr", team_name: "payments", policy: {} },
    "default/3Mpc95SjKWIkmWtwdDWXi9oCMqr",
  ],
  [
    "incident_integration",
    { id: "3Mpd5JHco6brmK3yxNOlRM52l9e", name: "grafana" },
    "default/3Mpd5JHco6brmK3yxNOlRM52l9e",
  ],
  ["status_page", { id: "7533184452961239040", name: "public" }, "default/7533184452961239040"],
];

describe("import id builders", () => {
  it.each(PROVIDER_EXAMPLES)("%s matches the provider example", (type, row, expected) => {
    expect(importIdOf(type, row)).toBe(expected);
  });

  it("covers every exported type", () => {
    expect(PROVIDER_EXAMPLES.map(([type]) => type).sort()).toEqual(
      RESOURCE_TYPES.map((d) => d.type).sort(),
    );
  });

  it("names the folder for an alert outside the default folder", () => {
    expect(
      importIdOf("alert", {
        alert_id: "2fXkZ8QlmNbYcV1pR3sT",
        name: "x",
        folder_id: "team_alerts",
      }),
    ).toBe("default/team_alerts/2fXkZ8QlmNbYcV1pR3sT");
  });

  it("builds an alerts folder id", () => {
    expect(importIdOf("folder", { folderId: "f1", name: "Team", folder_type: "alerts" })).toBe(
      "default/alerts/f1",
    );
  });
});

describe("name sources", () => {
  it.each([
    ["dashboard", { dashboard_id: "d1", title: "Errors" }, "Errors"],
    ["saved_view", { view_id: "v1", view_name: "Checkout" }, "Checkout"],
    [
      "folder",
      { folderId: "f1", name: "Platform", folder_type: "dashboards" },
      "Platform dashboards",
    ],
    ["oncall_schedule", { team_id: "t1", team_name: "payments" }, "payments"],
    ["org_settings", {}, "this"],
  ])("%s takes its display name", (type, row, name) => {
    expect(def(type).toItem(row, ORG)?.name).toBe(name);
  });

  it("skips the built-in default folder and default integration", () => {
    expect(def("folder").toItem({ folderId: "default", folder_type: "alerts" }, ORG)).toBeNull();
    expect(def("incident_integration").toItem({ id: "x", name: "default" }, ORG)).toBeNull();
  });

  it("keys streams of different types apart", () => {
    const logs = def("stream").toItem({ name: "app", stream_type: "logs" }, ORG);
    const traces = def("stream").toItem({ name: "app", stream_type: "traces" }, ORG);
    expect(logs?.id).not.toBe(traces?.id);
  });
});

describe("loaders", () => {
  it("splits the alert list into query and SLO alerts, composites, and nothing else", async () => {
    const rows = [
      { alert_id: "a", name: "a", alert_type: "scheduled", folder_id: "default" },
      { alert_id: "b", name: "b", alert_type: "realtime", folder_id: "default" },
      { alert_id: "c", name: "c", alert_type: "composite", folder_id: "default" },
      { alert_id: "d", name: "d", alert_type: "anomaly_detection", folder_id: "default" },
      { alert_id: "e", name: "e", alert_type: "slo", folder_id: "default" },
    ];
    const ctx = ctxWith(() => rows);
    const alerts = await loadResourceType(def("alert"), ctx);
    const composite = await loadResourceType(def("composite_alert"), ctx);
    expect(alerts.status === "ready" && alerts.items?.map((i) => i.id)).toEqual(["a", "b", "e"]);
    expect(composite.status === "ready" && composite.items?.map((i) => i.id)).toEqual(["c"]);
  });

  it("pages through every stream type until a short page", async () => {
    const asked: unknown[] = [];
    const onProgress = vi.fn();
    const ctx = ctxWith(
      (key) => {
        const [, , type, params] = key as [
          string,
          string,
          string,
          { offset: number; limit: number },
        ];
        asked.push([type, params.offset]);
        if (type !== "logs") return { list: [], total: 0 };
        const total = 501;
        const count = Math.max(0, Math.min(params.limit, total - params.offset));
        return {
          list: Array.from({ length: count }, (_, i) => ({ name: `s${params.offset + i}` })),
          total,
        };
      },
      { onProgress },
    );
    const rows = await def("stream").list(ctx);
    expect(rows).toHaveLength(501);
    expect(asked).toEqual([
      ["logs", 0],
      ["logs", 500],
      ["metrics", 0],
      ["traces", 0],
    ]);
    expect(onProgress).toHaveBeenCalledWith(500);
  });

  it("reads dashboards folder by folder", async () => {
    const ctx = ctxWith((key) => {
      if (key[0] === "folders") return [{ folderId: "default" }, { folderId: "f1" }];
      if (key[0] === "dashboards") return [{ dashboard_id: `${key[2]}-d`, title: "t" }];
      throw new Error(`unexpected ${JSON.stringify(key)}`);
    });
    const result = await loadResourceType(def("dashboard"), ctx);
    expect(result.status === "ready" && result.items?.map((i) => i.id)).toEqual([
      "default-d",
      "f1-d",
    ]);
  });

  it("skips a dashboards folder the role cannot read", async () => {
    const ctx = ctxWith((key) => {
      if (key[0] === "folders") return [{ folderId: "default" }, { folderId: "secret" }];
      return key[2] === "secret" ? httpError(403) : [{ dashboard_id: "d1", title: "t" }];
    });
    const result = await loadResourceType(def("dashboard"), ctx);
    expect(result.status === "ready" && result.items?.map((i) => i.id)).toEqual(["d1"]);
  });

  it("reports dashboards as no access when every folder is refused", async () => {
    const ctx = ctxWith((key) =>
      key[0] === "folders" ? [{ folderId: "default" }] : httpError(403),
    );
    expect(await loadResourceType(def("dashboard"), ctx)).toEqual({
      status: "unavailable",
      reason: "noAccess",
    });
  });

  it("keeps paging streams when the response carries no total", async () => {
    const ctx = ctxWith((key) => {
      const [, , type, params] = key as [string, string, string, { offset: number }];
      if (type !== "logs" || params.offset > 0) return { list: [], total: 0 };
      return { list: Array.from({ length: 500 }, (_, i) => ({ name: `s${i}` })), total: 0 };
    });
    expect(await def("stream").list(ctx)).toHaveLength(500);
  });

  it("counts streams from the first page of each type without listing them", async () => {
    const asked: unknown[] = [];
    const ctx = ctxWith((key) => {
      const [, , type, params] = key as [string, string, string, { offset: number }];
      asked.push([type, params.offset]);
      return type === "logs" ? { list: [{ name: "a" }], total: 1200 } : { list: [], total: 0 };
    });
    const result = await loadResourceType(def("stream"), ctx);
    expect(result).toEqual({ status: "ready", count: 1200, items: null });
    expect(asked).toEqual([
      ["logs", 0],
      ["metrics", 0],
      ["traces", 0],
    ]);
  });

  it("lists dashboards and alerts folders without the default one", async () => {
    const ctx = ctxWith((key) =>
      key[1] === "dashboards"
        ? [
            { folderId: "default", name: "default" },
            { folderId: "d1", name: "Dash" },
          ]
        : [{ folderId: "a1", name: "Alerts team" }],
    );
    const result = await loadResourceType(def("folder"), ctx);
    expect(result.status === "ready" && result.items?.map((i) => i.id)).toEqual([
      "dashboards/d1",
      "alerts/a1",
    ]);
  });

  it("keeps only teams that have a schedule, named after the team", async () => {
    const ctx = ctxWith((key) =>
      key[2] === "list"
        ? [
            { id: "t1", name: "payments" },
            { id: "t2", name: "search" },
          ]
        : [
            { team_id: "t1", schedule: { id: "s" }, policy: { steps: [] } },
            { team_id: "t2", schedule: null },
          ],
    );
    const schedules = await loadResourceType(def("oncall_schedule"), ctx);
    const policies = await loadResourceType(def("oncall_escalation_policy"), ctx);
    expect(
      schedules.status === "ready" && schedules.items?.map(({ id, name }) => ({ id, name })),
    ).toEqual([{ id: "t1", name: "payments" }]);
    expect(policies.status === "ready" && policies.items?.map((i) => i.id)).toEqual(["t1"]);
  });

  it("exports no calibration config for an org that never saved one", async () => {
    const result = await loadResourceType(
      def("alert_calibration_config"),
      ctxWith(() => null),
    );
    expect(result).toEqual({ status: "ready", count: 0, items: [] });
  });

  it("reports org settings the role cannot read as no access", async () => {
    const result = await loadResourceType(
      def("org_settings"),
      ctxWith(() => null),
    );
    expect(result).toEqual({ status: "unavailable", reason: "noAccess" });
  });
});

describe("loadResourceType availability", () => {
  const listed = def("function");

  it("turns a 403 into no access", async () => {
    const result = await loadResourceType(
      listed,
      ctxWith(() => httpError(403)),
    );
    expect(result).toEqual({ status: "unavailable", reason: "noAccess" });
  });

  it("turns a 404 into not available", async () => {
    const result = await loadResourceType(
      listed,
      ctxWith(() => httpError(404)),
    );
    expect(result).toEqual({ status: "unavailable", reason: "notAvailable" });
  });

  it("turns a license denial into not licensed", async () => {
    const denial = httpError(403, { code: 40001, error_detail: "synthetics" });
    expect(unavailableReason(denial)).toBe("notLicensed");
  });

  it("rethrows any other failure", async () => {
    await expect(
      loadResourceType(
        listed,
        ctxWith(() => httpError(500)),
      ),
    ).rejects.toThrow("HTTP 500");
  });

  it("does not ask for a type whose feature is off", async () => {
    const respond = vi.fn();
    const result = await loadResourceType(
      def("synthetic"),
      ctxWith(respond, { zoConfig: { synthetics_enabled: false } }),
    );
    expect(result).toEqual({ status: "unavailable", reason: "notAvailable" });
    expect(respond).not.toHaveBeenCalled();
  });

  it("reports a license-locked feature without asking", async () => {
    const respond = vi.fn();
    const result = await loadResourceType(
      def("oncall_team"),
      ctxWith(respond, { zoConfig: { features: { oncall: "locked" } } }),
    );
    expect(result).toEqual({ status: "unavailable", reason: "notLicensed" });
    expect(respond).not.toHaveBeenCalled();
  });

  it("stops paging once the signal is aborted", async () => {
    const controller = new AbortController();
    const ctx = ctxWith(
      () => {
        controller.abort();
        return { list: Array.from({ length: 500 }, (_, i) => ({ name: `s${i}` })), total: 5000 };
      },
      { signal: controller.signal },
    );
    await expect(loadResourceType(def("stream"), ctx)).rejects.toMatchObject({
      name: "AbortError",
    });
  });
});
