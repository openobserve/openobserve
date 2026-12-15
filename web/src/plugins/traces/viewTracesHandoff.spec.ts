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

import { describe, it, expect } from "vitest";
import {
  buildViewTracesFilter,
  normalizeViewTracesPayload,
  serviceEnvSql,
} from "./viewTracesHandoff";
import { NO_ENV } from "@/services/service_versions.envs";

/**
 * These cases were previously asserted against Index.vue's in-page
 * `handleServiceGraphViewTraces` / `handleServicesCatalogViewTraces`. The filter
 * building is shared by the embedded Service Graph and Services Catalog tabs.
 */
describe("buildViewTracesFilter", () => {
  it("builds a service_name filter for a plain service", () => {
    expect(buildViewTracesFilter({ serviceName: "svc" })).toBe("service_name = 'svc'");
  });

  it("matches every spelling of a folded catalog service", () => {
    expect(
      buildViewTracesFilter({
        serviceName: "checkout.service",
        serviceNames: ["Checkout", "checkout.service"],
      }),
    ).toBe("service_name IN ('Checkout','checkout.service')");
  });

  it("uses infer_service_name when a serviceType is present", () => {
    expect(buildViewTracesFilter({ serviceName: "db", serviceType: "database" })).toBe(
      "infer_service_name = 'db'",
    );
  });

  it("keeps infer_service_name for a typed node that sends no identity expression", () => {
    expect(
      buildViewTracesFilter({ serviceName: "kafka", serviceType: "queue", callerService: "api" }),
    ).toBe("infer_service_name = 'kafka' AND service_name = 'api'");
  });

  it("filters an agent node by its identity expression and keeps the caller service", () => {
    expect(
      buildViewTracesFilter({
        serviceName: "planner",
        serviceType: "agent",
        identityExpr: "gen_ai_agent_name",
        operationName: "invoke_agent",
        callerService: "chat-api",
      }),
    ).toBe(
      "gen_ai_agent_name = 'planner' AND operation_name = 'invoke_agent' AND service_name = 'chat-api'",
    );
  });

  it("filters a tool node by its identity expression", () => {
    expect(
      buildViewTracesFilter({
        serviceName: "web_search",
        serviceType: "tool",
        identityExpr: "gen_ai_tool_name",
        operationName: "execute_tool",
      }),
    ).toBe("gen_ai_tool_name = 'web_search' AND operation_name = 'execute_tool'");
  });

  it("filters a model node by a plain model column", () => {
    expect(
      buildViewTracesFilter({
        serviceName: "gpt-4o",
        serviceType: "model",
        identityExpr: "gen_ai_response_model",
      }),
    ).toBe("gen_ai_response_model = 'gpt-4o'");
  });

  it("filters a model node by a COALESCE identity expression", () => {
    expect(
      buildViewTracesFilter({
        serviceName: "gpt-4o",
        serviceType: "model",
        identityExpr: "COALESCE(gen_ai_request_model, gen_ai_response_model)",
        errorsOnly: true,
      }),
    ).toBe(
      "COALESCE(gen_ai_request_model, gen_ai_response_model) = 'gpt-4o' AND span_status = 'ERROR'",
    );
  });

  it("escapes single quotes in a name matched by an identity expression", () => {
    expect(
      buildViewTracesFilter({
        serviceName: "it's",
        serviceType: "tool",
        identityExpr: "gen_ai_tool_name",
      }),
    ).toBe("gen_ai_tool_name = 'it''s'");
  });

  it("uses the complete inferred identity when a catalog system is provided", () => {
    expect(
      buildViewTracesFilter({
        serviceName: "sso",
        serviceType: "database",
        serviceSystem: "mysql",
      }),
    ).toBe(
      "infer_service_name = 'sso' AND infer_service_type = 'database' AND infer_service_system = 'mysql'",
    );
  });

  it("matches normalized empty systems for catalog dependencies", () => {
    expect(
      buildViewTracesFilter({
        serviceName: "sso",
        serviceType: "external",
        serviceSystem: null,
      }),
    ).toBe(
      "infer_service_name = 'sso' AND infer_service_type = 'external' AND (infer_service_system IS NULL OR infer_service_system = '')",
    );
  });

  it("escapes single quotes in the service name", () => {
    // escapeSingleQuotes uses SQL-style escaping: ' → ''
    expect(buildViewTracesFilter({ serviceName: "it's" })).toBe("service_name = 'it''s'");
  });

  it("includes operationName when provided", () => {
    const q = buildViewTracesFilter({ serviceName: "svc", operationName: "POST /ingest" });
    expect(q).toContain("AND operation_name = 'POST /ingest'");
  });

  it("includes nodeName when provided", () => {
    const q = buildViewTracesFilter({ serviceName: "svc", nodeName: "node-2" });
    expect(q).toContain("AND service_k8s_node_name = 'node-2'");
  });

  it("includes podName when provided", () => {
    const q = buildViewTracesFilter({ serviceName: "svc", podName: "pod-xyz" });
    expect(q).toContain("AND service_k8s_pod_name = 'pod-xyz'");
  });

  it("scopes to the panel's place when serviceWhere is set", () => {
    const q = buildViewTracesFilter({ serviceName: "svc", serviceWhere: "k8s:c1/web" });
    expect(q).toBe("service_name = 'svc' AND o2_service_where = 'k8s:c1/web'");
  });

  it("adds no place clause when serviceWhere is empty or absent", () => {
    expect(buildViewTracesFilter({ serviceName: "svc", serviceWhere: "" })).toBe(
      "service_name = 'svc'",
    );
    expect(buildViewTracesFilter({ serviceName: "svc" })).not.toContain("o2_service_where");
  });

  it("escapes single quotes in serviceWhere", () => {
    const q = buildViewTracesFilter({ serviceName: "svc", serviceWhere: "host:it's" });
    expect(q).toContain("AND o2_service_where = 'host:it''s'");
  });

  it("scopes to a picked env", () => {
    const q = buildViewTracesFilter({ serviceName: "svc", serviceEnv: "prod" });
    expect(q).toBe("service_name = 'svc' AND o2_service_env = 'prod'");
  });

  it("matches spans that report no env for the No env pick", () => {
    const q = buildViewTracesFilter({ serviceName: "svc", serviceEnv: NO_ENV });
    expect(q).toBe(
      "service_name = 'svc' AND (o2_service_env IS NULL OR o2_service_env = '' OR " +
        "lower(trim(o2_service_env)) IN ('default','none','unknown'))",
    );
  });

  it("adds no env clause when serviceEnv is empty or absent", () => {
    expect(buildViewTracesFilter({ serviceName: "svc", serviceEnv: "" })).toBe(
      "service_name = 'svc'",
    );
    expect(buildViewTracesFilter({ serviceName: "svc" })).not.toContain("o2_service_env");
  });

  it("escapes single quotes in serviceEnv", () => {
    const q = buildViewTracesFilter({ serviceName: "svc", serviceEnv: "o'prod" });
    expect(q).toContain("AND o2_service_env = 'o''prod'");
  });

  it("combines the env with the place", () => {
    const q = buildViewTracesFilter({
      serviceName: "svc",
      serviceWhere: "k8s:c1/web",
      serviceEnv: "prod",
    });
    expect(q).toBe(
      "service_name = 'svc' AND o2_service_where = 'k8s:c1/web' AND o2_service_env = 'prod'",
    );
  });

  it("prefixes the env column with an alias", () => {
    expect(serviceEnvSql("prod", "c.")).toBe("c.o2_service_env = 'prod'");
    expect(serviceEnvSql(NO_ENV, "c.")).toBe(
      "(c.o2_service_env IS NULL OR c.o2_service_env = '' OR " +
        "lower(trim(c.o2_service_env)) IN ('default','none','unknown'))",
    );
  });

  it("appends span_status = 'ERROR' when errorsOnly is true", () => {
    const q = buildViewTracesFilter({ serviceName: "svc", errorsOnly: true });
    expect(q).toContain("AND span_status = 'ERROR'");
  });

  it("includes duration bounds only when greater than zero", () => {
    const withBounds = buildViewTracesFilter({
      serviceName: "svc",
      minDurationMicros: 1000,
      maxDurationMicros: 9000,
    });
    expect(withBounds).toContain("AND duration >= 1000");
    expect(withBounds).toContain("AND duration <= 9000");

    const zeroed = buildViewTracesFilter({
      serviceName: "svc",
      minDurationMicros: 0,
      maxDurationMicros: 0,
    });
    expect(zeroed).not.toContain("duration >=");
    expect(zeroed).not.toContain("duration <=");
  });

  it("combines all optional filter fields when all are provided", () => {
    const q = buildViewTracesFilter({
      serviceName: "svc",
      operationName: "POST /ingest",
      nodeName: "node-2",
      podName: "pod-xyz",
      errorsOnly: true,
      minDurationMicros: 1000,
      maxDurationMicros: 9000,
    });
    expect(q).toContain("service_name = 'svc'");
    expect(q).toContain("AND operation_name = 'POST /ingest'");
    expect(q).toContain("AND service_k8s_node_name = 'node-2'");
    expect(q).toContain("AND service_k8s_pod_name = 'pod-xyz'");
    expect(q).toContain("AND span_status = 'ERROR'");
    expect(q).toContain("AND duration >= 1000");
    expect(q).toContain("AND duration <= 9000");
  });

  it("omits optional fields when they are not provided", () => {
    const q = buildViewTracesFilter({ serviceName: "svc" });
    expect(q).toBe("service_name = 'svc'");
  });

  it("appends a single-field resourceFilter", () => {
    const q = buildViewTracesFilter({
      serviceName: "svc",
      resourceFilter: { field: "service_k8s_namespace_name", value: "prod" },
    });
    expect(q).toContain("AND service_k8s_namespace_name = 'prod'");
  });

  it("appends a multi-field resourceFilter as an OR fallback chain", () => {
    const q = buildViewTracesFilter({
      serviceName: "svc",
      resourceFilter: { fields: ["a", "b"], value: "v" },
    });
    expect(q).toContain("AND (a = 'v' OR b = 'v')");
  });

  it("escapes single quotes in the resourceFilter value", () => {
    const q = buildViewTracesFilter({
      serviceName: "svc",
      resourceFilter: { field: "f", value: "it's" },
    });
    expect(q).toContain("AND f = 'it''s'");
  });

  it("returns an empty filter when no service is named", () => {
    expect(buildViewTracesFilter({})).toBe("");
    expect(buildViewTracesFilter({ errorsOnly: true })).toBe("");
  });
});

describe("normalizeViewTracesPayload", () => {
  it("wraps a bare service-name string (catalog legacy path)", () => {
    expect(normalizeViewTracesPayload("svc")).toEqual({ serviceName: "svc", mode: "traces" });
  });

  it("passes an object payload through untouched", () => {
    const payload = { serviceName: "svc", mode: "spans" };
    expect(normalizeViewTracesPayload(payload)).toBe(payload);
  });
});
