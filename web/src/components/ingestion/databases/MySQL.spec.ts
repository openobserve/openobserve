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

import { describe, it, expect, vi, afterEach } from "vitest";
import { mount, VueWrapper } from "@vue/test-utils";
import { createStore } from "vuex";
import { createI18n } from "vue-i18n";
import { ref } from "vue";
import MySQL from "./MySQL.vue";
import mysqlCard from "@/components/ingestion/setupCard/content/mysql";
import { getDataSourceCard } from "@/components/ingestion/setupCard/registry";
import { gt } from "@/types/i18n";

const mockEndpoint = ref({
  url: "https://test.openobserve.ai",
  host: "h",
  port: 443,
  protocol: "https",
  tls: true,
});
vi.mock("@/composables/useIngestion", () => ({
  default: vi.fn(() => ({ endpoint: mockEndpoint })),
}));
vi.mock("@/components/ingestion/setupCard/SetupCardRenderer.vue", () => ({
  default: {
    name: "SetupCardRenderer",
    props: ["content", "subs", "logoUrl", "logoUrlDark"],
    template: '<div data-test="rich-card-stub" />',
  },
}));

const mockStore = createStore({
  state: {
    selectedOrganization: { identifier: "test-org" },
    userInfo: { email: "test@example.com" },
    organizationData: { organizationPasscode: "pc" },
    theme: "light",
  },
});
const mockI18n = createI18n({ locale: "en", messages: { en: {} } });
const SUBS = { url: "https://test.openobserve.ai", org: "test-org", token: "dGVzdEB0b2tlbg==" };

/** The self-hosted tab's Linux config: one file with metrics and every Database Monitoring recipe. */
const selfHostedConfig = () => {
  const configure = mysqlCard(SUBS, gt).steps.find((s) => s.id === "configure")!;
  return configure.variants!.find((v) => v.id === "linux-amd64")!.code.raw;
};

describe("mysqlCard builder", () => {
  it("builds metadata and detects on the mysql metrics streams", () => {
    const card = mysqlCard(SUBS, gt);
    expect(card.provider.name).toBe("MySQL");
    // Logs too: the Database Monitoring receivers ship into the _o2_dbm_server logs stream.
    expect(card.provider.metaBadges).toEqual(["Metrics", "Logs"]);
    expect(card.detect).toMatchObject({
      streamType: "metrics",
      match: "keyword",
      streamName: "mysql",
    });
  });

  // Field names here are a CONTRACT with server_vantage.rs — see the Postgres spec for the same reasoning.
  it("ships a Database Monitoring config the ingest parser can read", () => {
    const card = mysqlCard(SUBS, gt);
    // Without it MySQL keeps only the most recent deadlock, so the self-hosted parameters carry it.
    const params = card.steps.find((s) => s.id === "params")!;
    expect(params.code!.raw).toContain("innodb_print_all_deadlocks = ON");

    const config = selfHostedConfig();
    expect(config).toContain("cat > config.yaml");
    expect(config).toContain("sqlquery/mysql_locks");
    expect(config).toContain("filelog/mysql_deadlocks");
    expect(config).toContain("mysql_lock_waits");
    expect(config).toContain("blocking_query");
    expect(config).toContain("my_trx_side");
    expect(config).toContain("o2_my_event");
    expect(config).toContain("stream-name: _o2_dbm_server");
    // filelog tails the WHOLE error log; a filter defined but not in the pipeline does nothing, so both are pinned.
    expect(config).toContain("filter/dbm:");
    expect(config).toContain("processors: [memory_limiter, filter/dbm]");

    const run = card.steps.find((s) => s.id === "run")!;
    const linuxRun = run.variants!.find((v) => v.id === "linux-amd64")!.code.raw;
    expect(linuxRun).toContain("--config ./config.yaml");
    expect(linuxRun).not.toContain("dbm-config.yaml");
  });

  it("ships the receiver's activity and top-query events on, spelled out", () => {
    const card = mysqlCard(SUBS, gt);
    const configure = card.steps.find((s) => s.id === "configure")!;
    const config = selfHostedConfig();

    expect(config).toContain("mysql/dbm_events:");
    expect(config).toContain("db.server.query_sample: { enabled: true }");
    expect(config).toContain("db.server.top_query: { enabled: true }");
    // MySQL spells it top_query_count and rejects max_rows_per_query inside top_query_collection.
    expect(config).toContain("top_query_count:");
    expect(config).not.toMatch(/top_query_collection:[\s\S]{0,200}max_rows_per_query/);
    // `events:` must be top-level on the receiver; nesting it deeper is a fatal config error.
    expect(config).toMatch(/\n {4}events:\n/);

    // Receiver-native events carry no o2_recipe tag, so their pipeline must bypass filter/dbm.
    expect(config).toMatch(/logs\/dbm_events:\n\s+receivers: \[mysql\/dbm_events\]/);
    expect(config).toMatch(/logs\/dbm_events:[\s\S]*?processors: \[memory_limiter\]/);
    const eventsProcessors = config.match(/logs\/dbm_events:[\s\S]*?processors: \[([^\]]+)\]/)![1];
    expect(eventsProcessors).not.toContain("filter/dbm");

    expect(configure.note).not.toContain("ZO_DB_MONITORING_ACTIVITY_ENABLED");
    expect(configure.note).toMatch(/enabled: true/);
  });

  // mysqlreceiver publishes no max_connections; without this recipe the Databases page has no denominator.
  it("ships a metrics limits recipe whose endpoint column can join", () => {
    const card = mysqlCard(SUBS, gt);
    const config = selfHostedConfig();

    expect(config).toContain("sqlquery/mysql_limits:");
    expect(config).toMatch(/metrics:\n\s+receivers: \[mysql, sqlquery\/mysql_limits\]/);
    expect(config).toContain("metric_name: mysql.connection.max");
    expect(config).toContain("value_column: max_connections");
    expect(config).toContain("data_type: gauge");
    expect(config).toContain("value_type: int");
    expect(config).toMatch(/AS mysql_instance_endpoint/);
    expect(config).toContain("attribute_columns: [mysql_instance_endpoint]");

    // The datasource reads env the run step must therefore set.
    const run = card.steps.find((s) => s.id === "run")!;
    const linuxRun = run.variants!.find((v) => v.id === "linux-amd64")!.code.raw;
    expect(linuxRun).toContain("MYSQL_USER=");
    expect(linuxRun).toContain("MYSQL_PASSWORD=");
  });

  // Same aliases as the Postgres recipes by design: canonicalize_table_stats reads ONE set of names.
  it("ships the table and index health recipes with every alias the canonicalizers read", () => {
    const config = selfHostedConfig();

    expect(config).toContain("sqlquery/mysql_table_stats:");
    expect(config).toContain("sqlquery/mysql_index_stats:");
    const pipeline = config.split("service:")[1]!;
    expect(pipeline).toContain("sqlquery/mysql_table_stats");
    expect(pipeline).toContain("sqlquery/mysql_index_stats");
    expect(config).toContain("'mysql_table_stats'");
    expect(config).toContain("'mysql_index_stats'");
    expect(config).toContain("body_column: table_name");
    expect(config).toContain("body_column: index_def");

    const tableAttrs = config.match(
      /body_column: table_name\s+attribute_columns:\s+\[([^\]]+)\]/,
    )![1];
    for (const alias of [
      "schema_name",
      "total_bytes",
      "heap_bytes",
      "n_live_tup",
      "last_analyze",
      "server_address",
      "o2_recipe",
    ]) {
      expect(tableAttrs, `table alias ${alias} must ride as an attribute`).toContain(alias);
    }
    // InnoDB has no source for dead tuples or xid age; a zeroed column would claim a measurement.
    expect(tableAttrs).not.toContain("dead_tup_pct");
    expect(tableAttrs).not.toContain("frozen_xid_age");

    const indexAttrs = config.match(
      /body_column: index_def\s+attribute_columns:\s+\[([^\]]+)\]/,
    )![1];
    for (const alias of [
      "schema_name",
      "table_name",
      "index_name",
      "idx_scan",
      "index_bytes",
      "is_unique",
      "server_address",
      "o2_recipe",
    ]) {
      expect(indexAttrs, `index alias ${alias} must ride as an attribute`).toContain(alias);
    }
  });

  // Upstream mysqlreceiver defaults to 100 rows per sample, postgresqlreceiver to 1000: the two must not be edited as one.
  it("ships mysqlreceiver's own max_rows_per_query, not the Postgres receiver's", () => {
    const config = selfHostedConfig();
    const events = config.slice(config.indexOf("mysql/dbm_events:"));
    expect(events).toContain("max_rows_per_query: 100");
    expect(events).not.toContain("max_rows_per_query: 1000");
    expect(events).toMatch(/query_sample_collection:\s*\n\s*(?:#[^\n]*\n\s*)*max_rows_per_query/);
    expect(events).toContain("collection_interval: 15s");
    expect(events).toMatch(/DELIBERATE DEVIATION FROM UPSTREAM/);
  });

  // max_open_conn is SINGULAR (the plural is silently ignored), and memory_limiter must lead every pipeline.
  it("caps connections and protects the collector", () => {
    const config = selfHostedConfig();
    const dbmReceivers = (config.match(/^ {2}sqlquery\/\w+:/gm) ?? []).filter(
      (r) => !r.includes("mysql_limits"),
    );
    expect(dbmReceivers.length).toBe(3);
    expect(config.match(/^ {4}max_open_conn: 2$/gm)?.length).toBe(dbmReceivers.length);
    const settings = config
      .split("\n")
      .filter((l) => /^\s+[a-z_]+:/.test(l))
      .map((l) => l.trim());
    expect(settings.some((l) => l.startsWith("max_open_conns"))).toBe(false);

    expect(config).toContain("limit_mib: 768");
    expect(config).toContain("spike_limit_mib: 192");
    const pipelines = config.split("service:")[1]!.match(/processors: \[([^\]]+)\]/g) ?? [];
    expect(pipelines.length).toBe(3);
    for (const list of pipelines) {
      expect(list, `${list} must start with memory_limiter`).toMatch(
        /processors: \[memory_limiter[,\]]/,
      );
    }
    expect(settings).toContain("sizer: items");
    expect(settings).toContain("queue_size: 256000");
    expect(settings).toContain("max_elapsed_time: 300s");
  });

  it("offers the mysql client and a GUI to create the user, with the card's own grants", () => {
    const prepare = mysqlCard(SUBS, gt).steps.find((s) => s.id === "prepare")!;
    expect(prepare.variants?.map((v) => v.id)).toEqual(["mysql", "sql-client"]);
    const mysql = prepare.variants!.find((v) => v.id === "mysql")!.code.raw;
    expect(mysql).toMatch(/^mysql -h \{host\} -P \{port\} -u root -p <<'SQL'/);
    expect(mysql).toContain("CREATE USER IF NOT EXISTS '{user}'@'%'");
    expect(mysql).toContain("WITH MAX_USER_CONNECTIONS 15");
    expect(prepare.variants!.every((v) => !!v.icon)).toBe(true);
  });

  it("writes the config with the org's exporter and the tab's endpoint inputs", () => {
    const configure = mysqlCard(SUBS, gt).steps.find((s) => s.id === "configure")!;
    expect(configure.inputs?.map((i) => i.id)).toEqual(["host", "port"]);
    const config = selfHostedConfig();
    expect(config).toContain('endpoint: "{host}:{port}"');
    expect(config).toContain(`endpoint: ${SUBS.url}/api/${SUBS.org}`);
    expect(config).toContain(`Basic ${SUBS.token}`);
  });
});

describe("MySQL.vue", () => {
  let wrapper: VueWrapper<any>;
  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });
  it("renders the shared card for the mySQL slug", () => {
    expect(getDataSourceCard("mySQL", SUBS, gt)?.provider.name).toBe("MySQL");
    wrapper = mount(MySQL, { global: { plugins: [mockStore, mockI18n] } });
    expect(wrapper.findComponent({ name: "SetupCardRenderer" }).exists()).toBe(true);
  });
});
