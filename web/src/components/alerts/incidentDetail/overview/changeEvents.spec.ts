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

import { afterEach, describe, expect, it } from "vitest";
import i18n from "@/locales";
import type { DeployMarker } from "@/services/service_versions";
import type { TranslateFn } from "@/types/i18n";
import { setStreamColumns } from "@/views/Infrastructure/kubernetes2/kubernetesFlatten";
import {
  canPlace,
  changeEventsSql,
  deployChanges,
  earliestSignal,
  eventChanges,
  type ClusterEventRow,
} from "./changeEvents";
import { change, MINUTE } from "./overview.fixtures";

const t = i18n.global.t as unknown as TranslateFn;
const place = { cluster: null, namespace: null, node: null, names: [] as string[] };
const COLUMNS = new Set([
  "body_object_kind",
  "body_object_type",
  "body_object_reason",
  "body_object_note",
  "body_object_regarding_kind",
  "body_object_regarding_name",
  "body_object_regarding_namespace",
]);
const row = (over: Partial<ClusterEventRow> = {}): ClusterEventRow => ({
  type: "Warning",
  reason: "BackOff",
  kind: "Pod",
  name: "ledger-1",
  note: "Back-off restarting",
  first_seen: 100,
  ...over,
});

afterEach(() => setStreamColumns(null));

describe("changeEventsSql", () => {
  it("asks only for the workload's own objects in its namespace", () => {
    const sql = changeEventsSql(
      { ...place, namespace: "shop", names: ["ledger"] },
      "k8s_events",
      COLUMNS,
    );
    expect(sql).toContain('FROM "k8s_events"');
    expect(sql).toContain(
      "(body_object_regarding_namespace = 'shop' AND " +
        "(body_object_regarding_name = 'ledger' OR body_object_regarding_name LIKE 'ledger-%'))",
    );
    expect(sql).toContain("min(seen) AS first_seen");
    expect(sql).not.toContain("k8s_cluster");
  });

  it("names the cluster only where the stream has it, and the node by itself", () => {
    const where = { ...place, cluster: "prod", node: "n1" };
    expect(changeEventsSql(where, "s", COLUMNS)).not.toContain("prod");
    const sql = changeEventsSql(where, "s", new Set([...COLUMNS, "k8s_cluster"]));
    expect(sql).toContain("k8s_cluster = 'prod'");
    expect(sql).toContain(
      "((body_object_regarding_kind = 'Node' AND body_object_regarding_name = 'n1'))",
    );
  });

  it("quotes what a label holds", () => {
    const sql = changeEventsSql({ ...place, namespace: "o'neil", names: ["a_b%"] }, "s", COLUMNS);
    expect(sql).toContain("'o''neil'");
    expect(sql).toContain(String.raw`LIKE 'a\_b\%-%'`);
  });

  it("needs a namespace or a node", () => {
    expect(canPlace(place)).toBe(false);
    expect(canPlace({ ...place, namespace: "shop" })).toBe(true);
    expect(canPlace({ ...place, node: "n1" })).toBe(true);
  });
});

describe("eventChanges", () => {
  it("keeps the first time when parts of a search answer one event twice", () => {
    const rows = eventChanges([row(), row({ first_seen: 50 }), row({ first_seen: 70 })]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ at: 50, warning: true, badge: "BackOff" });
  });

  it("falls back to the object's name, and skips rows it cannot read", () => {
    expect(eventChanges([row({ note: "" })])[0].text).toBe("ledger-1");
    expect(eventChanges([row({ reason: "" }), row({ first_seen: NaN })])).toEqual([]);
  });
});

describe("deployChanges", () => {
  const marker = (over: Partial<DeployMarker>) =>
    ({ version: "2.0", at: 50, where_key: "k", provisional: false, ...over }) as DeployMarker;
  const window = { start: 0, end: 100 };

  it("lists builds that started in the window, once per place", () => {
    const rows = deployChanges(
      t,
      [
        marker({ from_version: "1.9" }),
        marker({ from_version: "1.9" }),
        marker({ version: "1.9", at: 90, kind: "rollback" }),
        marker({ version: "1.0", kind: "pre_existing" }),
        marker({ version: "3.0", at: 101 }),
      ],
      "ledger",
      window,
    );
    expect(rows.map((each) => [each.badge, each.at])).toEqual([
      ["Deploy", 50],
      ["Rollback", 90],
    ]);
    expect(rows[0].text).toBe("ledger went from 1.9 to 2.0");
    expect(rows[1].text).toBe("ledger now runs 1.9");
  });
});

describe("earliestSignal", () => {
  const start = 1_000 * MINUTE;
  const at = (minutes: number) => start + minutes * MINUTE;

  it("is the first warning event, not the first event", () => {
    const rows = [
      change("Pulled", at(10)),
      change("Unhealthy", at(90), { warning: true }),
      change("BackOff", at(60), { warning: true }),
    ];
    expect(earliestSignal(rows, start, true)?.badge).toBe("BackOff");
  });

  it("claims no first signal when it was going on already, or older rows were cut", () => {
    const early = change("BackOff", at(1), { warning: true });
    expect(
      earliestSignal([early, change("Oom", at(60), { warning: true })], start, true),
    ).toBeNull();
    expect(earliestSignal([change("Oom", at(60), { warning: true })], start, false)).toBeNull();
    expect(earliestSignal([change("Pulled", at(60))], start, true)).toBeNull();
  });
});
