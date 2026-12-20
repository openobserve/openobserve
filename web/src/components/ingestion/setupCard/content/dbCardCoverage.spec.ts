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

import { gt } from "@/types/i18n";

import type { CardSubstitutions, RichCardContent } from "../types";
import aerospikeCard from "./aerospike";
import cassandraCard from "./cassandra";
import clickhouseCard from "./clickhouse";
import databricksCard from "./databricks";
import documentdbCard from "./documentdb";
import dynamodbCard from "./dynamodb";
import mariadbCard from "./mariadb";
import mongodbCard from "./mongodb";
import mysqlCard from "./mysql";
import oracleCard from "./oracle";
import postgresCard from "./postgres";
import redisCard from "./redis";
import snowflakeCard from "./snowflake";
import sqlServerCard from "./sqlServer";
import zookeeperCard from "./zookeeper";

const SUBS: CardSubstitutions = {
  url: "https://test.openobserve.ai",
  org: "test-org",
  token: "test-ingest-token",
};

const SERVER = ["activity", "top-queries", "blocked-queries", "deadlocks", "table-health"];
const serverNo = SERVER.map((id) => [id, "no"]);

const CARDS: [string, (s: CardSubstitutions, t: typeof gt) => RichCardContent, string[][]][] = [
  ["redis", redisCard, [["metrics", "yes"], ["app-queries", "yes"], ...serverNo]],
  ["cassandra", cassandraCard, [["metrics", "yes"], ["app-queries", "yes"], ...serverNo]],
  ["snowflake", snowflakeCard, [["metrics", "yes"], ["app-queries", "no"], ...serverNo]],
  ["aerospike", aerospikeCard, [["metrics", "yes"], ["app-queries", "no"], ...serverNo]],
  ["zookeeper", zookeeperCard, [["metrics", "yes"], ["app-queries", "no"], ...serverNo]],
  [
    "dynamoDB",
    dynamodbCard,
    [["metrics", "no"], ["logs", "yes"], ["app-queries", "no"], ...serverNo],
  ],
  [
    "databricks",
    databricksCard,
    [["metrics", "no"], ["logs", "yes"], ["app-queries", "no"], ...serverNo],
  ],
];

describe("card-level coverage rows", () => {
  it.each(CARDS)("%s shows what its collector and the backend really deliver", (_, build, want) => {
    const coverage = build(SUBS, gt).coverage!;
    expect(coverage.map((c) => [c.id, c.state])).toEqual(want);
    for (const c of coverage) {
      expect(c.labelKey, c.id).toBeDefined();
      expect(c.whyKey ?? c.why, c.id).toBeTruthy();
    }
  });

  it("names the engine in every not-collected server-side reason", () => {
    const why = (redisCard(SUBS, gt).coverage ?? []).find((c) => c.id === "deadlocks")!.why;
    expect(String(why)).toContain("Redis");
  });

  it("leaves the hosting-tab cards on their per-tab rows", () => {
    const hosted = [
      postgresCard,
      mysqlCard,
      sqlServerCard,
      mongodbCard,
      mariadbCard,
      oracleCard,
      clickhouseCard,
      documentdbCard,
    ];
    for (const build of hosted) {
      const card = build(SUBS, gt);
      expect(card.coverage, card.provider.id).toBeUndefined();
      expect(card.hostings!.every((h) => h.coverage?.length)).toBe(true);
    }
  });
});
