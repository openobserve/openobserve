import { describe, it, expect } from "vitest";
import apiDashboard from "./api.json";
import errorsDashboard from "./errors.json";

const panelSql = (dashboard: any, title: string): string => {
  const panel = dashboard.panels.find((p: any) => p.title === title);
  return panel.queries[0].query;
};

describe("RUM Performance top lists", () => {
  it.each([
    ["Top Slowest Resources", apiDashboard],
    ["Top Heaviest Resources", apiDashboard],
    ["Top Error Resources", apiDashboard],
    ["Top Error Views", errorsDashboard],
  ])("%s ranks by its value, largest first, not by URL", (title, dashboard) => {
    const sql = panelSql(dashboard, title);
    expect(sql).toMatch(/ORDER BY y_axis_1 DESC/);
    expect(sql).not.toMatch(/ORDER BY x_axis_1/);
  });

  it.each(["Top Slowest Resources", "Top Heaviest Resources", "Top Error Resources"])(
    "keeps %s capped at ten rows after ranking",
    (title) => {
      expect(panelSql(apiDashboard, title)).toMatch(/ORDER BY y_axis_1 DESC LIMIT 10$/);
    },
  );

  it("counts every failed request as an error resource: 4xx, 5xx and a network failure", () => {
    const sql = panelSql(apiDashboard, "Top Error Resources");
    expect(sql).toContain("resource_status_code >= 400");
    expect(sql).toContain("resource_status_code = 0");
    expect(sql).not.toMatch(/resource_status_code>400/);
  });

  it("keeps the service, env and version filters outside the status OR", () => {
    const sql = panelSql(apiDashboard, "Top Error Resources");
    expect(sql).toMatch(/where \(.*resource_status_code = 0.*\) and service in/);
  });

  it.each([
    ["Top Error Resources", apiDashboard],
    ["Top Error Views", errorsDashboard],
    ["Errors by Time", errorsDashboard],
  ])("shows the %s counts as whole numbers", (title, dashboard) => {
    const panel = (dashboard as any).panels.find((p: any) => p.title === title);
    expect(panel.config.decimals).toBe(0);
  });

  it.each(["Top Slowest Resources", "Top Heaviest Resources"])(
    "keeps decimals on %s, which averages a duration or size",
    (title) => {
      const panel = (apiDashboard as any).panels.find((p: any) => p.title === title);
      expect(panel.config.decimals).toBeUndefined();
    },
  );
});
