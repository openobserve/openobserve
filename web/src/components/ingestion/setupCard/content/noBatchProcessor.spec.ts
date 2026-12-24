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
import type { DataSourceCardBuilder } from "../registry";

const SUBS = { url: "https://o2.example.com", org: "acme", token: "acme-ingest-token-0001" };

const modules = import.meta.glob<{ default?: DataSourceCardBuilder }>(["./*.ts", "!./*.spec.ts"], {
  eager: true,
});

// Matches the JSON text of a card, where a newline is spelled \\n.
const BATCH_PROCESSOR = /\\n {2}batch:|processors: \[[^\]]*\bbatch\b/;

// Every exporter in these cards batches; vCenter metrics already arrive as one request per scrape.
const BATCHING_CARDS = [
  "clickhouse",
  "documentdb",
  "mariadb",
  "mongodb",
  "mysql",
  "nvidiaDcgm",
  "oracle",
  "postgres",
  "redis",
  "sqlServer",
  "vmware",
];
const UNBATCHED = ["vmware otlp_http/metrics"];

/** Every string in a card, so configs are read as the user copies them. */
const strings = (v: unknown): string[] =>
  typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];

/** `[id, settings]` of each OTLP exporter in a config; an otlp receiver has no endpoint at this level. */
const exporters = (config: string) =>
  [...config.matchAll(/^ {2}(otlp\S*):\n((?: {4}.*(?:\n|$))+)/gm)]
    .map(([, id, body]) => [id, body] as const)
    .filter(([, body]) => /^ {4}(?:logs_)?endpoint:/m.test(body));

describe("setup card collector configs", () => {
  it("batch in the exporter, except Cassandra, whose pinned collector cannot", () => {
    const usingProcessor = Object.entries(modules)
      .filter(([, m]) => m.default && BATCH_PROCESSOR.test(JSON.stringify(m.default(SUBS, gt))))
      .map(([path]) => path);
    expect(usingProcessor).toEqual(["./cassandra.ts"]);
  });

  it.each(BATCHING_CARDS)("%s: every exporter batches in its sending queue", (card) => {
    const found = strings(modules[`./${card}.ts`].default!(SUBS, gt)).flatMap(exporters);
    expect(found.length).toBeGreaterThan(0);
    const unbatched = found
      .filter(([, body]) => !/^ {4}sending_queue:\n(?: {6}.*\n)* {6}batch:/m.test(body))
      .map(([id]) => `${card} ${id}`);
    expect(unbatched.filter((e) => !UNBATCHED.includes(e))).toEqual([]);
  });

  it.each(["mariadb", "mysql", "postgres", "sqlServer"])(
    "%s: both exporters keep the database monitoring batch size and timeout",
    (card) => {
      const found = strings(modules[`./${card}.ts`].default!(SUBS, gt)).flatMap(exporters);
      expect(new Set(found.map(([id]) => id)).size).toBe(2);
      for (const [id, body] of found)
        expect(body, id).toContain(
          "      batch:\n        flush_timeout: 5s\n        min_size: 512\n",
        );
    },
  );
});
