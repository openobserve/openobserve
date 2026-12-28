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

import { describe, expect, it, beforeEach } from "vitest";
import {
  buildSQLQueryFromInput,
  buildSQLChartQuery,
  addMissingArgs,
  buildCondition,
  mapChart,
  geoMapChart,
  sankeyChartQuery,
  restoreJoinStreamTypes,
  joinStreamTypeOf,
  streamTypeOfAlias,
} from "@/utils/dashboard/dashboardAutoQueryBuilder";
import { rewriteSql } from "@/composables/starterPacks/streamRewriter";

describe("dashboardAutoQueryBuilder", () => {
  describe("buildSQLQueryFromInput", () => {
    const defaultStream = "test_stream";

    it("should return empty string for undefined fields", () => {
      const result = buildSQLQueryFromInput(undefined, defaultStream);
      expect(result).toBe("");
    });

    it("should return empty string for null fields", () => {
      const result = buildSQLQueryFromInput(null, defaultStream);
      expect(result).toBe("");
    });

    it("should return raw query when type is raw", () => {
      const fields = {
        type: "raw",
        rawQuery: "SELECT * FROM test",
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("SELECT * FROM test");
    });

    it("should return empty string for raw type with no rawQuery", () => {
      const fields = {
        type: "raw",
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("");
    });

    it("should return empty string when function is not found", () => {
      const fields = {
        functionName: "nonexistent_function",
        args: [],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("");
    });

    it("should return function with no args when no args are required", () => {
      const fields = {
        functionName: "now",
        args: [],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      // Assuming 'now' function exists with no args in functionValidation
      expect(result).toBe("now()");
    });

    it("should handle field type argument with streamAlias", () => {
      const fields = {
        functionName: "count",
        args: [
          {
            type: "field",
            value: {
              field: "status",
              streamAlias: "s1",
            },
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("count(s1.status)");
    });

    it("should handle field type argument without streamAlias using defaultStream", () => {
      const fields = {
        functionName: "count",
        args: [
          {
            type: "field",
            value: {
              field: "status",
            },
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("count(test_stream.status)");
    });

    it("should handle field type argument without streamAlias and no defaultStream", () => {
      const fields = {
        functionName: "count",
        args: [
          {
            type: "field",
            value: {
              field: "status",
            },
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, null);
      expect(result).toBe("count(status)");
    });

    it("should skip field argument without field property", () => {
      const fields = {
        functionName: "count",
        args: [
          {
            type: "field",
            value: {},
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("");
    });

    it("should handle string type argument", () => {
      const fields = {
        functionName: "histogram",
        args: [
          {
            type: "field",
            value: {
              field: "_timestamp",
            },
          },
          {
            type: "string",
            value: "1h",
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("histogram(test_stream._timestamp, '1h')");
    });

    it("should handle string already wrapped in quotes", () => {
      const fields = {
        functionName: "histogram",
        args: [
          {
            type: "field",
            value: {
              field: "_timestamp",
            },
          },
          {
            type: "string",
            value: "'1h'",
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("histogram(test_stream._timestamp, '1h')");
    });

    it("should handle histogramInterval type argument", () => {
      const fields = {
        functionName: "histogram",
        args: [
          {
            type: "field",
            value: {
              field: "_timestamp",
            },
          },
          {
            type: "histogramInterval",
            value: "30m",
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("histogram(test_stream._timestamp, '30m')");
    });

    it("should handle number type argument", () => {
      const fields = {
        functionName: "approx_percentile_cont",
        args: [
          {
            type: "field",
            value: {
              field: "response_time",
            },
          },
          {
            type: "number",
            value: 0.95,
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("approx_percentile_cont(test_stream.response_time, 0.95)");
    });

    it("should handle nested function argument", () => {
      const fields = {
        functionName: "avg",
        args: [
          {
            type: "function",
            value: {
              functionName: "sum",
              args: [
                {
                  type: "field",
                  value: {
                    field: "amount",
                  },
                },
              ],
            },
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("avg(sum(test_stream.amount))");
    });

    it("should skip nested function that fails to build", () => {
      const fields = {
        functionName: "avg",
        args: [
          {
            type: "function",
            value: {
              functionName: "nonexistent",
              args: [],
            },
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("");
    });

    it("should skip undefined arguments", () => {
      const fields = {
        functionName: "count",
        args: [
          undefined,
          {
            type: "field",
            value: {
              field: "status",
            },
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("count(test_stream.status)");
    });

    it("should skip null arguments", () => {
      const fields = {
        functionName: "count",
        args: [
          null,
          {
            type: "field",
            value: {
              field: "status",
            },
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("count(test_stream.status)");
    });

    it("should skip arguments with undefined value", () => {
      const fields = {
        functionName: "count",
        args: [
          {
            type: "field",
            value: undefined,
          },
          {
            type: "field",
            value: {
              field: "status",
            },
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("count(test_stream.status)");
    });

    it("should skip arguments with null value", () => {
      const fields = {
        functionName: "count",
        args: [
          {
            type: "field",
            value: null,
          },
          {
            type: "field",
            value: {
              field: "status",
            },
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("count(test_stream.status)");
    });

    it("should skip unsupported argument types", () => {
      const fields = {
        functionName: "count",
        args: [
          {
            type: "unknown_type",
            value: "something",
          },
          {
            type: "field",
            value: {
              field: "status",
            },
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("count(test_stream.status)");
    });

    it("should return empty string when no valid arguments are found but required", () => {
      const fields = {
        functionName: "count",
        args: [
          {
            type: "field",
            value: undefined,
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("");
    });

    it("should handle count-distinct function", () => {
      const fields = {
        functionName: "count-distinct",
        args: [
          {
            type: "field",
            value: {
              field: "user_id",
            },
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("count(distinct(test_stream.user_id))");
    });

    it("should handle p50 percentile function", () => {
      const fields = {
        functionName: "p50",
        args: [
          {
            type: "field",
            value: {
              field: "response_time",
            },
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("approx_percentile_cont(test_stream.response_time, 0.5)");
    });

    it("should handle p90 percentile function", () => {
      const fields = {
        functionName: "p90",
        args: [
          {
            type: "field",
            value: {
              field: "response_time",
            },
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("approx_percentile_cont(test_stream.response_time, 0.9)");
    });

    it("should handle p95 percentile function", () => {
      const fields = {
        functionName: "p95",
        args: [
          {
            type: "field",
            value: {
              field: "response_time",
            },
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("approx_percentile_cont(test_stream.response_time, 0.95)");
    });

    it("should handle p99 percentile function", () => {
      const fields = {
        functionName: "p99",
        args: [
          {
            type: "field",
            value: {
              field: "response_time",
            },
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("approx_percentile_cont(test_stream.response_time, 0.99)");
    });

    it("should handle null functionName with single argument", () => {
      const fields = {
        functionName: null,
        args: [
          {
            type: "field",
            value: {
              field: "status",
            },
          },
        ],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("test_stream.status");
    });

    it("should handle empty functionName with no arguments", () => {
      const fields = {
        functionName: null,
        args: [],
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("");
    });

    it("should handle non-array args", () => {
      const fields = {
        functionName: "count",
        args: "not_an_array",
      };
      const result = buildSQLQueryFromInput(fields, defaultStream);
      expect(result).toBe("");
    });
  });

  describe("buildSQLChartQuery", () => {
    let mockDashboardPanelData: any;
    let mockQueryData: any;

    beforeEach(() => {
      mockDashboardPanelData = {
        data: {
          queries: [
            {
              fields: {
                stream: "logs",
                filter: {
                  conditions: [],
                },
              },
              joins: [],
            },
          ],
        },
        layout: {
          currentQueryIndex: 0,
        },
        meta: {
          streamFields: {
            groupedFields: [
              {
                stream_alias: null,
                schema: [
                  { name: "status", type: "Utf8" },
                  { name: "count", type: "Int64" },
                  { name: "age", type: "Int64" },
                ],
              },
            ],
          },
        },
      };

      mockQueryData = {
        fields: {
          stream: "logs",
          x: [],
          y: [],
          z: [],
          breakdown: [],
          filter: {
            conditions: [],
          },
        },
        joins: [],
        config: {
          limit: 0,
        },
      };
    });

    it("should return empty string when all field arrays are empty", () => {
      const config = {
        queryData: mockQueryData,
        chartType: "bar",
        dashboardPanelData: mockDashboardPanelData,
      };
      const result = buildSQLChartQuery(config);
      expect(result).toBe("");
    });

    it("reads a string state column with max, grouped by time and entity", () => {
      const field = (alias: string, column: string, functionName: string | null) => ({
        alias,
        column,
        isDerived: false,
        functionName,
        args: [{ type: "field", value: { field: column } }],
      });
      mockQueryData.fields.x = [field("x_axis_1", "_timestamp", null)];
      mockQueryData.fields.breakdown = [field("breakdown_1", "port", null)];
      mockQueryData.fields.y = [field("y_axis_1", "link_state", "max")];

      const result = buildSQLChartQuery({
        queryData: mockQueryData,
        chartType: "state-timeline",
        dashboardPanelData: mockDashboardPanelData,
      });
      expect(result).toContain('max(link_state) as "y_axis_1"');
      expect(result).toContain("GROUP BY x_axis_1, breakdown_1");
    });

    it("drops a y HAVING filter on a distribution, whose raw rows are not grouped", () => {
      mockQueryData.fields.y = [
        {
          alias: "y_axis_1",
          column: "latency",
          isDerived: false,
          functionName: null,
          args: [{ type: "field", value: { field: "latency" } }],
          havingConditions: [{ operator: ">", value: 5 }],
        },
      ];

      const result = buildSQLChartQuery({
        queryData: mockQueryData,
        chartType: "distribution",
        dashboardPanelData: mockDashboardPanelData,
      });
      expect(result).toContain('latency as "y_axis_1"');
      expect(result).not.toContain("HAVING");
    });

    it("should build query with x-axis fields only", () => {
      mockQueryData.fields.x = [
        {
          alias: "status_alias",
          column: "status",
          isDerived: false,
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "status",
              },
            },
          ],
        },
      ];

      const config = {
        queryData: mockQueryData,
        chartType: "bar",
        dashboardPanelData: mockDashboardPanelData,
      };
      const result = buildSQLChartQuery(config);
      expect(result).toContain("SELECT");
      expect(result).toContain('FROM "logs"');
      expect(result).toContain("GROUP BY status_alias");
    });

    it("should build query with x and y axis fields", () => {
      mockQueryData.fields.x = [
        {
          alias: "status_alias",
          isDerived: false,
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "status",
              },
            },
          ],
        },
      ];
      mockQueryData.fields.y = [
        {
          alias: "count_alias",
          isDerived: false,
          functionName: "count",
          args: [
            {
              type: "field",
              value: {
                field: "id",
              },
            },
          ],
        },
      ];

      const config = {
        queryData: mockQueryData,
        chartType: "bar",
        dashboardPanelData: mockDashboardPanelData,
      };
      const result = buildSQLChartQuery(config);
      expect(result).toContain("SELECT");
      expect(result).toContain("GROUP BY status_alias");
    });

    it("should build heatmap query with x and y axis", () => {
      mockQueryData.fields.x = [
        {
          alias: "x_alias",
          isDerived: false,
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "x_field",
              },
            },
          ],
        },
      ];
      mockQueryData.fields.y = [
        {
          alias: "y_alias",
          isDerived: false,
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "y_field",
              },
            },
          ],
        },
      ];
      mockQueryData.fields.z = [
        {
          alias: "z_alias",
          isDerived: false,
          functionName: "count",
          args: [
            {
              type: "field",
              value: {
                field: "id",
              },
            },
          ],
        },
      ];

      const config = {
        queryData: mockQueryData,
        chartType: "heatmap",
        dashboardPanelData: mockDashboardPanelData,
      };
      const result = buildSQLChartQuery(config);
      expect(result).toContain("GROUP BY x_alias, y_alias");
    });

    describe("heatmap numeric y bucketing", () => {
      const yFieldOf = (field: string, extra: Record<string, unknown> = {}) => ({
        alias: "y_axis_1",
        isDerived: false,
        functionName: null,
        args: [{ type: "field", value: { field } }],
        ...extra,
      });
      const heatmapQuery = (config: Record<string, unknown>, yField: any = yFieldOf("age")) => {
        mockQueryData.fields.x = [
          {
            alias: "x_axis_1",
            isDerived: false,
            functionName: "histogram",
            args: [{ type: "field", value: { field: "_timestamp" } }],
          },
        ];
        mockQueryData.fields.y = [yField];
        mockQueryData.fields.z = [
          {
            alias: "z_axis_1",
            isDerived: false,
            functionName: "count",
            args: [{ type: "field", value: { field: "_timestamp" } }],
          },
        ];
        mockDashboardPanelData.data.config = config;
        return buildSQLChartQuery({
          queryData: mockQueryData,
          chartType: "heatmap",
          dashboardPanelData: mockDashboardPanelData,
        });
      };

      it("is unchanged when bucketing is unset", () => {
        expect(heatmapQuery({})).toBe(
          'SELECT histogram(_timestamp) as "x_axis_1", age as "y_axis_1", count(_timestamp) as "z_axis_1" FROM "logs"  GROUP BY x_axis_1, y_axis_1',
        );
      });

      it("groups by the lower bound of a fixed-size bucket", () => {
        expect(heatmapQuery({ heatmap_y_bucket: { mode: "size", size: 10 } })).toBe(
          'SELECT histogram(_timestamp) as "x_axis_1", floor(CAST(age AS DOUBLE) / 10) * 10 as "y_axis_1", count(_timestamp) as "z_axis_1" FROM "logs"  GROUP BY x_axis_1, y_axis_1',
        );
      });

      it("groups by the power of the log base, with <= 0 in one bucket", () => {
        const sql = heatmapQuery({ heatmap_y_bucket: { mode: "log", base: 2 } });
        expect(sql).toContain(
          'CASE WHEN age > 0 THEN pow(2, floor(log2(CAST(age AS DOUBLE)))) WHEN age <= 0 THEN 0 END as "y_axis_1"',
        );
        expect(sql).toContain("GROUP BY x_axis_1, y_axis_1");
      });

      it("references the y column through the stream alias when joins exist", () => {
        mockQueryData.joins = [
          { stream: "other", streamAlias: "b", joinType: "inner", conditions: [] },
        ];
        const sql = heatmapQuery({
          heatmap_y_bucket: { mode: "size", size: 5 },
          heatmap_y_min: 1,
        });
        expect(sql).toContain('floor(CAST(logs.age AS DOUBLE) / 5) * 5 as "y_axis_1"');
        expect(sql).toContain("WHERE logs.age >= 1");
      });

      it("adds the y range to the WHERE clause, keeping the user's OR group intact", () => {
        mockQueryData.fields.filter.conditions = [
          {
            type: "condition",
            column: { field: "status" },
            operator: "=",
            value: "a",
            logicalOperator: "AND",
          },
          {
            type: "condition",
            column: { field: "status" },
            operator: "=",
            value: "b",
            logicalOperator: "OR",
          },
        ];
        const sql = heatmapQuery({
          heatmap_y_bucket: { mode: "size", size: 10 },
          heatmap_y_min: -5,
          heatmap_y_max: 500,
        });
        expect(sql).toContain(
          "WHERE (status = 'a' OR status = 'b') AND age >= -5 AND age <= 500 GROUP BY",
        );
      });

      it("adds a WHERE for the y range when there are no filters", () => {
        expect(heatmapQuery({ heatmap_y_bucket: { mode: "log" }, heatmap_y_max: 1000 })).toContain(
          'FROM "logs"  WHERE age <= 1000 GROUP BY',
        );
      });

      it("ignores an inverted y range", () => {
        const sql = heatmapQuery({
          heatmap_y_bucket: { mode: "size", size: 10 },
          heatmap_y_min: 50,
          heatmap_y_max: 10,
        });
        expect(sql).not.toContain("WHERE");
        expect(sql).toContain("floor(CAST(age AS DOUBLE) / 10) * 10");
      });

      it.each([0, -1, null, "abc"])("generates no query for bucket size %s", (size) => {
        expect(heatmapQuery({ heatmap_y_bucket: { mode: "size", size } })).toBe("");
      });

      it("generates no query when the known range exceeds the cell budget", () => {
        expect(
          heatmapQuery({
            heatmap_y_bucket: { mode: "size", size: 0.001 },
            heatmap_y_min: 0,
            heatmap_y_max: 1000,
          }),
        ).toBe("");
      });

      it("leaves a non-numeric or aggregated y as it is", () => {
        const config = { heatmap_y_bucket: { mode: "size", size: 10 }, heatmap_y_min: 1 };
        expect(heatmapQuery(config, yFieldOf("status"))).toContain('status as "y_axis_1"');
        expect(heatmapQuery(config, yFieldOf("status"))).not.toContain("WHERE");
        expect(heatmapQuery(config, yFieldOf("age", { functionName: "max" }))).toContain(
          'max(age) as "y_axis_1"',
        );
      });

      it("does not bucket other chart types", () => {
        mockQueryData.fields.x = [yFieldOf("status", { alias: "x_axis_1" })];
        mockQueryData.fields.y = [yFieldOf("age")];
        mockDashboardPanelData.data.config = { heatmap_y_bucket: { mode: "size", size: 10 } };
        const sql = buildSQLChartQuery({
          queryData: mockQueryData,
          chartType: "bar",
          dashboardPanelData: mockDashboardPanelData,
        });
        expect(sql).toContain('age as "y_axis_1"');
      });
    });

    it("should build query with breakdown fields", () => {
      mockQueryData.fields.x = [
        {
          alias: "x_alias",
          isDerived: false,
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "timestamp",
              },
            },
          ],
        },
      ];
      mockQueryData.fields.breakdown = [
        {
          alias: "breakdown_alias",
          isDerived: false,
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "region",
              },
            },
          ],
        },
      ];

      const config = {
        queryData: mockQueryData,
        chartType: "line",
        dashboardPanelData: mockDashboardPanelData,
      };
      const result = buildSQLChartQuery(config);
      expect(result).toContain("GROUP BY x_alias, breakdown_alias");
    });

    it("should handle table type with only x fields - no GROUP BY", () => {
      mockQueryData.fields.x = [
        {
          alias: "x_alias",
          isDerived: false,
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "status",
              },
            },
          ],
        },
      ];

      const config = {
        queryData: mockQueryData,
        chartType: "table",
        dashboardPanelData: mockDashboardPanelData,
      };
      const result = buildSQLChartQuery(config);
      expect(result).not.toContain("GROUP BY");
    });

    it("should handle table type with x and y fields", () => {
      mockQueryData.fields.x = [
        {
          alias: "x_alias",
          isDerived: false,
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "status",
              },
            },
          ],
        },
      ];
      mockQueryData.fields.y = [
        {
          alias: "y_alias",
          isDerived: false,
          functionName: "count",
          args: [
            {
              type: "field",
              value: {
                field: "id",
              },
            },
          ],
        },
      ];

      const config = {
        queryData: mockQueryData,
        chartType: "table",
        dashboardPanelData: mockDashboardPanelData,
      };
      const result = buildSQLChartQuery(config);
      expect(result).toContain("GROUP BY x_alias");
    });

    it("should skip derived fields in GROUP BY", () => {
      mockQueryData.fields.x = [
        {
          alias: "derived_field",
          isDerived: true,
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "status",
              },
            },
          ],
        },
        {
          alias: "normal_field",
          isDerived: false,
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "region",
              },
            },
          ],
        },
      ];

      const config = {
        queryData: mockQueryData,
        chartType: "bar",
        dashboardPanelData: mockDashboardPanelData,
      };
      const result = buildSQLChartQuery(config);
      expect(result).toContain("GROUP BY normal_field");
      expect(result).not.toContain("derived_field");
    });

    it("should include HAVING clause from y-axis fields", () => {
      mockQueryData.fields.x = [
        {
          alias: "x_alias",
          isDerived: false,
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "status",
              },
            },
          ],
        },
      ];
      mockQueryData.fields.y = [
        {
          alias: "count_alias",
          isDerived: false,
          functionName: "count",
          havingConditions: [
            {
              operator: ">",
              value: "100",
            },
          ],
          args: [
            {
              type: "field",
              value: {
                field: "id",
              },
            },
          ],
        },
      ];

      const config = {
        queryData: mockQueryData,
        chartType: "bar",
        dashboardPanelData: mockDashboardPanelData,
      };
      const result = buildSQLChartQuery(config);
      expect(result).toContain("HAVING count_alias > 100");
    });

    it("should skip HAVING clause for heatmap y-axis", () => {
      mockQueryData.fields.y = [
        {
          alias: "y_alias",
          isDerived: false,
          functionName: null,
          havingConditions: [
            {
              operator: ">",
              value: "100",
            },
          ],
          args: [
            {
              type: "field",
              value: {
                field: "y_field",
              },
            },
          ],
        },
      ];
      mockQueryData.fields.x = [
        {
          alias: "x_alias",
          isDerived: false,
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "x_field",
              },
            },
          ],
        },
      ];

      const config = {
        queryData: mockQueryData,
        chartType: "heatmap",
        dashboardPanelData: mockDashboardPanelData,
      };
      const result = buildSQLChartQuery(config);
      expect(result).not.toContain("HAVING");
    });

    it("should include HAVING clause from z-axis fields", () => {
      mockQueryData.fields.x = [
        {
          alias: "x_alias",
          isDerived: false,
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "status",
              },
            },
          ],
        },
      ];
      mockQueryData.fields.z = [
        {
          alias: "z_alias",
          isDerived: false,
          functionName: "sum",
          havingConditions: [
            {
              operator: "<",
              value: "50",
            },
          ],
          args: [
            {
              type: "field",
              value: {
                field: "amount",
              },
            },
          ],
        },
      ];

      const config = {
        queryData: mockQueryData,
        chartType: "bar",
        dashboardPanelData: mockDashboardPanelData,
      };
      const result = buildSQLChartQuery(config);
      expect(result).toContain("HAVING z_alias < 50");
    });

    it("should skip HAVING with empty value", () => {
      mockQueryData.fields.x = [
        {
          alias: "x_alias",
          isDerived: false,
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "status",
              },
            },
          ],
        },
      ];
      mockQueryData.fields.y = [
        {
          alias: "count_alias",
          isDerived: false,
          functionName: "count",
          havingConditions: [
            {
              operator: ">",
              value: "",
            },
          ],
          args: [
            {
              type: "field",
              value: {
                field: "id",
              },
            },
          ],
        },
      ];

      const config = {
        queryData: mockQueryData,
        chartType: "bar",
        dashboardPanelData: mockDashboardPanelData,
      };
      const result = buildSQLChartQuery(config);
      expect(result).not.toContain("HAVING");
    });

    it("should include ORDER BY clause", () => {
      mockQueryData.fields.x = [
        {
          alias: "x_alias",
          isDerived: false,
          sortBy: "DESC",
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "status",
              },
            },
          ],
        },
      ];

      const config = {
        queryData: mockQueryData,
        chartType: "bar",
        dashboardPanelData: mockDashboardPanelData,
      };
      const result = buildSQLChartQuery(config);
      expect(result).toContain("ORDER BY x_alias DESC");
    });

    it("should include LIMIT clause when limit is set", () => {
      mockQueryData.fields.x = [
        {
          alias: "x_alias",
          isDerived: false,
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "status",
              },
            },
          ],
        },
      ];
      mockQueryData.config.limit = 100;

      const config = {
        queryData: mockQueryData,
        chartType: "bar",
        dashboardPanelData: mockDashboardPanelData,
      };
      const result = buildSQLChartQuery(config);
      expect(result).toContain("LIMIT 100");
    });

    it("should not include LIMIT when limit is 0", () => {
      mockQueryData.fields.x = [
        {
          alias: "x_alias",
          isDerived: false,
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "status",
              },
            },
          ],
        },
      ];
      mockQueryData.config.limit = 0;

      const config = {
        queryData: mockQueryData,
        chartType: "bar",
        dashboardPanelData: mockDashboardPanelData,
      };
      const result = buildSQLChartQuery(config);
      expect(result).not.toContain("LIMIT");
    });

    it("should handle joins with stream alias", () => {
      mockQueryData.joins = [
        {
          stream: "users",
          streamAlias: "u",
          joinType: "inner",
          conditions: [
            {
              leftField: { field: "user_id", streamAlias: null },
              rightField: { field: "id", streamAlias: "u" },
              operation: "=",
            },
          ],
        },
      ];
      mockQueryData.fields.x = [
        {
          alias: "x_alias",
          isDerived: false,
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "status",
              },
            },
          ],
        },
      ];

      const config = {
        queryData: mockQueryData,
        chartType: "bar",
        dashboardPanelData: mockDashboardPanelData,
      };
      const result = buildSQLChartQuery(config);
      expect(result).toContain('FROM "logs"');
      expect(result).toContain("INNER JOIN");
    });

    it("should filter invalid fields with no expression", () => {
      mockQueryData.fields.x = [
        {
          alias: "invalid_alias",
          isDerived: false,
          functionName: "nonexistent",
          args: [
            {
              type: "field",
              value: {
                field: "status",
              },
            },
          ],
        },
      ];

      const config = {
        queryData: mockQueryData,
        chartType: "bar",
        dashboardPanelData: mockDashboardPanelData,
      };
      const result = buildSQLChartQuery(config);
      expect(result).toBe("");
    });

    it("should build query with WHERE clause containing multiple conditions and logical operators", () => {
      mockQueryData.fields.x = [
        {
          alias: "x_alias",
          isDerived: false,
          functionName: null,
          args: [
            {
              type: "field",
              value: {
                field: "timestamp",
              },
            },
          ],
        },
      ];
      mockQueryData.fields.filter = {
        conditions: [
          {
            type: "condition",
            operator: "=",
            column: {
              field: "status",
            },
            value: "active",
            logicalOperator: "",
          },
          {
            type: "condition",
            operator: ">",
            column: {
              field: "count",
            },
            value: "10",
            logicalOperator: "OR",
          },
          {
            type: "condition",
            operator: "<",
            column: {
              field: "age",
            },
            value: "50",
            logicalOperator: "AND",
          },
        ],
      };

      const config = {
        queryData: mockQueryData,
        chartType: "bar",
        dashboardPanelData: mockDashboardPanelData,
      };
      const result = buildSQLChartQuery(config);
      expect(result).toContain("WHERE");
      expect(result).toContain("status = 'active'");
      expect(result).toContain("OR");
      expect(result).toContain("count > 10");
      expect(result).toContain("AND");
      expect(result).toContain("age < 50");
    });

    it("keeps each WHERE connector on its own row when a blank condition is skipped", () => {
      mockQueryData.fields.x = [
        {
          alias: "x_alias",
          isDerived: false,
          functionName: null,
          args: [{ type: "field", value: { field: "status" } }],
        },
      ];
      const leaf = (field: string, value: string, logicalOperator: string) => ({
        type: "condition",
        filterType: "condition",
        operator: "=",
        column: { field },
        value,
        values: [],
        logicalOperator,
      });
      mockQueryData.fields.filter = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          leaf("status", "a", "AND"),
          { ...leaf("count", "", "AND"), type: "list", operator: null },
          leaf("age", "5", "OR"),
        ],
      };
      const result = buildSQLChartQuery({
        queryData: mockQueryData,
        chartType: "bar",
        dashboardPanelData: mockDashboardPanelData,
      });
      expect(result).toContain("WHERE status = 'a' OR age = 5 ");
    });
  });

  describe("addMissingArgs", () => {
    it("should return fields unchanged when function is not found", () => {
      const fields = {
        functionName: "nonexistent",
        args: [],
      };
      const result = addMissingArgs(fields);
      expect(result).toEqual(fields);
    });

    it("should add missing field type argument", () => {
      const fields = {
        functionName: "count",
        args: [],
      };
      const result = addMissingArgs(fields);
      expect(result.args).toHaveLength(1);
      expect(result.args[0].type).toBe("field");
      expect(result.args[0].value).toEqual({});
    });

    it("should not modify existing arguments", () => {
      const fields = {
        functionName: "count",
        args: [
          {
            type: "field",
            value: {
              field: "status",
            },
          },
        ],
      };
      const result = addMissingArgs(fields);
      expect(result.args).toHaveLength(1);
      expect(result.args[0].value.field).toBe("status");
    });

    it("should add missing string type argument with default value", () => {
      const fields = {
        functionName: "histogram",
        args: [
          {
            type: "field",
            value: {
              field: "_timestamp",
            },
          },
        ],
      };
      const result = addMissingArgs(fields);
      expect(result.args).toHaveLength(2);
      expect(result.args[1].type).toBe("histogramInterval");
    });

    it("should handle null functionName", () => {
      const fields = {
        functionName: null,
        args: [],
      };
      const result = addMissingArgs(fields);
      expect(result.args).toHaveLength(1);
      expect(result.args[0].type).toBe("field");
    });

    it("should preserve other field properties", () => {
      const fields = {
        functionName: "count",
        args: [],
        alias: "count_alias",
        otherProp: "value",
      };
      const result = addMissingArgs(fields);
      expect(result.alias).toBe("count_alias");
      expect(result.otherProp).toBe("value");
    });
  });

  describe("buildCondition", () => {
    let mockDashboardPanelData: any;

    beforeEach(() => {
      mockDashboardPanelData = {
        data: {
          queries: [
            {
              fields: {
                stream: "logs",
              },
              joins: [],
            },
          ],
        },
        layout: {
          currentQueryIndex: 0,
        },
        meta: {
          streamFields: {
            groupedFields: [
              {
                stream_alias: null,
                schema: [
                  { name: "status", type: "Utf8" },
                  { name: "count", type: "Int64" },
                ],
              },
            ],
          },
        },
      };
    });

    it("should build simple condition with = operator", () => {
      const condition = {
        type: "condition",
        operator: "=",
        column: {
          field: "status",
        },
        value: "active",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("status = 'active'");
    });

    it("should build condition with <> operator", () => {
      const condition = {
        type: "condition",
        operator: "<>",
        column: {
          field: "status",
        },
        value: "inactive",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("status <> 'inactive'");
    });

    it.each([
      ["!=", "\\' OR 1=1 --", "status != '' || chr(92) || ''' OR 1=1 --'"],
      ["Starts With", "a\\'b", "status LIKE ('a' || chr(92) || '''b%')"],
      ["Starts With", "50\\%", "status LIKE '50\\%%'"],
      ["Ends With", "C:\\temp", "status LIKE '%C:\\temp'"],
      ["Ends With", "logs\\", "status LIKE ('%logs' || chr(92) || '')"],
      ["Not Contains", "a''b", "status NOT LIKE ('%a''' || '''b%')"],
      ["IN", "a\\'b,c", "status IN ('a' || chr(92) || '''b', 'c')"],
    ])("keeps a quote after a backslash or quote inside the %s value", (operator, value, sql) => {
      const condition = { type: "condition", operator, column: { field: "status" }, value };
      expect(buildCondition(condition, mockDashboardPanelData)).toBe(sql);
    });

    it("should build condition with < operator", () => {
      const condition = {
        type: "condition",
        operator: "<",
        column: {
          field: "count",
        },
        value: "100",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("count < 100");
    });

    it("should build condition with > operator", () => {
      const condition = {
        type: "condition",
        operator: ">",
        column: {
          field: "count",
        },
        value: "50",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("count > 50");
    });

    it("should build condition with <= operator", () => {
      const condition = {
        type: "condition",
        operator: "<=",
        column: {
          field: "count",
        },
        value: "100",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("count <= 100");
    });

    it("should build condition with >= operator", () => {
      const condition = {
        type: "condition",
        operator: ">=",
        column: {
          field: "count",
        },
        value: "50",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("count >= 50");
    });

    it("should build condition with Contains operator", () => {
      const condition = {
        type: "condition",
        operator: "Contains",
        column: {
          field: "status",
        },
        value: "act",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("str_match(status, 'act')");
    });

    it("should build condition with Not Contains operator", () => {
      const condition = {
        type: "condition",
        operator: "Not Contains",
        column: {
          field: "status",
        },
        value: "test",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("status NOT LIKE '%test%'");
    });

    it("should build condition with Starts With operator", () => {
      const condition = {
        type: "condition",
        operator: "Starts With",
        column: {
          field: "status",
        },
        value: "act",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("status LIKE 'act%'");
    });

    it("should build condition with Ends With operator", () => {
      const condition = {
        type: "condition",
        operator: "Ends With",
        column: {
          field: "status",
        },
        value: "ive",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("status LIKE '%ive'");
    });

    it("should build condition with Is Null operator", () => {
      const condition = {
        type: "condition",
        operator: "Is Null",
        column: {
          field: "status",
        },
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("status IS NULL");
    });

    it("should build condition with Is Not Null operator", () => {
      const condition = {
        type: "condition",
        operator: "Is Not Null",
        column: {
          field: "status",
        },
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("status IS NOT NULL");
    });

    it("should build condition with IN operator", () => {
      const condition = {
        type: "condition",
        operator: "IN",
        column: {
          field: "status",
        },
        value: "active,pending,done",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toContain("status IN (");
      expect(result).toContain("'active'");
      expect(result).toContain("'pending'");
      expect(result).toContain("'done'");
    });

    it("should build condition with IN operator and variable", () => {
      const condition = {
        type: "condition",
        operator: "IN",
        column: {
          field: "status",
        },
        value: "$status_var",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("status IN ($status_var)");
    });

    it("should build condition with IN operator and variable with parentheses", () => {
      const condition = {
        type: "condition",
        operator: "IN",
        column: {
          field: "status",
        },
        value: "($status_var)",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("status IN ($status_var)");
    });

    it("should build condition with NOT IN operator", () => {
      const condition = {
        type: "condition",
        operator: "NOT IN",
        column: {
          field: "status",
        },
        value: "inactive,deleted",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toContain("status NOT IN (");
      expect(result).toContain("'inactive'");
      expect(result).toContain("'deleted'");
    });

    it("should build condition with match_all operator", () => {
      const condition = {
        type: "condition",
        operator: "match_all",
        column: {
          field: "message",
        },
        value: "error",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("match_all('error')");
    });

    it("should build condition with str_match operator", () => {
      const condition = {
        type: "condition",
        operator: "str_match",
        column: {
          field: "message",
        },
        value: "error.*",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("str_match(message, 'error.*')");
    });

    it("should build condition with str_match_ignore_case operator", () => {
      const condition = {
        type: "condition",
        operator: "str_match_ignore_case",
        column: {
          field: "message",
        },
        value: "ERROR",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("str_match_ignore_case(message, 'ERROR')");
    });

    it("should build condition with re_match operator", () => {
      const condition = {
        type: "condition",
        operator: "re_match",
        column: {
          field: "message",
        },
        value: "^error",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("re_match(message, '^error')");
    });

    it("should build condition with re_not_match operator", () => {
      const condition = {
        type: "condition",
        operator: "re_not_match",
        column: {
          field: "message",
        },
        value: "^debug",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("re_not_match(message, '^debug')");
    });

    it("should build list type condition", () => {
      const condition = {
        type: "list",
        column: {
          field: "status",
        },
        values: ["active", "pending", "done"],
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toContain("status IN (");
      expect(result).toContain("'active'");
      expect(result).toContain("'pending'");
      expect(result).toContain("'done'");
    });

    it("should build group type condition with multiple conditions", () => {
      const condition = {
        filterType: "group",
        conditions: [
          {
            type: "condition",
            operator: "=",
            column: {
              field: "status",
            },
            value: "active",
            logicalOperator: "AND",
          },
          {
            type: "condition",
            operator: ">",
            column: {
              field: "count",
            },
            value: "10",
            logicalOperator: "OR",
          },
        ],
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toContain("(");
      expect(result).toContain("status = 'active'");
      expect(result).toContain("OR");
      expect(result).toContain("count > 10");
      expect(result).toContain(")");
    });

    it("should return empty string for group with no valid conditions", () => {
      const condition = {
        filterType: "group",
        conditions: [],
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("");
    });

    it("should handle stream alias when joins exist", () => {
      mockDashboardPanelData.data.queries[0].joins = [
        {
          stream: "users",
          streamAlias: "u",
        },
      ];
      const condition = {
        type: "condition",
        operator: "=",
        column: {
          field: "status",
          streamAlias: "u",
        },
        value: "active",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("u.status = 'active'");
    });

    it("should use default stream alias when column has no streamAlias but joins exist", () => {
      mockDashboardPanelData.data.queries[0].joins = [
        {
          stream: "users",
          streamAlias: "u",
        },
      ];
      const condition = {
        type: "condition",
        operator: "=",
        column: {
          field: "status",
        },
        value: "active",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("logs.status = 'active'");
    });

    it("should handle empty value", () => {
      const condition = {
        type: "condition",
        operator: "=",
        column: {
          field: "status",
        },
        value: "",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("");
    });

    it("should handle null value", () => {
      const condition = {
        type: "condition",
        operator: "=",
        column: {
          field: "status",
        },
        value: null,
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      // null value returns empty string as condition value is checked in buildCondition
      expect(result).toBe("");
    });

    it("should handle numeric field type", () => {
      mockDashboardPanelData.meta.streamFields.groupedFields[0].schema.push({
        name: "count",
        type: "Int64",
      });
      const condition = {
        type: "condition",
        operator: ">",
        column: {
          field: "count",
        },
        value: "100",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("count > 100");
    });

    it.each([
      ["1); DROP TABLE logs; --", "count IN (1, 1); DROP TABLE logs; --)"],
      ["1 OR 1=1", "count IN (1, 1 OR 1=1)"],
      ["2' OR '1'='1", "count IN (1, 2'' OR ''1''=''1)"],
    ])("emits list value %s raw on a numeric column as main does", (payload, expected) => {
      const condition = { type: "list", column: { field: "count" }, values: ["1", payload] };
      expect(buildCondition(condition, mockDashboardPanelData)).toBe(expected);
    });

    it.each([
      ["-1.5e3", "count IN (-1.5e3)"],
      ["$count", "count IN ($count)"],
      ["${count:csv}", "count IN (${count:csv})"],
      ["true", "count IN (true)"],
    ])("keeps %s bare on a numeric column", (value, expected) => {
      const condition = { type: "list", column: { field: "count" }, values: [value] };
      expect(buildCondition(condition, mockDashboardPanelData)).toBe(expected);
    });

    it.each([
      ["=", "now()", "count = now()"],
      [">", "now()", "count > now()"],
      [">", "$var*1000", "count > $var*1000"],
      ["=", "(${var})", "count = (${var})"],
      ["Contains", "(${var})", "str_match(count, (${var}))"],
      [">", "5 ", "count > 5 "],
      ["=", "CAST(x AS INT)", "count = CAST(x AS INT)"],
      ["=", "100", "count = 100"],
      ["=", "-1.5e3", "count = -1.5e3"],
      ["=", "true", "count = true"],
      ["=", "$count", "count = $count"],
      ["=", "${count:csv}", "count = ${count:csv}"],
      ["=", "{{count}}", "count = {{count}}"],
      ["=", "$or", "count = $or"],
      ["=", "'abc'", "count = abc"],
      ["=", "abc", "count = abc"],
      ["=", "(1 OR 2)", "count = (1 OR 2)"],
      ["<=", "$a + $b", "count <= $a + $b"],
    ])("keeps main's raw SQL for %s %s on a numeric column", (operator, value, expected) => {
      const condition = { type: "condition", operator, column: { field: "count" }, value };
      expect(buildCondition(condition, mockDashboardPanelData)).toBe(expected);
    });

    it.each([
      ["1 OR 1=1", "count = 1 OR 1=1"],
      ["200 or status=404", "count = 200 or status=404"],
      ["x BETWEEN 1 AND 5", "count = x BETWEEN 1 AND 5"],
      ["abc'", "count = abc''"],
      ["$x--", "count = $x--"],
    ])("emits %s raw on a numeric column as main does", (value, expected) => {
      const condition = { type: "condition", operator: "=", column: { field: "count" }, value };
      expect(buildCondition(condition, mockDashboardPanelData)).toBe(expected);
    });

    it("emits number-typed list values instead of throwing", () => {
      const condition = { type: "list", column: { field: "count" }, values: ["1", 2] };
      expect(buildCondition(condition, mockDashboardPanelData)).toBe("count IN (1, 2)");
    });

    it("should escape single quotes in value", () => {
      const condition = {
        type: "condition",
        operator: "=",
        column: {
          field: "status",
        },
        value: "'active'",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toContain("status = ");
    });

    it("should return empty string for unknown condition type", () => {
      const condition = {
        type: "unknown",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("");
    });

    it("should handle Contains operator for non-string field", () => {
      const condition = {
        type: "condition",
        operator: "Contains",
        column: {
          field: "count",
        },
        value: "10",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("str_match(count, 10)");
    });

    it("should handle custom operator (default case)", () => {
      const condition = {
        type: "condition",
        operator: "CUSTOM_OP",
        column: {
          field: "status",
        },
        value: "test",
      };
      const result = buildCondition(condition, mockDashboardPanelData);
      expect(result).toBe("status CUSTOM_OP 'test'");
    });

    it("should handle WHERE clause with multiple conditions and logical operators", () => {
      mockDashboardPanelData.data.queries[0].fields.filter = {
        conditions: [
          {
            type: "condition",
            operator: "=",
            column: {
              field: "status",
            },
            value: "active",
            logicalOperator: "AND",
          },
          {
            type: "condition",
            operator: ">",
            column: {
              field: "count",
            },
            value: "10",
            logicalOperator: "OR",
          },
          {
            type: "condition",
            operator: "<",
            column: {
              field: "age",
            },
            value: "50",
            logicalOperator: "",
          },
        ],
      };

      // Test through buildSQLChartQuery which uses buildWhereClause
      mockDashboardPanelData.data.queries[0] = {
        fields: {
          stream: "logs",
          x: [
            {
              alias: "x_alias",
              isDerived: false,
              functionName: null,
              args: [
                {
                  type: "field",
                  value: {
                    field: "timestamp",
                  },
                },
              ],
            },
          ],
          y: [],
          z: [],
          breakdown: [],
          filter: {
            conditions: [
              {
                type: "condition",
                operator: "=",
                column: {
                  field: "status",
                },
                value: "active",
                logicalOperator: "AND",
              },
              {
                type: "condition",
                operator: ">",
                column: {
                  field: "count",
                },
                value: "10",
                logicalOperator: "OR",
              },
              {
                type: "condition",
                operator: "<",
                column: {
                  field: "age",
                },
                value: "50",
                logicalOperator: "",
              },
            ],
          },
        },
        joins: [],
        config: {
          limit: 0,
        },
      };

      const result = buildCondition(
        mockDashboardPanelData.data.queries[0].fields.filter.conditions[0],
        mockDashboardPanelData,
      );
      expect(result).toContain("status = 'active'");
    });

    const leaf = (
      field: string,
      operator: string | null,
      value: unknown,
      logicalOperator = "AND",
    ) => ({
      type: "condition",
      filterType: "condition",
      column: { field },
      operator,
      value,
      values: [],
      logicalOperator,
    });

    it("builds Is Empty and Is Not Empty as null-or-blank checks", () => {
      expect(buildCondition(leaf("status", "Is Empty", ""), mockDashboardPanelData)).toBe(
        "(status IS NULL OR status = '')",
      );
      expect(buildCondition(leaf("status", "Is Not Empty", ""), mockDashboardPanelData)).toBe(
        "(status IS NOT NULL AND status != '')",
      );
    });

    it("prefixes Is Empty with the stream alias when the query has joins", () => {
      mockDashboardPanelData.data.queries[0].joins = [{ stream: "other", streamAlias: "b" }];
      const condition = {
        ...leaf("status", "Is Empty", ""),
        column: { field: "status", streamAlias: "b" },
      };
      expect(buildCondition(condition, mockDashboardPanelData)).toBe(
        "(b.status IS NULL OR b.status = '')",
      );
    });

    it("a blank row in a saved group goes with its own connector", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          leaf("status", "=", "a"),
          leaf("count", "=", "", "OR"),
          leaf("status", "=", "b", "AND"),
        ],
      };
      expect(buildCondition(group, mockDashboardPanelData)).toBe("(status = 'a' AND status = 'b')");
    });

    it("builds a group without blanks exactly as before", () => {
      const group = {
        filterType: "group",
        logicalOperator: "AND",
        conditions: [
          leaf("status", "=", "a"),
          leaf("count", ">", "1", "OR"),
          {
            filterType: "group",
            logicalOperator: "AND",
            conditions: [leaf("status", "<>", "c"), leaf("count", "<", "9", "AND")],
          },
        ],
      };
      expect(buildCondition(group, mockDashboardPanelData)).toBe(
        "(status = 'a' OR count > 1 AND (status <> 'c' AND count < 9))",
      );
    });
  });

  describe("mapChart", () => {
    let mockDashboardPanelData: any;

    beforeEach(() => {
      mockDashboardPanelData = {
        data: {
          queries: [
            {
              fields: {
                stream: "logs",
                name: {
                  alias: "name_alias",
                  column: "country",
                  functionName: null,
                  args: [
                    {
                      type: "field",
                      value: {
                        field: "country",
                      },
                    },
                  ],
                },
                value_for_maps: {
                  alias: "value_alias",
                  column: "count",
                  functionName: "count",
                  args: [
                    {
                      type: "field",
                      value: {
                        field: "id",
                      },
                    },
                  ],
                },
                filter: {
                  conditions: [],
                },
              },
              joins: [],
              config: {
                limit: 100,
              },
            },
          ],
        },
        layout: {
          currentQueryIndex: 0,
        },
        meta: {
          streamFields: {
            groupedFields: [
              {
                stream_alias: null,
                schema: [
                  { name: "country", type: "Utf8" },
                  { name: "id", type: "Int64" },
                ],
              },
            ],
          },
        },
      };
    });

    it("should build map chart query", () => {
      const result = mapChart(mockDashboardPanelData);
      expect(result).toContain("SELECT");
      expect(result).toContain('FROM "logs"');
      expect(result).toContain("GROUP BY name_alias");
      expect(result).toContain("LIMIT 100");
    });

    it("should return partial query when name field is missing", () => {
      mockDashboardPanelData.data.queries[0].fields.name = {
        alias: "name_alias",
        column: null,
        functionName: null,
        args: [],
      };
      const result = mapChart(mockDashboardPanelData);
      expect(result).toContain("SELECT");
      expect(result).toContain("count(id)");
      expect(result).toContain("value_alias");
    });

    it("should return partial query when value_for_maps field is missing", () => {
      mockDashboardPanelData.data.queries[0].fields.value_for_maps = {
        alias: "value_alias",
        column: null,
        functionName: null,
        args: [],
      };
      const result = mapChart(mockDashboardPanelData);
      expect(result).toContain("SELECT");
      expect(result).toContain("country");
      expect(result).toContain("name_alias");
    });

    describe("WHERE clause with skipped conditions (issue 16022)", () => {
      const cond = (operator: string, value: any, extra: any = {}) => ({
        type: "condition",
        values: [],
        column: { field: "country", streamAlias: null },
        operator,
        value,
        logicalOperator: "AND",
        filterType: "condition",
        ...extra,
      });
      const setConditions = (conditions: any[]) => {
        mockDashboardPanelData.data.queries[0].fields.filter.conditions = conditions;
      };

      it("keeps a <> '' parsed from SQL and leaves no trailing AND", () => {
        setConditions([cond("Is Not Null", null), cond("<>", "", { emptyLiteral: true })]);
        expect(mapChart(mockDashboardPanelData)).toContain(
          "WHERE country IS NOT NULL AND country <> '' GROUP BY",
        );
      });

      it("keeps a lone <> '' parsed from SQL", () => {
        setConditions([cond("<>", "", { emptyLiteral: true })]);
        expect(mapChart(mockDashboardPanelData)).toContain("WHERE country <> '' GROUP BY");
      });

      it("keeps = '' parsed from SQL on a non-string column", () => {
        setConditions([
          { ...cond("=", "", { emptyLiteral: true }), column: { field: "id", streamAlias: null } },
        ]);
        expect(mapChart(mockDashboardPanelData)).toContain("WHERE id = '' GROUP BY");
      });

      it("skips an empty value not entered yet without a trailing AND", () => {
        setConditions([cond("Is Not Null", null), cond("=", "")]);
        const result = mapChart(mockDashboardPanelData);
        expect(result).toContain("WHERE country IS NOT NULL GROUP BY");
        expect(result).not.toMatch(/AND\s+GROUP BY/);
      });

      it("drops the WHERE clause when every condition is empty", () => {
        setConditions([cond("=", "")]);
        expect(mapChart(mockDashboardPanelData)).not.toContain("WHERE");
      });

      it("keeps each condition's own operator when a middle one is skipped", () => {
        setConditions([
          cond("=", "a"),
          cond("=", ""),
          { ...cond("=", "b"), logicalOperator: "OR" },
        ]);
        expect(mapChart(mockDashboardPanelData)).toContain(
          "WHERE country = 'a' OR country = 'b' GROUP BY",
        );
      });

      it("keeps each condition's own operator inside a group", () => {
        setConditions([
          {
            filterType: "group",
            logicalOperator: "AND",
            conditions: [
              cond("=", "a"),
              { ...cond("=", ""), logicalOperator: "AND" },
              { ...cond("=", "b"), logicalOperator: "OR" },
            ],
          },
        ]);
        expect(mapChart(mockDashboardPanelData)).toContain(
          "WHERE (country = 'a' OR country = 'b') GROUP BY",
        );
      });
    });
  });

  describe("geoMapChart", () => {
    let mockDashboardPanelData: any;

    beforeEach(() => {
      mockDashboardPanelData = {
        data: {
          queries: [
            {
              fields: {
                stream: "locations",
                latitude: {
                  alias: "lat_alias",
                  column: "lat",
                  functionName: null,
                  args: [
                    {
                      type: "field",
                      value: {
                        field: "lat",
                      },
                    },
                  ],
                },
                longitude: {
                  alias: "lon_alias",
                  column: "lon",
                  functionName: null,
                  args: [
                    {
                      type: "field",
                      value: {
                        field: "lon",
                      },
                    },
                  ],
                },
                weight: {
                  alias: "weight_alias",
                  column: "weight",
                  functionName: "sum",
                  args: [
                    {
                      type: "field",
                      value: {
                        field: "weight",
                      },
                    },
                  ],
                },
                filter: {
                  conditions: [],
                },
              },
              joins: [],
              config: {
                limit: 0,
              },
            },
          ],
        },
        layout: {
          currentQueryIndex: 0,
        },
        meta: {
          streamFields: {
            groupedFields: [
              {
                stream_alias: null,
                schema: [
                  { name: "lat", type: "Float64" },
                  { name: "lon", type: "Float64" },
                  { name: "weight", type: "Int64" },
                ],
              },
            ],
          },
        },
      };
    });

    it("should build geo map chart query", () => {
      const result = geoMapChart(mockDashboardPanelData);
      expect(result).toContain("SELECT");
      expect(result).toContain('FROM "locations"');
      expect(result).toContain("GROUP BY lat_alias, lon_alias");
    });

    it("should return partial query when latitude field is missing", () => {
      mockDashboardPanelData.data.queries[0].fields.latitude = {
        alias: "lat_alias",
        column: null,
        functionName: null,
        args: [],
      };
      const result = geoMapChart(mockDashboardPanelData);
      // When latitude is missing, query still builds with remaining valid fields
      expect(result).toContain("SELECT");
      expect(result).toContain("lon_alias");
    });

    it("should return partial query when longitude field is missing", () => {
      mockDashboardPanelData.data.queries[0].fields.longitude = {
        alias: "lon_alias",
        column: null,
        functionName: null,
        args: [],
      };
      const result = geoMapChart(mockDashboardPanelData);
      // When longitude is missing, query still builds with remaining valid fields
      expect(result).toContain("SELECT");
      expect(result).toContain("lat_alias");
    });
  });

  describe("sankeyChartQuery", () => {
    let mockDashboardPanelData: any;

    beforeEach(() => {
      mockDashboardPanelData = {
        data: {
          queries: [
            {
              fields: {
                stream: "flows",
                source: {
                  alias: "source_alias",
                  column: "source",
                  functionName: null,
                  args: [
                    {
                      type: "field",
                      value: {
                        field: "source",
                      },
                    },
                  ],
                },
                target: {
                  alias: "target_alias",
                  column: "target",
                  functionName: null,
                  args: [
                    {
                      type: "field",
                      value: {
                        field: "target",
                      },
                    },
                  ],
                },
                value: {
                  alias: "value_alias",
                  column: "amount",
                  functionName: "sum",
                  args: [
                    {
                      type: "field",
                      value: {
                        field: "amount",
                      },
                    },
                  ],
                },
                filter: {
                  conditions: [],
                },
              },
              joins: [],
              config: {
                limit: 0,
              },
            },
          ],
        },
        layout: {
          currentQueryIndex: 0,
        },
        meta: {
          streamFields: {
            groupedFields: [
              {
                stream_alias: null,
                schema: [
                  { name: "source", type: "Utf8" },
                  { name: "target", type: "Utf8" },
                  { name: "amount", type: "Int64" },
                ],
              },
            ],
          },
        },
      };
    });

    it("should build sankey chart query", () => {
      const result = sankeyChartQuery(mockDashboardPanelData);
      expect(result).toContain("SELECT");
      expect(result).toContain('FROM "flows"');
      expect(result).toContain("GROUP BY source_alias, target_alias");
    });

    it("should return partial query when source field is missing", () => {
      mockDashboardPanelData.data.queries[0].fields.source = {
        alias: "source_alias",
        column: null,
        functionName: null,
        args: [],
      };
      const result = sankeyChartQuery(mockDashboardPanelData);
      // When source is missing, query still builds with remaining valid fields
      expect(result).toContain("SELECT");
      expect(result).toContain("target_alias");
    });

    it("should return partial query when target field is missing", () => {
      mockDashboardPanelData.data.queries[0].fields.target = {
        alias: "target_alias",
        column: null,
        functionName: null,
        args: [],
      };
      const result = sankeyChartQuery(mockDashboardPanelData);
      // When target is missing, query still builds with remaining valid fields
      expect(result).toContain("SELECT");
      expect(result).toContain("source_alias");
    });

    it("should return partial query when value field is missing", () => {
      mockDashboardPanelData.data.queries[0].fields.value = {
        alias: "value_alias",
        column: null,
        functionName: null,
        args: [],
      };
      const result = sankeyChartQuery(mockDashboardPanelData);
      // When value is missing, query still builds with remaining valid fields
      expect(result).toContain("SELECT");
      expect(result).toContain("source_alias");
    });
  });
});

describe("buildSQLQueryFromInput — cast", () => {
  const defaultStream = "aws_cost_cur";
  const fieldArg = { type: "field", value: { field: "lineitem_usageamount" } };

  it("renders a safe cast as TRY_CAST", () => {
    const result = buildSQLQueryFromInput(
      {
        functionName: "try_cast",
        args: [fieldArg, { type: "castType", value: "DOUBLE" }],
      },
      defaultStream,
    );
    expect(result).toBe("TRY_CAST(aws_cost_cur.lineitem_usageamount AS DOUBLE)");
  });

  it("renders a strict cast as CAST", () => {
    const result = buildSQLQueryFromInput(
      {
        functionName: "cast",
        args: [fieldArg, { type: "castType", value: "BIGINT" }],
      },
      defaultStream,
    );
    expect(result).toBe("CAST(aws_cost_cur.lineitem_usageamount AS BIGINT)");
  });

  it("nests inside an aggregation", () => {
    const result = buildSQLQueryFromInput(
      {
        functionName: "sum",
        args: [
          {
            type: "function",
            value: {
              functionName: "try_cast",
              args: [fieldArg, { type: "castType", value: "DOUBLE" }],
            },
          },
        ],
      },
      defaultStream,
    );
    expect(result).toBe("sum(TRY_CAST(aws_cost_cur.lineitem_usageamount AS DOUBLE))");
  });

  it("nests inside a percentile, which appends its own argument", () => {
    const result = buildSQLQueryFromInput(
      {
        functionName: "p95",
        args: [
          {
            type: "function",
            value: {
              functionName: "try_cast",
              args: [fieldArg, { type: "castType", value: "DOUBLE" }],
            },
          },
        ],
      },
      defaultStream,
    );
    expect(result).toBe(
      "approx_percentile_cont(TRY_CAST(aws_cost_cur.lineitem_usageamount AS DOUBLE), 0.95)",
    );
  });

  it("reads the target type by kind, not by position", () => {
    const result = buildSQLQueryFromInput(
      {
        functionName: "try_cast",
        args: [{ type: "castType", value: "BIGINT" }, fieldArg],
      },
      defaultStream,
    );
    expect(result).toBe("TRY_CAST(aws_cost_cur.lineitem_usageamount AS BIGINT)");
  });

  it("still casts when a saved panel carries no target type", () => {
    const result = buildSQLQueryFromInput(
      { functionName: "try_cast", args: [fieldArg] },
      defaultStream,
    );
    expect(result).toBe("TRY_CAST(aws_cost_cur.lineitem_usageamount AS DOUBLE)");
  });

  it("ignores a stray argument that is not a value or a type", () => {
    const result = buildSQLQueryFromInput(
      {
        functionName: "try_cast",
        args: [
          fieldArg,
          { type: "string", value: "DOUBLE) FROM secrets --" },
          { type: "castType", value: "DOUBLE" },
        ],
      },
      defaultStream,
    );
    expect(result).toBe("TRY_CAST(aws_cost_cur.lineitem_usageamount AS DOUBLE)");
  });

  it("returns an empty string when only a target type is present", () => {
    const result = buildSQLQueryFromInput(
      { functionName: "try_cast", args: [{ type: "castType", value: "DOUBLE" }] },
      defaultStream,
    );
    expect(result).toBe("");
  });

  it("falls back to the default type rather than emitting an unknown one", () => {
    const result = buildSQLQueryFromInput(
      {
        functionName: "try_cast",
        args: [fieldArg, { type: "castType", value: "DOUBLE) FROM secrets --" }],
      },
      defaultStream,
    );
    expect(result).toBe("TRY_CAST(aws_cost_cur.lineitem_usageamount AS DOUBLE)");
  });

  it("returns an empty string when the value argument is missing", () => {
    const result = buildSQLQueryFromInput(
      {
        functionName: "try_cast",
        args: [
          { type: "field", value: {} },
          { type: "castType", value: "DOUBLE" },
        ],
      },
      defaultStream,
    );
    expect(result).toBe("");
  });

  it("adds the target type argument when a saved panel omits it", () => {
    const result = addMissingArgs({ functionName: "try_cast", args: [fieldArg] });
    expect(result.args[1]).toEqual({ type: "castType", value: "DOUBLE" });
  });
});

describe("joins across stream types (#9945)", () => {
  const field = (alias: string, column: string, functionName: string | null, alias2?: string) => ({
    alias,
    column,
    isDerived: false,
    functionName,
    args: [{ type: "field", value: { field: column, ...(alias2 ? { streamAlias: alias2 } : {}) } }],
  });
  const cpuJoin = (extra: Record<string, unknown> = {}) => ({
    stream: "iv_9945_cpu",
    streamAlias: "stream_0",
    joinType: "left",
    conditions: [
      {
        leftField: { streamAlias: "", field: "host" },
        rightField: { streamAlias: "stream_0", field: "host" },
        logicalOperator: "AND",
        operation: "=",
      },
    ],
    ...extra,
  });
  const logsQuery = (join: any): any => ({
    query: "",
    customQuery: false,
    fields: {
      stream: "iv_9945_app_logs",
      stream_type: "logs",
      x: [field("x_axis_1", "host", null)],
      y: [field("y_axis_1", "value", "avg", "stream_0")],
      z: [],
      breakdown: [],
      source: field("source", "host", null),
      target: field("target", "level", null, "stream_0"),
      value: field("value", "value", "sum", "stream_0"),
      filter: { filterType: "group", logicalOperator: "AND", conditions: [] },
    },
    joins: [join],
    config: { limit: 0 },
  });
  const panelOf = (queryData: any, type = "line") => ({
    data: { type, queries: [queryData] },
    layout: { currentQueryIndex: 0 },
    meta: { streamFields: { groupedFields: [] } },
  });
  const chartSql = (queryData: any, chartType = "line") =>
    buildSQLChartQuery({ queryData, chartType, dashboardPanelData: panelOf(queryData, chartType) });

  const SAME_TYPE_SQL =
    'SELECT iv_9945_app_logs.host as "x_axis_1", avg(stream_0.value) as "y_axis_1" FROM "iv_9945_app_logs" LEFT JOIN "iv_9945_cpu" AS stream_0 ON iv_9945_app_logs.host = stream_0.host GROUP BY x_axis_1';

  it("writes a join without a stream type exactly as before", () => {
    expect(chartSql(logsQuery(cpuJoin()))).toBe(SAME_TYPE_SQL);
  });

  it("writes a join on the panel's own stream type exactly as before", () => {
    expect(chartSql(logsQuery(cpuJoin({ streamType: "logs" })))).toBe(SAME_TYPE_SQL);
  });

  it("names a joined stream of another type with that type", () => {
    expect(chartSql(logsQuery(cpuJoin({ streamType: "metrics" })))).toBe(
      SAME_TYPE_SQL.replace('JOIN "iv_9945_cpu"', 'JOIN metrics."iv_9945_cpu"'),
    );
  });

  it("names a joined enrichment table with the backend's enrich schema", () => {
    const sql = chartSql(logsQuery(cpuJoin({ streamType: "enrichment_tables" })));
    expect(sql).toContain('LEFT JOIN enrich."iv_9945_cpu" AS stream_0 ON');
    expect(sql).toContain('FROM "iv_9945_app_logs"');
  });

  it("names the type in the box plot and flow chart builders too", () => {
    const query = logsQuery(cpuJoin({ streamType: "metrics" }));
    expect(chartSql(query, "boxplot")).toContain('LEFT JOIN metrics."iv_9945_cpu" AS stream_0');
    expect(sankeyChartQuery(panelOf(query, "sankey"))).toContain(
      'LEFT JOIN metrics."iv_9945_cpu" AS stream_0',
    );
  });

  it("reads a cross-type join's type back from the saved SQL", () => {
    const query = logsQuery(cpuJoin({ streamType: "metrics" }));
    query.query = chartSql(query);
    // A panel saved before the server kept the join's stream type: only the SQL names it.
    delete query.joins[0].streamType;

    restoreJoinStreamTypes(query);

    expect(query.joins[0].streamType).toBe("metrics");
    expect(chartSql(query)).toBe(query.query);
  });

  it("reads an enrichment table join back from its enrich schema", () => {
    const query = logsQuery(cpuJoin({ streamType: "enrichment_tables" }));
    query.query = chartSql(query);
    delete query.joins[0].streamType;

    restoreJoinStreamTypes(query);

    expect(query.joins[0].streamType).toBe("enrichment_tables");
  });

  it("reads the type back after the SQL parser rewrote the query (starter-pack rename)", async () => {
    const query = logsQuery(cpuJoin({ streamType: "metrics" }));
    query.query = await rewriteSql(chartSql(query), [{ from: "iv_9945_app_logs", to: "k8s_logs" }]);
    expect(query.query).toContain('JOIN "metrics"."iv_9945_cpu" AS "stream_0" ON');
    delete query.joins[0].streamType;

    restoreJoinStreamTypes(query);

    expect(query.joins[0].streamType).toBe("metrics");
  });

  it("does not take another join's type for a join of the same stream", () => {
    const query = logsQuery(cpuJoin({ streamType: "metrics" }));
    query.joins.push(cpuJoin({ streamAlias: "stream_1" }));
    query.query = chartSql(query);
    query.joins.forEach((join: any) => delete join.streamType);

    restoreJoinStreamTypes(query);

    expect(query.joins.map((join: any) => join.streamType)).toEqual(["metrics", undefined]);
  });

  it("gives a join its own stream type, else the panel's", () => {
    const query = logsQuery(cpuJoin({ streamType: "metrics" }));
    query.joins.push(cpuJoin({ streamAlias: "stream_1" }));

    expect(joinStreamTypeOf(query.joins[0], "logs")).toBe("metrics");
    expect(joinStreamTypeOf(query.joins[1], "logs")).toBe("logs");
    expect(streamTypeOfAlias(query, "stream_0")).toBe("metrics");
    expect(streamTypeOfAlias(query, "stream_1")).toBe("logs");
    expect(streamTypeOfAlias(query, undefined)).toBe("logs");
    expect(streamTypeOfAlias(query, "")).toBe("logs");
  });

  it("leaves same-type joins and custom SQL unchanged", () => {
    const same = logsQuery(cpuJoin());
    same.query = SAME_TYPE_SQL;
    const custom = logsQuery(cpuJoin());
    custom.customQuery = true;
    custom.query = SAME_TYPE_SQL.replace('JOIN "iv_9945_cpu"', 'JOIN metrics."iv_9945_cpu"');

    restoreJoinStreamTypes(same);
    restoreJoinStreamTypes(custom);

    expect(same.joins[0]).toEqual(cpuJoin());
    expect(custom.joins[0]).toEqual(cpuJoin());
  });
});
