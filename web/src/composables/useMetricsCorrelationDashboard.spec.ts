// Copyright 2026 OpenObserve Inc.
import { describe, it, expect, beforeEach } from "vitest";
import {
  metricWhereConditions,
  useMetricsCorrelationDashboard,
  type MetricsCorrelationConfig,
} from "./useMetricsCorrelationDashboard";
import type { StreamInfo } from "@/services/service_streams";
import i18nInstance from "@/locales";
import { labelRows } from "@/components/shared/ServiceNameLabel.fixtures";

const t = (i18nInstance.global as any).t;

describe("useMetricsCorrelationDashboard", () => {
  let composable: ReturnType<typeof useMetricsCorrelationDashboard>;

  beforeEach(() => {
    composable = useMetricsCorrelationDashboard(t);
  });

  describe("generateDashboard", () => {
    it("should generate dashboard with metrics panels", () => {
      const metricStreams: StreamInfo[] = [
        {
          stream_name: "cpu_usage",
          filters: { service: "api", environment: "prod" },
        },
        {
          stream_name: "memory_usage",
          filters: { service: "api", environment: "prod" },
        },
      ];

      const config: MetricsCorrelationConfig = {
        serviceName: "api-server",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: {
          startTime: 1000000000000000,
          endTime: 1000000900000000,
        },
      };

      const dashboard = composable.generateDashboard(metricStreams, config);

      expect(dashboard).toBeDefined();
      expect(dashboard.title).toBe("Correlated Streams - api-server");
      expect(dashboard.tabs).toHaveLength(1);
      expect(dashboard.tabs[0].panels).toHaveLength(2);
      expect(dashboard.tabs[0].panels[0].title).toBe("cpu_usage");
      expect(dashboard.tabs[0].panels[1].title).toBe("memory_usage");
    });

    it("should create panels with correct query structure", () => {
      const metricStreams: StreamInfo[] = [
        {
          stream_name: "cpu_usage",
          filters: { service: "api", "k8s-cluster": "prod" },
        },
      ];

      const config: MetricsCorrelationConfig = {
        serviceName: "api-server",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: {
          startTime: 1000000000000000,
          endTime: 1000000900000000,
        },
      };

      const dashboard = composable.generateDashboard(metricStreams, config);
      const panel = dashboard.tabs[0].panels[0];

      expect(panel.queryType).toBe("sql");
      expect(panel.queries).toHaveLength(1);
      expect(panel.queries[0].query).toContain('FROM "cpu_usage"');
      expect(panel.queries[0].query).toContain("\"service\" = 'api'");
      expect(panel.queries[0].query).toContain("\"k8s-cluster\" = 'prod'");
    });

    it.each([
      ["latency_bucket", "latency", "Histogram", "sum", "short"],
      ["latency_count", "latency", "Histogram", "sum", "short"],
      ["latency_sum", "latency", "Summary", "sum", "milliseconds"],
      ["queue_count", "queue_count", "Gauge", "avg", "milliseconds"],
    ])("reads %s, described as %s (%s), by %s in %s", (name, family, type, aggregation, unit) => {
      const dashboard = composable.generateDashboard([{ stream_name: name, filters: {} }], {
        serviceName: "api-server",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: { startTime: 1000000000000000, endTime: 1000000900000000 },
        metricSchemas: {
          [name]: { metrics_meta: { metric_type: type, metric_family_name: family, unit: "ms" } },
        },
      });
      const panel = dashboard.tabs[0].panels[0];
      expect(panel.queries[0].query).toContain(`${aggregation}(value)`);
      expect(panel.config.unit).toBe(unit);
    });

    it("filters metrics and logs on every spelling of the service key", () => {
      const spelled: StreamInfo = {
        stream_name: "checkout_metric",
        stream_type: "metrics",
        filters: { service_name: "checkout" },
        filter_spellings: { service_name: ["checkout", "checkout.service"] },
      };
      const config: MetricsCorrelationConfig = {
        serviceName: "checkout",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: { startTime: 1000000000000000, endTime: 1000000900000000 },
      };
      const condition = "lower(trim(\"service_name\")) IN ('checkout', 'checkout.service')";

      const metrics = composable.generateDashboard([spelled], config);
      expect(metrics.tabs[0].panels[0].queries[0].query).toContain(condition);

      const logs = composable.generateLogsDashboard([{ ...spelled, stream_type: "logs" }], config);
      expect(logs?.tabs[0].panels[0].queries[0].query).toContain(condition);
    });

    it("should handle special characters in filter values", () => {
      const metricStreams: StreamInfo[] = [
        {
          stream_name: "test_metric",
          filters: { description: "it's a test" },
        },
      ];

      const config: MetricsCorrelationConfig = {
        serviceName: "test",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: {
          startTime: 1000000000000000,
          endTime: 1000000900000000,
        },
      };

      const dashboard = composable.generateDashboard(metricStreams, config);
      const query = dashboard.tabs[0].panels[0].queries[0].query;

      // Single quotes should be escaped
      expect(query).toContain("\"description\" = 'it''s a test'");
    });

    it("should position panels in 3-column grid", () => {
      const metricStreams: StreamInfo[] = Array.from({ length: 6 }, (_, i) => ({
        stream_name: `metric_${i}`,
        filters: {},
      }));

      const config: MetricsCorrelationConfig = {
        serviceName: "test",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: {
          startTime: 1000000000000000,
          endTime: 1000000900000000,
        },
      };

      const dashboard = composable.generateDashboard(metricStreams, config);
      const panels = dashboard.tabs[0].panels;

      // First row
      expect(panels[0].layout.x).toBe(0);
      expect(panels[1].layout.x).toBe(64);
      expect(panels[2].layout.x).toBe(128);

      // Second row
      expect(panels[3].layout.x).toBe(0);
      expect(panels[3].layout.y).toBe(14);
    });

    it("should use default panelWidth=64 and panelHeight=16 in createMetricPanel when not provided", () => {
      const metricStreams: StreamInfo[] = [
        { stream_name: "cpu_usage", filters: {} },
        { stream_name: "memory_usage", filters: {} },
        { stream_name: "disk_io", filters: {} },
        { stream_name: "network_rx", filters: {} },
      ];

      const config: MetricsCorrelationConfig = {
        serviceName: "test",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: { startTime: 1000000000000000, endTime: 1000000900000000 },
      };

      // No panelWidth / panelHeight passed — defaults apply
      const dashboard = composable.generateDashboard(metricStreams, config);
      const panels = dashboard.tabs[0].panels;

      // Width and height use defaults
      expect(panels[0].layout.w).toBe(64);
      expect(panels[0].layout.h).toBe(14);

      // x is col * 64 (default panelWidth)
      expect(panels[0].layout.x).toBe(0); // col 0
      expect(panels[1].layout.x).toBe(64); // col 1
      expect(panels[2].layout.x).toBe(128); // col 2

      // y is row * 16 (default panelHeight)
      expect(panels[0].layout.y).toBe(0); // row 0
      expect(panels[3].layout.y).toBe(14); // row 1
    });

    it("should use custom panelWidth and panelHeight in createMetricPanel when provided", () => {
      const metricStreams: StreamInfo[] = [
        { stream_name: "cpu_usage", filters: {} },
        { stream_name: "memory_usage", filters: {} },
        { stream_name: "disk_io", filters: {} },
        { stream_name: "network_rx", filters: {} },
      ];

      const config: MetricsCorrelationConfig = {
        serviceName: "test",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: { startTime: 1000000000000000, endTime: 1000000900000000 },
      };

      const customWidth = 100;
      const customHeight = 20;
      const dashboard = composable.generateDashboard(
        metricStreams,
        config,
        "dark",
        customWidth,
        customHeight,
      );
      const panels = dashboard.tabs[0].panels;

      // Width and height use custom values
      expect(panels[0].layout.w).toBe(customWidth);
      expect(panels[0].layout.h).toBe(customHeight);

      // Columns are derived from how many panels fit in the 192-unit grid:
      // cols = floor(192 / 100) = 1, so panels stack in a single column.
      expect(panels[0].layout.x).toBe(0); // col 0
      expect(panels[1].layout.x).toBe(0); // wraps to next row (only 1 col fits)
      expect(panels[2].layout.x).toBe(0);

      // y is row * customHeight; with 1 column each panel is its own row
      expect(panels[0].layout.y).toBe(0); // row 0 * 20
      expect(panels[1].layout.y).toBe(customHeight); // row 1 * 20
      expect(panels[3].layout.y).toBe(customHeight * 3); // row 3 * 20
    });
  });

  describe("service display name", () => {
    const row = labelRows.differs;
    const streams: StreamInfo[] = [
      { stream_name: "o2_logs", filters: { service_name: row.service_name } },
    ];
    const config = (displayServiceName?: string): MetricsCorrelationConfig => ({
      serviceName: row.service_name,
      displayServiceName,
      metricStreams: [],
      orgIdentifier: "test-org",
      timeRange: { startTime: 1000000000000000, endTime: 1000000900000000 },
    });
    const queriesOf = (dashboard: any) =>
      dashboard.tabs[0].panels.map((panel: any) => panel.queries);

    it("titles and describes the metrics dashboard with the display name, queries unchanged", () => {
      const shown = composable.generateDashboard(streams, config(row.display_name));
      const keyed = composable.generateDashboard(streams, config());

      expect(shown.title).toBe(`Correlated Streams - ${row.display_name}`);
      expect(shown.description).toContain(row.display_name);
      expect(shown.description).not.toContain(row.service_name);
      expect(keyed.title).toBe(`Correlated Streams - ${row.service_name}`);
      expect(queriesOf(shown)).toEqual(queriesOf(keyed));
    });
  });

  describe("generateLogsDashboard", () => {
    it("should generate logs dashboard with table panel", () => {
      const logStreams: StreamInfo[] = [
        {
          stream_name: "app_logs",
          filters: { service: "api", level: "error" },
        },
      ];

      const config: MetricsCorrelationConfig = {
        serviceName: "api-server",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: {
          startTime: 1000000000000000,
          endTime: 1000000900000000,
        },
      };

      const dashboard = composable.generateLogsDashboard(logStreams, config);

      expect(dashboard).toBeDefined();
      expect(dashboard!.title).toBe("Correlated Streams - api-server");
      expect(dashboard!.tabs[0].panels).toHaveLength(1);
      expect(dashboard!.tabs[0].panels[0].type).toBe("table");
    });

    it("should use source stream when coming from logs page", () => {
      const logStreams: StreamInfo[] = [
        {
          stream_name: "default",
          filters: { service_name: "api", env: "prod" },
        },
      ];

      const config: MetricsCorrelationConfig = {
        serviceName: "api-server",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: {
          startTime: 1000000000000000,
          endTime: 1000000900000000,
        },
        sourceStream: "default",
        sourceType: "logs",
        availableDimensions: {
          service_name: "api",
          env: "prod",
          host: "server01",
        },
      };

      const dashboard = composable.generateLogsDashboard(logStreams, config);

      expect(dashboard).toBeDefined();
      expect(dashboard!.tabs[0].panels[0].queries[0].fields.stream).toBe("default");

      // Should only use matched dimension values from API filters
      const query = dashboard!.tabs[0].panels[0].queries[0].query;
      expect(query).toContain('FROM "default"');
      expect(query).toContain("\"service_name\" = 'api'");
      expect(query).toContain("\"env\" = 'prod'");
      expect(query).not.toContain("host = 'server01'"); // Not in API filters
    });

    it("should use correlated log streams from API", () => {
      const logStreams: StreamInfo[] = [
        {
          stream_name: "correlated_logs",
          filters: { "k8s-pod": "api-xyz", service: "api" },
        },
      ];

      const config: MetricsCorrelationConfig = {
        serviceName: "api-server",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: {
          startTime: 1000000000000000,
          endTime: 1000000900000000,
        },
      };

      const dashboard = composable.generateLogsDashboard(logStreams, config);

      expect(dashboard).toBeDefined();
      const query = dashboard!.tabs[0].panels[0].queries[0].query;
      expect(query).toContain('FROM "correlated_logs"');
      expect(query).toContain("\"k8s-pod\" = 'api-xyz'");
    });

    it("should return null when no log streams available", () => {
      const config: MetricsCorrelationConfig = {
        serviceName: "api-server",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: {
          startTime: 1000000000000000,
          endTime: 1000000900000000,
        },
      };

      const dashboard = composable.generateLogsDashboard([], config);

      expect(dashboard).toBeNull();
    });

    it("should filter out non-string values from filters", () => {
      const logStreams: StreamInfo[] = [
        {
          stream_name: "default",
          filters: {
            service_name: "api",
            port: 8080 as any, // Non-string value
            enabled: true as any, // Non-string value
            _timestamp: 123456 as any, // Internal field
          },
        },
      ];

      const config: MetricsCorrelationConfig = {
        serviceName: "api-server",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: {
          startTime: 1000000000000000,
          endTime: 1000000900000000,
        },
        sourceStream: "default",
        sourceType: "logs",
      };

      const dashboard = composable.generateLogsDashboard(logStreams, config);

      const query = dashboard!.tabs[0].panels[0].queries[0].query;
      // Should only include service_name (string, non-internal) in WHERE clause
      expect(query).toContain("\"service_name\" = 'api'");
      expect(query).not.toContain("port");
      expect(query).not.toContain("enabled");
      // _timestamp appears in ORDER BY, not in WHERE clause (which is correct)
      expect(query).toContain("ORDER BY _timestamp");
    });

    it("should quote field names with special characters", () => {
      const logStreams: StreamInfo[] = [
        {
          stream_name: "app_logs",
          filters: {
            "k8s-cluster": "prod",
            "k8s-namespace": "default",
            service: "api",
          },
        },
      ];

      const config: MetricsCorrelationConfig = {
        serviceName: "api-server",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: {
          startTime: 1000000000000000,
          endTime: 1000000900000000,
        },
      };

      const dashboard = composable.generateLogsDashboard(logStreams, config);
      const query = dashboard!.tabs[0].panels[0].queries[0].query;

      // Fields with hyphens should be quoted
      expect(query).toContain("\"k8s-cluster\" = 'prod'");
      expect(query).toContain("\"k8s-namespace\" = 'default'");
      // Regular field names are quoted too — every identifier goes through
      // quoteSqlIdentifier so escaping can never be forgotten (F2/F38)
      expect(query).toContain("\"service\" = 'api'");
    });

    it("should set table_dynamic_columns for logs panel", () => {
      const logStreams: StreamInfo[] = [{ stream_name: "app_logs", filters: {} }];

      const config: MetricsCorrelationConfig = {
        serviceName: "api-server",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: {
          startTime: 1000000000000000,
          endTime: 1000000900000000,
        },
      };

      const dashboard = composable.generateLogsDashboard(logStreams, config);

      expect(dashboard!.tabs[0].panels[0].config.table_dynamic_columns).toBe(true);
      expect(dashboard!.tabs[0].panels[0].type).toBe("table");
    });

    it("should use default panelWidth=192 and panelHeight=44 in createCorrelationDashboard when not provided", () => {
      const logStreams: StreamInfo[] = [{ stream_name: "app_logs", filters: {} }];

      const config: MetricsCorrelationConfig = {
        serviceName: "api-server",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: { startTime: 1000000000000000, endTime: 1000000900000000 },
      };

      // No panelWidth / panelHeight passed — defaults apply
      const dashboard = composable.generateLogsDashboard(logStreams, config);
      const layout = dashboard!.tabs[0].panels[0].layout;

      expect(layout.w).toBe(192);
      expect(layout.h).toBe(44);
      // Single-stream panel always positioned at top-left
      expect(layout.x).toBe(0);
      expect(layout.y).toBe(0);
    });

    it("should use custom panelWidth and panelHeight in createCorrelationDashboard when provided", () => {
      const logStreams: StreamInfo[] = [{ stream_name: "app_logs", filters: {} }];

      const config: MetricsCorrelationConfig = {
        serviceName: "api-server",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: { startTime: 1000000000000000, endTime: 1000000900000000 },
      };

      const customWidth = 256;
      const customHeight = 60;
      const dashboard = composable.generateLogsDashboard(
        logStreams,
        config,
        customWidth,
        customHeight,
      );
      const layout = dashboard!.tabs[0].panels[0].layout;

      expect(layout.w).toBe(customWidth);
      expect(layout.h).toBe(customHeight);
      // Position is always fixed at top-left regardless of dimensions
      expect(layout.x).toBe(0);
      expect(layout.y).toBe(0);
    });
  });

  describe("edge cases", () => {
    it("should handle empty matched dimensions", () => {
      const config: MetricsCorrelationConfig = {
        serviceName: "test",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: {
          startTime: 1000000000000000,
          endTime: 1000000900000000,
        },
        sourceStream: "default",
        sourceType: "logs",
        availableDimensions: {},
      };

      const dashboard = composable.generateLogsDashboard([], config);

      expect(dashboard).toBeDefined();
      const query = dashboard!.tabs[0].panels[0].queries[0].query;
      // Should have no WHERE clause but should have LIMIT 100
      expect(query).toBe('SELECT * FROM "default"  ORDER BY _timestamp DESC LIMIT 100');
    });

    it("should handle streams with empty filters", () => {
      const logStreams: StreamInfo[] = [{ stream_name: "app_logs", filters: {} }];

      const config: MetricsCorrelationConfig = {
        serviceName: "test",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: {
          startTime: 1000000000000000,
          endTime: 1000000900000000,
        },
      };

      const dashboard = composable.generateLogsDashboard(logStreams, config);

      const query = dashboard!.tabs[0].panels[0].queries[0].query;
      expect(query).toContain('FROM "app_logs"');
      expect(query).not.toContain("WHERE");
    });

    it("should use time range from config", () => {
      const metricStreams: StreamInfo[] = [{ stream_name: "cpu", filters: {} }];

      const config: MetricsCorrelationConfig = {
        serviceName: "test",
        metricStreams: [],
        orgIdentifier: "test-org",
        timeRange: {
          startTime: 1234567890000000,
          endTime: 1234567990000000,
        },
      };

      const dashboard = composable.generateDashboard(metricStreams, config);

      expect(dashboard.defaultDatetimeDuration.startTime).toBe(1234567890000000);
      expect(dashboard.defaultDatetimeDuration.endTime).toBe(1234567990000000);
    });
  });

  describe("user edits", () => {
    const semanticGroups = [
      {
        id: "k8s-namespace",
        fields: ["k8s_namespace_name", "service_k8s_namespace_name"],
      },
    ] as MetricsCorrelationConfig["semanticGroups"];

    const buildConfig = (
      overrides: Partial<MetricsCorrelationConfig>,
    ): MetricsCorrelationConfig => ({
      serviceName: "api",
      userEdits: { "k8s-namespace": "staging" },
      metricStreams: [],
      orgIdentifier: "test-org",
      timeRange: { startTime: 1000000000000000, endTime: 1000000900000000 },
      semanticGroups,
      ...overrides,
    });

    it("replaces the stream's own alias rather than ANDing both aliases", () => {
      const metricStreams: StreamInfo[] = [
        { stream_name: "cpu", filters: { service_k8s_namespace_name: "prod" } },
      ];

      const dashboard = composable.generateDashboard(
        metricStreams,
        buildConfig({
          metricSchemas: {
            cpu: { schema: [{ name: "k8s_namespace_name" }, { name: "value" }] },
          },
        }),
      );

      const query = dashboard.tabs[0].panels[0].queries[0].query;
      expect(query).toContain(`"k8s_namespace_name" = 'staging'`);
      expect(query).not.toContain("service_k8s_namespace_name");
    });

    it.each([
      { name: "only the server's filters before any edit", userEdits: {}, where: "'prod'" },
      {
        name: "an edit made under another stream's field name",
        userEdits: { k8s_namespace_name: "dev" },
        where: "'dev'",
      },
      { name: "no filter once the user picks All", userEdits: { "k8s-namespace": "_o2_all_" } },
    ])("applies $name", ({ userEdits, where }) => {
      const stream: StreamInfo = {
        stream_name: "cpu",
        stream_type: "metrics",
        filters: { service_k8s_namespace_name: "prod" },
      };
      expect(metricWhereConditions(stream, { userEdits, semanticGroups })).toBe(
        where ? `"service_k8s_namespace_name" = ${where}` : "",
      );
    });

    it("does not guess a field name when the stream schema is unavailable", () => {
      const metricStreams: StreamInfo[] = [{ stream_name: "cpu", filters: {} }];

      // No metricSchemas entry -> schema unknown. Guessing an alias here used to
      // emit a WHERE on a nonexistent column and kill the panel.
      const dashboard = composable.generateDashboard(metricStreams, buildConfig({}));

      const query = dashboard.tabs[0].panels[0].queries[0].query;
      expect(query).not.toContain("'staging'");
    });
  });
});
