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

// The tab × step matrix, the parameter renderings and the YAML builders are
// covered by setupCard/content/postgres.spec.ts. This file pins the wrapper and
// the CONTRACTS between the shipped collector config and server_vantage.rs:
// the parser keys, regexes and recipe columns the backend reads verbatim.

import { describe, it, expect, vi, afterEach } from "vitest";
import { mount, VueWrapper } from "@vue/test-utils";
import { createStore } from "vuex";
import { createI18n } from "vue-i18n";
import { ref } from "vue";
import Postgres from "./Postgres.vue";
import postgresCard, { type PgHostingId } from "@/components/ingestion/setupCard/content/postgres";
import { getDataSourceCard } from "@/components/ingestion/setupCard/registry";
import type { RichCardStep, RichCardStepVariant } from "@/components/ingestion/setupCard/types";
import { gt } from "@/types/i18n";

const mockEndpoint = ref({
  url: "https://test.openobserve.ai",
  host: "test.openobserve.ai",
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
    selectedOrganization: { identifier: "test-org", name: "Test Organization" },
    userInfo: { email: "test@example.com" },
    organizationData: { organizationPasscode: "test-passcode" },
    theme: "light",
  },
});

const mockI18n = createI18n({ locale: "en", messages: { en: {} } });

const SUBS = {
  url: "https://test.openobserve.ai",
  org: "test-org",
  token: "dGVzdEB0b2tlbg==",
};

const card = postgresCard(SUBS, gt);
const NETWORK_TABS: PgHostingId[] = ["rds", "aurora", "cloud-sql", "alloydb", "azure"];

const step = (id: string): RichCardStep => {
  const found = card.steps.find((s) => s.id === id);
  if (!found) throw new Error(`no step ${id}`);
  return found;
};
const variant = (s: RichCardStep, id: string): RichCardStepVariant => {
  const found = (s.variants ?? []).flatMap((v) => ("variants" in v ? v.variants : [v]));
  const v = found.find((x) => x.id === id);
  if (!v) throw new Error(`no variant ${id} on ${s.id}`);
  return v;
};
// The self-hosted tab ships every recipe, so it is where the parser contracts are read.
const linuxConfig = (id = "configure") => variant(step(id), "linux-amd64").code.raw;
// Collector regexes are RE2: named groups and the inline dot-all flag are spelled differently in JS.
const re2 = (pattern: string) =>
  new RegExp(
    pattern
      .replace(/\\\\/g, "\\")
      .replace(/\(\?P</g, "(?<")
      .replace(/\(\?s\)/g, ""),
    "s",
  );
const quoted = (line: string) => line.slice(line.indexOf("'") + 1, line.lastIndexOf("'"));
const lineWith = (text: string, needle: string) => {
  const line = text.split("\n").find((l) => l.includes(needle));
  if (!line) throw new Error(`no line containing ${needle}`);
  return line;
};

describe("postgresCard builder", () => {
  it("builds the Postgres card metadata", () => {
    expect(card.provider.name).toBe("Postgres");
    expect(card.provider.metaBadges).toEqual(["Metrics", "Logs"]);
    expect(card.detect).toMatchObject({
      streamType: "metrics",
      match: "keyword",
      streamName: "postgresql",
    });
  });

  // The field names are a CONTRACT with server_vantage.rs — the parser
  // canonicalizes on these exact keys, so a rename here silently produces
  // records the backend skips.
  it("ships a Database Monitoring config the ingest parser can read", () => {
    expect(variant(step("prepare"), "psql").code.raw).toContain("pg_monitor");

    const config = linuxConfig();
    expect(config).toContain("sqlquery/pg_blocking");
    expect(config).toContain("filelog/pg_deadlocks");
    expect(config).toContain("pg_blocking_chain");
    expect(config).toContain("blocked_pid");
    expect(config).toContain("blocking_query");
    expect(config).toContain("dl_query_1");
    expect(config).toContain("o2_pg_event");
    expect(config).toContain("stream-name: _o2_dbm_server");
    // filelog tails the WHOLE database log; without the filter every ordinary
    // line lands in _o2_dbm_server too. A processor defined but not listed in
    // the pipeline does nothing, so both are asserted.
    expect(config).toContain("filter/dbm:");
    expect(config).toContain("processors: [memory_limiter, filter/dbm]");
    expect(config).toContain(`Basic ${SUBS.token}`);

    // One merged file runs on one pair of env vars: the metrics receiver reads
    // the same PGUSER/PGPASS as the recipes, so the run command needs nothing else.
    expect(config).toMatch(/username: \$\{env:PGUSER\}/);
    const run = variant(step("run"), "linux-amd64").code.raw;
    expect(run).toContain("--config ./config.yaml");
    expect(run).not.toContain("dbm-config.yaml");
    expect(run).toContain("PGUSER=");
    expect(run).toContain("PGPASS=");
  });

  // Upstream flipped `db.server.query_sample` / `db.server.top_query` to
  // default-OFF at v0.148.0, so the block is the switch. It must be a TOP-LEVEL
  // `events:` on the receiver — nested inside a collection block it is a fatal
  // config error.
  it("ships the receiver's activity and top-query events on, spelled out", () => {
    const configure = step("configure");
    const config = linuxConfig();

    // A same-named `postgresql:` would collide with the metrics receiver in one file.
    expect(config).toContain("postgresql/dbm_events:");
    expect(config).toContain("db.server.query_sample: { enabled: true }");
    expect(config).toContain("db.server.top_query: { enabled: true }");
    expect(config).toContain("top_n_query:");
    expect(config).toContain("query_sample_collection:");
    expect(config).toMatch(/\n {4}events:\n/);

    // Receiver-native events carry no o2_recipe tag, so filter/dbm would drop
    // every one of them; memory_limiter must still be FIRST.
    expect(config).toMatch(/logs\/dbm_events:\n\s+receivers: \[postgresql\/dbm_events\]/);
    const eventsProcessors = config.match(/logs\/dbm_events:[\s\S]*?processors: \[([^\]]+)\]/)![1];
    expect(eventsProcessors).not.toContain("filter/dbm");
    expect(eventsProcessors.startsWith("memory_limiter")).toBe(true);

    const note = String(configure.note);
    expect(note).not.toContain("ZO_DB_MONITORING_ACTIVITY_ENABLED");
    expect(note).not.toContain("ZO_DB_MONITORING_TOP_QUERY_ENABLED");
    expect(note).toMatch(/enabled: true/);
    expect(note).toMatch(/upstream OpenTelemetry Collector Contrib/i);
    expect(note).toMatch(/v0\.148\.0/);
    expect(note).toMatch(/v0\.158\.0/);
    expect(note).toMatch(/OpenObserve collector build does not include/i);
    expect(note).toMatch(/retention/i);

    // Prerequisites travel with the feature: top queries read pg_stat_statements,
    // which must be created AND preloaded, and the self-check names both.
    const prepare = variant(step("prepare"), "psql");
    expect(prepare.code.raw).toContain("pg_stat_statements");
    expect(step("params").code!.raw).toContain("shared_preload_libraries = 'pg_stat_statements'");
    expect(variant(step("check"), "sql-client").code.raw).toContain("pg_stat_statements preloaded");
    // pg_monitor does not include table privileges, so EXPLAIN of a write fails
    // and those plans come back empty — the card must say so.
    expect(String(step("prepare").note)).toMatch(/permission denied/);
    expect(prepare.code.raw).toMatch(/GRANT SELECT, INSERT, UPDATE, DELETE/);

    expect(step("verify-dbm").links!.map((l) => l.label)).toEqual([
      "Activity",
      "Queries",
      "Blocked queries",
      "Deadlocks",
      "Table health",
    ]);
  });

  // `canonicalize_table_stats` and `canonicalize_index_stats` read these exact
  // aliases; a renamed alias ships silent emptiness on the Table health tab.
  it("ships the table and index health recipes with every alias the canonicalizers read", () => {
    const config = linuxConfig();

    expect(config).toContain("sqlquery/pg_table_stats:");
    expect(config).toContain("sqlquery/pg_index_stats:");
    const pipeline = config.split("service:")[1]!;
    expect(pipeline).toContain("sqlquery/pg_table_stats");
    expect(pipeline).toContain("sqlquery/pg_index_stats");
    expect(config).toContain("'pg_table_stats'");
    expect(config).toContain("'pg_index_stats'");

    // The table name arrives in `body`; the index recipe's body carries the
    // DDL and its identity stays in the index_name ATTRIBUTE.
    expect(config).toContain("body_column: table_name");
    expect(config).toContain("body_column: index_def");

    // A column selected but absent from attribute_columns is silently dropped.
    const tableAttrs = config.match(
      /body_column: table_name\s+attribute_columns:\s+\[([^\]]+)\]/,
    )![1];
    for (const alias of [
      "schema_name",
      "total_bytes",
      "heap_bytes",
      "seq_scan",
      "seq_tup_read",
      "idx_scan",
      "n_live_tup",
      "n_dead_tup",
      "n_mod_since_analyze",
      "last_vacuum",
      "last_autovacuum",
      "last_analyze",
      "autovacuum_count",
      "frozen_xid_age",
      "dead_tup_pct",
      "server_address",
      "o2_recipe",
    ]) {
      expect(tableAttrs, `table alias ${alias} must ride as an attribute`).toContain(alias);
    }

    const indexAttrs = config.match(
      /body_column: index_def\s+attribute_columns:\s+\[([^\]]+)\]/,
    )![1];
    for (const alias of [
      "schema_name",
      "table_name",
      "index_name",
      "idx_scan",
      "idx_tup_read",
      "idx_tup_fetch",
      "index_bytes",
      "is_unique",
      "server_address",
      "o2_recipe",
    ]) {
      expect(indexAttrs, `index alias ${alias} must ride as an attribute`).toContain(alias);
    }
  });

  // The read-time deadlock stitch groups on (engine, instance, database); untagged
  // records from two servers fuse into one fabricated event.
  it("tags every server-vantage record with the host, so two servers never fuse", () => {
    const config = linuxConfig();
    expect(config).toMatch(/AS server_address/);
    expect(config).toMatch(/attribute_columns:[\s\S]*server_address/);
    // filelog has no SQL, so it is stamped by an `add` operator.
    expect(config).toMatch(/field: attributes\.server_address/);
    // The host token must resolve on the step that renders the config.
    expect(step("configure").inputs?.map((i) => i.id)).toContain("host");
  });

  // A managed instance exposes no host filesystem, so the log-file signals cannot
  // work there; the tab must say so instead of handing out a log path.
  it.each(NETWORK_TABS)("%s: tells the user the log-file signals are unavailable", (tab) => {
    const configure = step(`configure-${tab}`);
    const note = String(configure.note);
    expect(note).toMatch(/no way to read|not available|cannot|unavailable/i);
    expect(note).toMatch(/log file|log-file|filesystem/i);
    expect(variant(configure, "linux-amd64").code.raw).not.toContain("filelog/");
  });

  it("ships the Postgres logging prerequisites the deadlock parser depends on", () => {
    const params = step("params");
    const conf = params.code!.raw;
    expect(conf).toContain("logging_collector = on");
    expect(conf).toContain("deadlock_timeout = 500ms");
    // %q keeps background workers (checkpointer, autovacuum) parseable.
    expect(conf).toMatch(/log_line_prefix = '%m \[%p\] %q/);
    expect(params.code!.filename).toBe("postgresql.conf");
    expect(String(params.note)).toMatch(/RESTART/);

    // A line formed by this prefix must satisfy the collector's regex_parser;
    // editing either side alone fails here instead of going quiet in production.
    const parser = re2(quoted(lineWith(linuxConfig(), "(?P<pg_pid>")));
    const session =
      "2026-08-10 14:22:31.417 UTC [4242] app_user@shop app=api vxid=5/12 txid=991 line=7 ERROR:  deadlock detected";
    const parsed = parser.exec(session);
    expect(parsed).not.toBeNull();
    expect(parsed!.groups!.pg_pid).toBe("4242");
    expect(parsed!.groups!.pg_severity).toBe("ERROR");
    expect(parsed!.groups!.pg_message).toContain("deadlock detected");
    // A background worker emits no session fields and must still parse.
    const background = "2026-08-10 14:22:31.417 UTC [7] LOG:  checkpoint starting: time";
    expect(parser.exec(background)).not.toBeNull();
  });

  // Real executed plans arrive as `duration: N.NNN ms  plan:` entries with the JSON
  // on continuation lines, pinned against real captured lines (postgres:16.14).
  it("routes a real auto_explain entry to the explain branch and nothing else", () => {
    const config = linuxConfig();

    expect(config).toContain("id: mark_explain");
    expect(config).toMatch(/id: mark_explain\s+field: attributes\.o2_pg_event\s+value: explain/);
    expect(config).toContain("(?P<ae_duration_ms>");
    expect(config).toContain("(?P<ae_plan_json>");
    // A nested value rejects the entire ingest batch, so the plan stays one string.
    expect(config, "the plan must never be json_parser-expanded").not.toContain("json_parser");

    const routeLine = lineWith(config, "ms\\\\s+plan:");
    const route = new RegExp(routeLine.match(/matches "([^"]+)"/)![1].replace(/\\\\/g, "\\"));
    expect(route.test("duration: 0.009 ms  plan:")).toBe(true);
    expect(
      route.test("duration: 0.295 ms  statement: SELECT balance FROM accounts WHERE id = 42;"),
    ).toBe(false);

    const message =
      'duration: 0.009 ms  plan:\n\t{\n\t  "Query Text": "SELECT balance FROM accounts WHERE id = 42;",\n\t  "Plan": {\n\t    "Node Type": "Seq Scan"\n\t  }\n\t}';
    const header = re2(quoted(lineWith(config, "(?P<ae_duration_ms>")));
    expect(header.exec(message)!.groups!.ae_duration_ms).toBe("0.009");
    const planJson = re2(quoted(lineWith(config, "(?P<ae_plan_json>"))).exec(message)!.groups!
      .ae_plan_json;
    expect(() => JSON.parse(planJson)).not.toThrow();
    expect(JSON.parse(planJson)["Plan"]["Node Type"]).toBe("Seq Scan");
  });

  // filter/dbm drops any record whose o2_pg_event is nil OR "other" — every line
  // is stamped "other" before routing, so this runs the SHIPPED condition.
  it("keeps explain rows alive through the shipped filter/dbm condition", () => {
    const config = linuxConfig();
    const condLine = lineWith(config, 'attributes["o2_recipe"] == nil');
    const cond = condLine.trim().replace(/^- '/, "").replace(/'$/, "");
    const dropped = (attrs: Record<string, string>) => {
      const js = cond
        .replace(/attributes\["([^"]+)"\]/g, (_m, k: string) => JSON.stringify(attrs[k] ?? null))
        .replace(/\bnil\b/g, "null")
        .replace(/\band\b/g, "&&")
        .replace(/\bor\b/g, "||");
      // Evaluating the SHIPPED filter expression is the point of this test.
      return eval(js) as boolean;
    };
    expect(dropped({ o2_pg_event: "explain" })).toBe(false);
    expect(dropped({ o2_pg_event: "statement_duration" })).toBe(false);
    expect(dropped({ o2_pg_event: "other" })).toBe(true);
    expect(dropped({})).toBe(true);
    expect(dropped({ o2_recipe: "pg_blocking_chain" })).toBe(false);
    expect(dropped({ o2_pg_event: "deadlock" })).toBe(false);
  });

  // `log_min_duration_statement` writes one `duration: N.NNN ms  statement: …` line
  // per completed statement; the Slowest-calls fallback is built from exactly these.
  it("routes a real statement-duration line to the duration branch and parses it", () => {
    const config = linuxConfig();
    expect(config).toContain("id: mark_duration");
    expect(config).toMatch(
      /id: mark_duration\s+field: attributes\.o2_pg_event\s+value: statement_duration/,
    );
    // An auto_explain entry begins `duration:` too, so the explain route must fire first.
    expect(config.indexOf("output: mark_explain")).toBeGreaterThan(-1);
    expect(config.indexOf("output: mark_explain")).toBeLessThan(
      config.indexOf("output: mark_duration"),
    );

    const re = re2(quoted(lineWith(config, "(?P<stmt_duration_ms>")));
    const m = re.exec(
      "duration: 63.149 ms  statement: SELECT count(*), sum(amount) FROM orders WHERE customer_ref = 'CUST-00879'",
    )!;
    expect(m).not.toBeNull();
    expect(m.groups!.stmt_duration_ms).toBe("63.149");
    expect(m.groups!.stmt_kind).toBe("statement");
    expect(m.groups!.stmt_text).toBe(
      "SELECT count(*), sum(amount) FROM orders WHERE customer_ref = 'CUST-00879'",
    );
    const prepared = re.exec(
      "duration: 1.234 ms  execute s_1: SELECT owner FROM accounts WHERE id = $1",
    )!;
    expect(prepared.groups!.stmt_kind).toBe("execute s_1");
  });

  // 100ms captures the slow tail; 0 logs every statement and -1 reports nothing.
  it("ships log_min_duration_statement with a nonzero recommended threshold", () => {
    const conf = step("params").code!.raw;
    expect(conf).toContain("log_min_duration_statement = 100ms");
    expect(conf).toMatch(/0 logs EVERYTHING/);
    expect(variant(step("check"), "sql-client").code.raw).toContain(
      "SHOW log_min_duration_statement;",
    );
  });

  // The value a reader copies must match the advice printed beside it: with
  // log_analyze on, every statement CONSIDERED pays, so sample_rate is the cost knob.
  it("ships auto_explain values that match the advice printed beside them", () => {
    const explain = step("dbm-auto-explain");
    const conf = explain.code!.raw;
    expect(conf).toContain("auto_explain.sample_rate = 0.01");
    expect(conf).not.toContain("auto_explain.sample_rate = 1.0");
    expect(conf).toContain("auto_explain.log_min_duration = '2s'");
    expect(conf).toContain("auto_explain.log_timing = off");
    expect(String(explain.note)).toMatch(/sample_rate = 0\.01/);
    expect(String(explain.note)).toMatch(/log_min_duration = '2s'/);
  });

  // A managed instance is reached over a network that carries the password and
  // every pg_stat_activity row; `require` fails loudly instead of downgrading.
  it("ships every managed-tab sqlquery datasource with TLS required, not disabled", () => {
    for (const tab of NETWORK_TABS) {
      const config = variant(step(`configure-${tab}`), "linux-amd64").code.raw;
      const datasources = config.split("\n").filter((l) => l.includes("datasource:"));
      expect(datasources.length, tab).toBeGreaterThanOrEqual(3);
      expect(config, tab).not.toContain("sslmode=disable");
      for (const line of datasources) expect(line, tab).toContain("sslmode=require");
    }
  });

  // `pg_blocking_pids()` takes the lock manager's shared state per pid; without the
  // predicate the call count scales with total connections rather than contention.
  it("filters pg_blocking to lock waiters without losing a contract column", () => {
    const config = linuxConfig();
    const blocking = config.slice(
      config.indexOf("sqlquery/pg_blocking:"),
      config.indexOf("filelog/pg_deadlocks:"),
    );
    expect(blocking).toContain("pg_blocking_pids(blocked.pid)");
    expect(blocking).toContain("WHERE blocked.wait_event_type = 'Lock'");
    for (const alias of [
      "AS blocked_pid",
      "AS blocked_query",
      "AS wait_event_type",
      "AS blocking_pid",
      "AS blocking_query",
      "AS server_address",
      "AS o2_recipe",
    ]) {
      expect(blocking, `pg_blocking must still project ${alias}`).toContain(alias);
    }
    expect(blocking).toContain("JOIN pg_stat_activity blocking ON blocking.pid = b.pid");
  });

  // `pg_total_relation_size()` per table per tick is super-linear in schema size; a
  // LIMIT without ORDER BY would make the Table health tab flicker instead.
  it("bounds the table and index stats recipes without a nondeterministic LIMIT", () => {
    const config = linuxConfig();
    const tableStats = config.slice(
      config.indexOf("sqlquery/pg_table_stats:"),
      config.indexOf("sqlquery/pg_index_stats:"),
    );
    const indexStats = config.slice(
      config.indexOf("sqlquery/pg_index_stats:"),
      config.indexOf("postgresql/dbm_events:"),
    );

    expect(tableStats).toContain("LEFT JOIN pg_stat_user_tables s");
    expect(tableStats).toContain("coalesce(s.n_live_tup, 0) > 0");
    // n_live_tup stays 0 until the first ANALYZE, so size from the catalog also qualifies.
    expect(tableStats).toContain("OR pg_total_relation_size(c.oid) > 0");

    const sqlLines = (block: string) =>
      block.split("\n").filter((l) => !l.trim().startsWith("#") && !l.trim().startsWith("--"));
    expect(sqlLines(tableStats).join("\n")).not.toMatch(/\bLIMIT\b/);
    expect(sqlLines(indexStats).join("\n")).not.toMatch(/\bLIMIT\b/);

    expect(tableStats).toContain("collection_interval: 300s");
    expect(indexStats).toContain("collection_interval: 300s");
    expect(tableStats).not.toContain("collection_interval: 60s");
    expect(indexStats).not.toContain("collection_interval: 60s");

    expect(tableStats).toContain("pg_total_relation_size(c.oid)");
    expect(tableStats).toContain("AS n_dead_tup");
    expect(tableStats).toContain("AS dead_tup_pct");
    expect(indexStats).toContain("pg_relation_size(s.indexrelid)");
    expect(indexStats).toContain("AS idx_scan");
  });

  // The receiver's option is `max_open_conn`, singular; the plural is silently ignored.
  it("caps every sqlquery receiver's connections with the singular option name", () => {
    const config = linuxConfig();
    const receivers = config.match(/^ {2}sqlquery\/\w+:/gm) ?? [];
    expect(receivers.length).toBe(3);
    expect(config.match(/^ {4}max_open_conn: 2$/gm)?.length).toBe(receivers.length);
    const keys = config.split("\n").filter((l) => /^\s+[a-z_]+:/.test(l));
    expect(keys.some((l) => l.includes("max_open_conns"))).toBe(false);
  });

  // This collector usually runs on the database host, so an unbounded heap is a
  // second failure on the machine already having the first one.
  it("ships a collector that sheds rather than OOMs the database host", () => {
    const config = linuxConfig();
    expect(config).toContain("memory_limiter:");
    expect(config).toContain("check_interval: 1s");
    expect(config).toContain("limit_mib: 768");
    expect(config).toContain("spike_limit_mib: 192");

    // memory_limiter guards only what is upstream of it, in EVERY pipeline.
    const pipelines = config.split("service:")[1]!.match(/processors: \[([^\]]+)\]/g) ?? [];
    expect(pipelines.length).toBeGreaterThanOrEqual(3);
    for (const list of pipelines) {
      expect(list, `${list} must start with memory_limiter`).toMatch(
        /processors: \[memory_limiter[,\]]/,
      );
    }

    // Unset, both exporter bounds are effectively infinite; checked as SETTING lines.
    const settings = config
      .split("\n")
      .filter((l) => /^\s+[a-z_]+:/.test(l))
      .map((l) => l.trim());
    expect(settings).toContain("sending_queue:");
    expect(settings).toContain("sizer: items");
    expect(settings).toContain("queue_size: 256000");
    expect(settings).toContain("retry_on_failure:");
    expect(settings).toContain("max_elapsed_time: 300s");
  });

  // 15s is a deliberate 4× deviation from upstream's 60s; the comment is what stops
  // an "align with upstream defaults" refactor from reverting cadence and budget.
  it("documents why the top-query cadence deviates from upstream, beside the value", () => {
    const config = linuxConfig();
    const events = config.slice(config.indexOf("postgresql/dbm_events:"));
    expect(events).toContain("collection_interval: 15s");
    expect(events).toContain("max_explain_each_interval: 200");
    expect(events).toMatch(/DELIBERATE DEVIATION FROM UPSTREAM/);
    expect(events).toMatch(/60s/);
    expect(events).toMatch(/max_explain_each_interval/);
    expect(events).toMatch(/48,000/);
    expect(events).toMatch(/1,775/);
    expect(events).toMatch(/query_plan_cache_ttl/);
    expect(events).toMatch(/do NOT/i);
  });

  // The auto_explain step rewrites log_line_prefix to carry `qid=%Q`; the shared
  // parser must accept both prefixes, with and without it.
  it("parses both log_line_prefix shapes, capturing the queryid when present", () => {
    const explain = step("dbm-auto-explain").code!.raw;
    expect(explain).toContain("compute_query_id = on");
    expect(explain).toMatch(/log_line_prefix = .*qid=%Q/);

    const parser = re2(quoted(lineWith(linuxConfig(), "(?P<pg_pid>")));
    const withQid =
      "2026-08-13 02:49:33.262 UTC [497] dbm@dbmlab app=t1probe vxid=16/54 txid=0 line=3 qid=-679379679796231264 LOG:  duration: 0.009 ms  plan:";
    const parsedQid = parser.exec(withQid);
    expect(parsedQid).not.toBeNull();
    expect(parsedQid!.groups!.pg_query_id).toBe("-679379679796231264");
    expect(parsedQid!.groups!.pg_message).toContain("plan:");

    const withoutQid =
      "2026-08-13 02:49:33.262 UTC [497] dbm@dbmlab app=t1probe vxid=16/54 txid=0 line=3 LOG:  duration: 0.009 ms  plan:";
    const parsedPlain = parser.exec(withoutQid);
    expect(parsedPlain).not.toBeNull();
    expect(parsedPlain!.groups!.pg_query_id).toBeUndefined();
    expect(parsedPlain!.groups!.pg_severity).toBe("LOG");

    const background = "2026-08-10 14:22:31.417 UTC [7] LOG:  checkpoint starting: time";
    expect(parser.exec(background)).not.toBeNull();
  });

  // Executor instrumentation on a production primary is the DBA objection; the
  // step stays optional, folded, after the parameters, with its cost stated.
  it("presents auto_explain as optional, after the parameters, with its cost stated", () => {
    const ids = card.steps.map((s) => s.id);
    expect(ids.indexOf("dbm-auto-explain")).toBeGreaterThan(ids.indexOf("params"));

    const explain = step("dbm-auto-explain");
    expect(explain.collapsed).toBe(true);
    const conf = explain.code!.raw;
    expect(conf).toContain("auto_explain.log_format = json");
    expect(conf).toContain("auto_explain.log_analyze = on");
    expect(conf).toContain("auto_explain.log_timing = off");
    expect(conf).toContain("auto_explain.log_buffers = on");
    // Replacing instead of appending silently kills the pg_stat_statements top-query path.
    expect(conf).toContain("shared_preload_libraries = 'pg_stat_statements,auto_explain'");
    // …and only in THIS step, or the optional step stops being optional.
    const paramsConf = step("params").code!.raw;
    expect(paramsConf).toContain("shared_preload_libraries = 'pg_stat_statements'");
    expect(paramsConf).not.toContain("auto_explain");

    const note = String(explain.note);
    expect(note).toMatch(/sample_rate/);
    expect(note).toMatch(/log_min_duration/);
    expect(conf).toMatch(/pg_test_timing|clock/);
    expect(note).not.toContain("ZO_DB_MONITORING_EXPLAIN_ENABLED");
    expect(note).toMatch(/whenever Database Monitoring is enabled/i);
  });

  it("offers the role step in the shell each hosting actually has", () => {
    const prepare = step("prepare");
    expect(prepare.variants?.map((v) => v.id)).toEqual(["psql", "sql-client"]);
    const psql = variant(prepare, "psql").code;
    expect(psql.raw).toContain("psql");
    expect(psql.raw).toContain("CREATE ROLE {user}");
    expect(variant(prepare, "sql-client").code.lang).toBe("sql");
    expect(prepare.variants!.every((v) => !!v.icon)).toBe(true);

    const docker = step("prepare-docker");
    expect(docker.variants?.map((v) => v.id)).toEqual(["docker", "sql-client"]);
    expect(variant(docker, "docker").code.raw).toContain("docker exec");
  });

  it("writes a postgresql receiver config with the org's exporter", () => {
    const configure = step("configure");
    expect(configure.inputs?.map((i) => i.id)).toEqual(["host", "port", "database"]);
    // The log path rides on the variant, so a Windows collector sees a Windows path instead.
    expect(variant(configure, "linux-amd64").inputs?.map((i) => i.id)).toEqual(["logpath"]);
    const config = linuxConfig();
    expect(config).toContain("postgresql:");
    expect(config).toContain("endpoint: {host}:{port}");
    expect(config).toContain(`endpoint: ${SUBS.url}/api/${SUBS.org}`);
    expect(config).toContain(`Basic ${SUBS.token}`);
    expect(step("install").variants?.map((v) => v.id)).toContain("linux-amd64");
  });
});

describe("Postgres.vue", () => {
  let wrapper: VueWrapper<any>;

  afterEach(() => {
    if (wrapper) wrapper.unmount();
  });

  it("renders the shared setup card for the postgres slug", () => {
    expect(getDataSourceCard("postgres", SUBS, gt)?.provider.name).toBe("Postgres");
    wrapper = mount(Postgres, { global: { plugins: [mockStore, mockI18n] } });
    const stub = wrapper.findComponent({ name: "SetupCardRenderer" });
    expect(stub.exists()).toBe(true);
    expect((stub.props("content") as any).provider.name).toBe("Postgres");
  });
});
