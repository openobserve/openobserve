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

import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { defineComponent, h, type PropType } from "vue";
import { createMemoryHistory, createRouter, RouterView } from "vue-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { DatabasesResponse } from "@/services/db_monitoring";

vi.mock("vuex", () => ({
  useStore: () => ({
    state: {
      selectedOrganization: { identifier: "acme" },
      zoConfig: { database_monitoring_enabled: true },
      theme: "light",
    },
    dispatch: vi.fn(),
  }),
}));

vi.mock("@/services/db_monitoring", () => ({
  default: {
    getBadges: vi.fn(),
    getDatabases: vi.fn(),
    getInstanceMetrics: vi.fn(),
    getInstances: vi.fn(),
  },
}));

vi.mock("@/composables/useStreams", () => ({
  default: () => ({ getStreams: vi.fn().mockResolvedValue({ list: [] }) }),
}));

const { default: dbMonitoringService } = await import("@/services/db_monitoring");
const { queryClient } = await import("@/composables/query/queryClient");
const { default: DbmShell } = await import("./DbmShell.vue");
const { default: DatabasesPage } = await import("./DatabasesPage.vue");

const service = dbMonitoringService as unknown as Record<string, ReturnType<typeof vi.fn>>;

/** One application-traced MongoDB server: the client vantage is NOT zero, so no fallback fires. */
const databasesResponse = (): DatabasesResponse => ({
  hits: [
    {
      db_system: "mongodb",
      db_instance: "127.0.0.1",
      db_namespace: "",
      calls: 100,
      errors: 0,
      total_time_ns: 1_000_000_000,
      p95_ns: 1_000_000,
      calling_services: ["my-app"],
    },
  ],
  baseline_hits: [],
  freshness: { data_through: 1_700_000_000_000_000 },
});

/** The activity sample is capped, and on the reported org its 100 rows were all MySQL sessions. */
const badgesEnvelope = () => ({
  databases: databasesResponse(),
  queries: { total: 7, hits: [] },
  activity: {
    total: 100,
    by_state: [{ state: "active", sessions: 100 }],
    hits: [{ db_system: "mysql", db_instance: "mysql-s2" }],
  },
  deadlocks: { total: 0 },
  blocking: { total: 0, hits: [] },
  table_health: { total: 0 },
});

/** `/instances`: every identity `_o2_dbm_server` holds, whatever feed wrote it. */
const instancesHits = [
  { db_system: "mongodb", db_instance: "127.0.0.1" },
  { db_system: "mssql", db_instance: "mssql-docker" },
  { db_system: "mssql", db_instance: "mssql-rds-style" },
  { db_system: "mysql", db_instance: "mysql-s2" },
];

interface Row {
  rowKey: string;
  db_system: string;
  db_instance: string;
  trafficless?: boolean;
}

const OTableStub = defineComponent({
  name: "OTable",
  props: { data: { type: Array as PropType<Row[]>, default: () => [] } },
  setup: () => () => h("div"),
});

const passthrough = (name: string) =>
  defineComponent({
    name,
    setup:
      (_, { slots }) =>
      () =>
        h("div", slots.default?.()),
  });

const stubs = {
  OTable: OTableStub,
  DbmPageChrome: passthrough("DbmPageChrome"),
  DbmTableToolbar: true,
  DbmScopeFilters: true,
  DbmRowActions: true,
  DbmCoverageLine: true,
  DbmEmptyState: true,
  DbmInstanceHealthCell: true,
  DbmRowChips: true,
  DbmServiceList: true,
  DbmOverlapValue: true,
  DateTime: true,
  ORefreshButton: true,
  OEmptyState: true,
  OTag: true,
  OTruncatedText: true,
  OIcon: true,
  OStatStrip: true,
  OTooltip: true,
};

let wrapper: VueWrapper | null = null;

const mountOverview = async () => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: "/dbm",
        component: DbmShell,
        children: [{ path: "databases", name: "dbmDatabases", component: DatabasesPage }],
      },
    ],
  });
  await router.push({ name: "dbmDatabases", query: { org_identifier: "acme" } });
  await router.isReady();
  wrapper = mount(defineComponent({ render: () => h(RouterView) }), {
    global: { plugins: [router], stubs },
  });
  for (let i = 0; i < 6; i += 1) await flushPromises();
};

const rows = () => wrapper!.findComponent(OTableStub).props("data") as Row[];
const identities = () => rows().map((row) => `${row.db_system}|${row.db_instance}`);

beforeEach(() => {
  vi.clearAllMocks();
  queryClient.clear();
  service.getDatabases.mockImplementation(() => Promise.resolve({ data: databasesResponse() }));
  service.getBadges.mockImplementation(() => Promise.resolve({ data: badgesEnvelope() }));
  service.getInstanceMetrics.mockResolvedValue({ data: { hits: [], streams: [] } });
  service.getInstances.mockResolvedValue({ data: { hits: instancesHits } });
});

afterEach(() => {
  wrapper?.unmount();
  wrapper = null;
});

describe("the Overview lists every instance the server stream names", () => {
  it("adds SQL Server instances the capped activity sample never reached", async () => {
    await mountOverview();
    expect(identities()).toEqual(
      expect.arrayContaining(["mssql|mssql-docker", "mssql|mssql-rds-style"]),
    );
    const sqlServer = rows().filter((row) => row.db_system === "mssql");
    expect(sqlServer.every((row) => row.trafficless)).toBe(true);
  });

  it("renders an instance both sources name exactly once", async () => {
    await mountOverview();
    expect(identities().filter((id) => id === "mysql|mysql-s2")).toHaveLength(1);
    expect(identities().filter((id) => id === "mongodb|127.0.0.1")).toHaveLength(1);
    expect(rows()).toHaveLength(4);
  });

  it("still renders the badge refs when the fleet read fails", async () => {
    service.getInstances.mockRejectedValue(new Error("boom"));
    await mountOverview();
    expect(identities().sort()).toEqual(["mongodb|127.0.0.1", "mysql|mysql-s2"]);
  });
});
