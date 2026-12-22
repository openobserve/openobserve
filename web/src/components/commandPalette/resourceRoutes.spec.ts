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
import { creationRoute } from "./creationRoute";
import { resourceRoute, sanitizeResourceHit } from "./resourceRoutes";
import type { ResourceHit } from "@/ts/interfaces/resources";

describe("Command K resource destinations", () => {
  it("keeps signals on their actual query page and preserves the organization", () => {
    for (const signal of ["logs", "metrics", "traces"] as const) {
      const hit: ResourceHit = {
        type: "stream",
        id: `${signal}/payments`,
        name: "payments",
        route_ref: { stream_type: signal, stream_name: "payments" },
      };
      const route = resourceRoute(hit, "acme");
      expect(route).toMatchObject({
        name: signal,
        query: { org_identifier: "acme", [signal === "metrics" ? "metric" : "stream"]: "payments" },
      });
    }
  });
  it("opens a pipeline with its name so the editor title shows it", () => {
    expect(
      resourceRoute(
        { type: "pipeline", id: "p1", name: "Orders ETL", route_ref: { pipeline_id: "p1" } },
        "acme",
      ),
    ).toEqual({
      name: "pipelineEditor",
      query: { org_identifier: "acme", id: "p1", name: "Orders ETL" },
    });
  });
  it("opens synthetic results with its public folder ID", () => {
    expect(
      resourceRoute(
        {
          type: "synthetic",
          id: "c1",
          name: "Checkout",
          route_ref: { check_id: "c1", folder_id: "f1" },
        },
        "acme",
      ),
    ).toMatchObject({
      name: "synthetic-monitor-results",
      params: { id: "c1" },
      query: { folder: "f1", org_identifier: "acme" },
    });
  });
  it("gives repeated creation intents distinct nonces", () => {
    expect(creationRoute("dashboard", "acme")).not.toEqual(creationRoute("dashboard", "acme"));
  });
  it("keeps the folder, page and filters of the page it is picked on", () => {
    const current = {
      name: "alertList",
      query: { org_identifier: "acme", folder: "X", page: "3", search: "cpu", action: "update" },
    };
    const route = creationRoute("folder:alerts", "acme", current) as {
      name: string;
      query: Record<string, string>;
    };
    expect(route.name).toBe("alertList");
    expect(route.query).toMatchObject({
      org_identifier: "acme",
      folder: "X",
      page: "3",
      search: "cpu",
      action: "addFolder",
    });
    expect(typeof route.query.palette_intent).toBe("string");
  });
  it("starts from the action's own query on another page, another org or without a current route", () => {
    const own = creationRoute("folder:alerts", "acme") as { query: Record<string, string> };
    expect(Object.keys(own.query).sort()).toEqual(["action", "org_identifier", "palette_intent"]);
    const elsewhere = creationRoute("folder:alerts", "acme", {
      name: "dashboards",
      query: { org_identifier: "acme", folder: "X" },
    }) as { query: Record<string, string> };
    expect(elsewhere.query.folder).toBeUndefined();
    const otherOrg = creationRoute("folder:alerts", "acme", {
      name: "alertList",
      query: { org_identifier: "other", folder: "X" },
    }) as { query: Record<string, string> };
    expect(otherOrg.query.folder).toBeUndefined();
  });
  it("never carries a leftover add intent of the current page into a plain create route", () => {
    const route = creationRoute("alert:anomaly", "acme", {
      name: "addAnomalyDetection",
      query: {
        org_identifier: "acme",
        tab: "anomalyDetection",
        palette_intent: "old",
        action: "add",
      },
    }) as { query: Record<string, string> };
    expect(route.query.palette_intent).toBeUndefined();
    expect(route.query.action).toBeUndefined();
    expect(route.query.tab).toBe("anomalyDetection");
  });
  it("copies only allowlisted references and rejects mismatched identities", () => {
    expect(
      sanitizeResourceHit({
        type: "function",
        id: "normalize",
        name: "Normalize",
        route_ref: { function_name: "normalize", url: "https://evil.invalid" },
        token: "never-copy",
      }),
    ).toEqual({
      type: "function",
      id: "normalize",
      name: "Normalize",
      route_ref: { function_name: "normalize" },
    });
    expect(
      sanitizeResourceHit({
        type: "dashboard",
        id: "a",
        name: "A",
        route_ref: { dashboard_id: "b", folder_id: "f" },
      }),
    ).toBeNull();
  });
});
