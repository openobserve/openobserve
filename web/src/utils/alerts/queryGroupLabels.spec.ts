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
import { promqlByLabels, sqlGroupByLabels } from "./queryGroupLabels";

describe("promqlByLabels", () => {
  it.each([
    ["sum by (svc, le) (rate(m_bucket[5m]))", ["svc", "le"]],
    ["histogram_quantile(0.95, sum by (le, svc) (rate(m_bucket[5m])))", ["svc"]],
  ])("%s groups by %j", (query, labels) => {
    expect(promqlByLabels(query)).toEqual(labels);
  });
});

describe("sqlGroupByLabels", () => {
  it.each([
    ["SELECT a, count(*) FROM s GROUP BY a, b ORDER BY a LIMIT 5;", ["a", "b"]],
    [
      "SELECT 1 FROM s GROUP BY \"svc\", histogram(_timestamp, '1 minute')",
      ["svc", "histogram(_timestamp, '1 minute')"],
    ],
    ["SELECT a FROM s", []],
    ["SELECT a FROM s GROUP BY a UNION ALL SELECT a FROM t", ["a"]],
    ["SELECT a FROM s GROUP BY a, b OFFSET 10", ["a", "b"]],
    ["SELECT a FROM s GROUP BY a -- per a, b", ["a"]],
    [
      "SELECT a, count(*) AS v FROM (SELECT a, t FROM s GROUP BY a, t) AS t WHERE v >= 1 GROUP BY a, b",
      ["a", "b"],
    ],
    ["SELECT a FROM (SELECT a FROM s GROUP BY a, t) AS t", []],
  ])("%s groups by %j", (sql, labels) => {
    expect(sqlGroupByLabels(sql)).toEqual(labels);
  });
});
