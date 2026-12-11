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

import type { RichCardContent, RichCardStep, RichCardStepVariant } from "../types";
import {
  MARIADB_DBM_PARAMS,
  MYSQL_CONSUMERS_EVENT_SQL,
  MYSQL_DBM_CONSUMERS,
  mariadbCheckSql,
  mariadbDbmSetupConfig,
  mariadbParamsArgsYaml,
  mariadbParamsBitnamiValues,
  mariadbParamsCnf,
  mariadbParamsDockerFlags,
  mariadbParamsRdsJson,
} from "./dbmShared";
import mariadbCard, {
  MARIADB_PREPARE_MANAGED_SQL,
  MARIADB_PREPARE_SQL,
  type MariadbHostingId,
} from "./mariadb";

const SUBS = { url: "https://test.openobserve.ai", org: "test-org", token: "test-ingest-token" };
const card = mariadbCard(SUBS, gt);

const TABS: MariadbHostingId[] = ["self-hosted", "docker", "kubernetes", "rds"];
const LOG_TABS: MariadbHostingId[] = ["self-hosted", "docker"];
const LOCAL_TABS: MariadbHostingId[] = ["self-hosted", "docker", "kubernetes"];
const NETWORK_TABS = TABS.filter((t) => !LOG_TABS.includes(t));

const visible = (c: RichCardContent, tab: MariadbHostingId): RichCardStep[] =>
  c.steps.filter((s) => !s.hostings || s.hostings.includes(tab));
const ids = (tab: MariadbHostingId) => visible(card, tab).map((s) => s.id);
const sid = (tab: MariadbHostingId, base: string) =>
  tab === "self-hosted" ? base : `${base}-${tab}`;
const step = (tab: MariadbHostingId, base: string) =>
  visible(card, tab).find((s) => s.id === sid(tab, base))!;
const variants = (s: RichCardStep) => (s.variants ?? []) as RichCardStepVariant[];
const variant = (s: RichCardStep, id: string) => variants(s).find((v) => v.id === id)!;
const config = (tab: MariadbHostingId) => {
  const s = step(tab, "configure");
  return (variant(s, "linux-amd64") ?? variants(s)[0]).code.raw;
};
const sqlClient = (tab: MariadbHostingId, base: string) =>
  variant(step(tab, base), "sql-client").code.raw;
const chips = (tab: MariadbHostingId) =>
  Object.fromEntries(card.hostings!.find((h) => h.id === tab)!.coverage!.map((c) => [c.id, c]));

describe("the MariaDB card has one tab per hosting", () => {
  it("lists self-hosted, Docker, Kubernetes and RDS, each described, with no Azure or Google Cloud tab", () => {
    expect(card.hostings!.map((h) => h.id)).toEqual(TABS);
    for (const h of card.hostings!) {
      expect(h.descriptionKey, `${h.id} needs a description`).toBeDefined();
      expect(h.icon, `${h.id} needs an icon`).toBeTruthy();
      expect(h.placementHintKey, `${h.id} needs a placement hint`).toBeDefined();
    }
    const rds = gt(card.hostings!.find((h) => h.id === "rds")!.descriptionKey!);
    expect(rds).toContain("Azure Database for MariaDB was retired in September 2025");
    expect(rds).toContain("Google Cloud has no managed MariaDB");
  });

  it("offers Linux, Windows and macOS collectors on the self-hosted tab", () => {
    const machines = card.hostings!.find((h) => h.id === "self-hosted")!.machines!;
    for (const m of ["linux-amd64", "windows-amd64", "darwin-arm64"]) expect(machines).toContain(m);
  });

  it.each(TABS)("%s: turns performance_schema on first, then the same journey", (tab) => {
    expect(ids(tab)).toEqual([
      sid(tab, "params"),
      sid(tab, "prepare"),
      sid(tab, "check"),
      ...(tab === "kubernetes" ? [] : [sid(tab, "quick-install")]),
      sid(tab, "install"),
      sid(tab, "configure"),
      sid(tab, "run"),
      ...(LOG_TABS.includes(tab) ? [sid(tab, "run-service")] : []),
      "verify",
      LOG_TABS.includes(tab) ? "verify-dbm" : "verify-dbm-network",
    ]);
    expect(gt(step(tab, "params").descriptionKey!)).toMatch(/performance_schema \*\*off\*\*/);
  });

  it.each(TABS)("%s: groups the steps into Prepare, Collector and Verify", (tab) => {
    const runs = visible(card, tab)
      .map((s) => s.sectionKey)
      .filter((key, i, all) => i === 0 || all[i - 1] !== key);
    expect(runs).toEqual([
      "dbmSources.pgSectionPrepare",
      "dbmSources.pgSectionCollector",
      "dbmSources.pgSectionVerify",
    ]);
  });

  it("gives every step a unique id and keeps the metrics verify step the only detection anchor", () => {
    const all = card.steps.map((s) => s.id);
    expect(new Set(all).size).toBe(all.length);
    const anchors = card.steps.filter((s) => s.detectionAnchor);
    expect(anchors.map((s) => s.id)).toEqual(["verify"]);
    expect(anchors[0].hostings).toBeUndefined();
  });

  it("pre-selects the container that matches a Docker or Kubernetes hosting", () => {
    const tab = (id: MariadbHostingId) => card.hostings!.find((h) => h.id === id)!;
    expect(tab("docker").defaultMachine).toBe("docker");
    expect(tab("kubernetes").defaultMachine).toBe("kubernetes");
    expect(tab("kubernetes").machines).not.toContain("darwin-arm64");
  });
});

describe("every tab says what it collects and what it cannot", () => {
  it.each(TABS)(
    "%s: the network signals work everywhere, with MariaDB's two gaps on hover",
    (tab) => {
      for (const id of ["metrics", "activity", "top-queries", "blocked-queries", "table-health"])
        expect(chips(tab)[id].state, `${tab} ${id}`).toBe("yes");
      expect(chips(tab).activity.whyKey).toBe("dbmSources.mariadb.coverageWhyActivity");
      expect(chips(tab)["table-health"].whyKey).toBe("dbmSources.mariadb.coverageWhyTableHealth");
    },
  );

  it("marks deadlocks available only where the collector tails the error log, with the reason elsewhere", () => {
    for (const tab of LOG_TABS) expect(chips(tab).deadlocks.state).toBe("yes");
    expect(chips("kubernetes").deadlocks).toMatchObject({
      state: "no",
      whyKey: "dbmSources.pgCoverageWhyK8s",
    });
    expect(chips("rds").deadlocks.state).toBe("no");
    expect(String(chips("rds").deadlocks.why)).toContain("RDS");
  });

  it.each(TABS)("%s: never promises slow statements or executed plans", (tab) => {
    expect(chips(tab)["slow-statements"].state).toBe("no");
    expect(chips(tab)["executed-plans"].state).toBe("no");
  });

  it("links every DBM page, and Deadlocks only where a log is read", () => {
    const links = (id: string) => card.steps.find((s) => s.id === id)!.links!.map((l) => l.id);
    expect(links("verify-dbm")).toContain("deadlocks");
    expect(links("verify-dbm-network")).toEqual([
      "activity",
      "queries",
      "blocking",
      "table-health",
    ]);
    expect(card.steps.find((s) => s.id === "verify-dbm")!.hostings).toEqual(LOG_TABS);
  });
});

describe("the config runs MariaDB's own receivers, never MySQL's", () => {
  it.each(TABS)(
    "%s: every DBM recipe carries a mariadb tag and the events are refiled as mariadb",
    (tab) => {
      const c = config(tab);
      for (const r of [
        "sqlquery/mariadb_locks",
        "sqlquery/mariadb_table_stats",
        "sqlquery/mariadb_index_stats",
      ])
        expect(c).toContain(`${r}:`);
      expect(c).not.toContain("sqlquery/mysql_locks");
      expect(c).not.toContain("'mysql_lock_waits'");
      expect(c).toContain('set(attributes["db.system.name"], "mariadb")');
      expect(c).toContain(
        "receivers: [mysql, sqlquery/mysql_limits]\n      processors: [memory_limiter, resource/mariadb_engine, batch]",
      );
      expect(c).toContain(
        "      - key: db.system.name\n        value: mariadb\n        action: upsert",
      );
    },
  );

  it.each(NETWORK_TABS)("%s: ships no filelog receiver and no log path", (tab) => {
    expect(config(tab)).not.toContain("filelog/mariadb_deadlocks");
    expect(variants(step(tab, "configure")).flatMap((v) => v.inputs ?? [])).toEqual([]);
  });

  it("tails the self-hosted and Docker logs from their own path inputs", () => {
    expect(config("self-hosted")).toContain("include: [{logpath}]");
    expect(config("docker")).toContain("include: [{dockerLogpath}]");
    const winInputs = variant(step("self-hosted", "configure"), "windows-amd64").inputs!;
    expect(winInputs.map((i) => i.id)).toEqual(["winLogpath"]);
  });

  it.each(TABS)("%s: renames {host} to the tab's own input", (tab) => {
    const hostId = step(tab, "configure").inputs![0].id;
    expect(config(tab)).toContain(`endpoint: "{${hostId}}:{port}"`);
    if (hostId !== "host") expect(config(tab)).not.toContain("{host}");
  });

  it("connects to RDS with TLS on every connection, and to local servers in plaintext", () => {
    const rds = config("rds");
    const dsns = rds.match(/datasource: "[^"]+"/g)!;
    expect(dsns.length).toBe(4);
    for (const d of dsns) expect(d).toMatch(/\/\?tls=skip-verify"$/);
    expect(rds.match(/insecure_skip_verify: true/g)?.length).toBe(2);
    for (const tab of LOCAL_TABS) {
      expect(config(tab)).not.toContain("?tls=");
      expect(config(tab).match(/insecure: true/g)?.length).toBe(2);
    }
  });

  it("connects without a default database", () => {
    for (const tab of TABS) {
      expect(config(tab)).not.toContain("{database}");
      expect(config(tab)).not.toMatch(/^ {4}database:/m);
    }
  });

  it("drops exactly the log-file receiver when no log path is given", () => {
    const without = mariadbDbmSetupConfig({ hostId: "host", tls: "disable" });
    expect(without).not.toContain("filelog/");
    expect(without).toContain("sqlquery/mariadb_locks:");
    expect(without).toContain("mysql/dbm_events:");
  });
});

describe("the one-command installer", () => {
  const commands = (tab: MariadbHostingId) =>
    variants(step(tab, "quick-install")).flatMap((v) => [v.code.raw, v.code.masked ?? ""]);

  it("installs MariaDB with --dbm first on every tab that has a host to run it on", () => {
    for (const tab of ["self-hosted", "docker", "rds"] as MariadbHostingId[]) {
      expect(variants(step(tab, "quick-install"))[0].id).toBe("metrics-dbm");
      for (const c of commands(tab)) expect(c).toContain("--db=mariadb");
    }
    expect(ids("kubernetes")).not.toContain("quick-install-kubernetes");
  });

  it("passes --sslmode=require and --log-path=none on RDS only", () => {
    for (const c of commands("rds")) expect(c).toContain("--db=mariadb \\\n  --sslmode=require");
    expect(variant(step("rds", "quick-install"), "metrics-dbm").code.raw).toContain(
      "--dbm \\\n  --log-path=none",
    );
    expect(String(variant(step("rds", "quick-install"), "metrics-dbm").note)).toContain(
      "tails no log",
    );
    for (const tab of LOG_TABS) {
      for (const c of commands(tab)) expect(c).not.toContain("--sslmode");
      expect(variant(step(tab, "quick-install"), "metrics-dbm").code.raw).not.toContain(
        "--log-path=none",
      );
    }
  });
});

describe("MARIADB_DBM_PARAMS is the one source for every parameter rendering", () => {
  const all = MARIADB_DBM_PARAMS.filter((p) => p.scope === "all");
  const logOnly = MARIADB_DBM_PARAMS.filter((p) => p.scope === "log");
  const flag = (name: string) => name.replaceAll("_", "-");

  it("asks for performance_schema, the 4096-byte lengths and the deadlock flag, and nothing MariaDB lacks", () => {
    const byName = Object.fromEntries(MARIADB_DBM_PARAMS.map((p) => [p.name, p.value]));
    expect(byName).toEqual({
      performance_schema: "ON",
      max_digest_length: "4096",
      performance_schema_max_digest_length: "4096",
      performance_schema_max_sql_text_length: "4096",
      innodb_print_all_deadlocks: "ON",
    });
  });

  it("renders every setting and consumer into the config file and the docker flags", () => {
    for (const p of MARIADB_DBM_PARAMS) {
      expect(mariadbParamsCnf()).toContain(`\n${p.name} = ${p.value}`);
      expect(mariadbParamsDockerFlags()).toContain(`--${flag(p.name)}=${p.value}`);
    }
    for (const c of MYSQL_DBM_CONSUMERS) {
      expect(mariadbParamsCnf()).toContain(`performance-schema-consumer-${flag(c.name)} = ON`);
      expect(mariadbParamsDockerFlags()).toContain(
        `--performance-schema-consumer-${flag(c.name)}=ON`,
      );
    }
    expect(mariadbParamsCnf()).toContain("log_error = /var/log/mysql/error.log");
    expect(mariadbParamsCnf()).not.toContain("log_timestamps");
    expect(mariadbParamsCnf()).not.toContain("log_error_verbosity");
  });

  it("leaves the log settings out of the cluster flags", () => {
    for (const rendered of [mariadbParamsArgsYaml(), mariadbParamsBitnamiValues()]) {
      for (const p of all) expect(rendered).toContain(`--${flag(p.name)}=${p.value}`);
      for (const p of logOnly) expect(rendered).not.toContain(flag(p.name));
    }
  });

  it("gives RDS the network settings plus event_scheduler, typed as RDS spells them", () => {
    const rows = JSON.parse(mariadbParamsRdsJson()) as Record<string, string>[];
    expect(rows.map((r) => r.ParameterName)).toEqual([
      ...all.map((p) => p.name),
      "event_scheduler",
    ]);
    const row = (name: string) => rows.find((r) => r.ParameterName === name)!;
    expect(row("performance_schema")).toMatchObject({
      ParameterValue: "1",
      ApplyMethod: "pending-reboot",
    });
    expect(row("event_scheduler")).toMatchObject({
      ParameterValue: "ON",
      ApplyMethod: "immediate",
    });
  });

  it("puts each tab's rendering on its parameters step", () => {
    expect(step("self-hosted", "params").code!.raw).toBe(mariadbParamsCnf());
    expect(step("docker", "params").code!.raw).toContain(mariadbParamsDockerFlags());
    expect(variants(step("kubernetes", "params")).map((v) => v.id)).toEqual([
      "statefulset",
      "bitnami",
    ]);
    expect(step("rds", "params").code!.raw).toContain("--db-parameter-group-name {rdsParamGroup}");
  });
});

describe("the monitoring user", () => {
  it("creates one user with the grants the receivers read, capped at 15 connections", () => {
    expect(MARIADB_PREPARE_SQL).toContain("WITH MAX_USER_CONNECTIONS 15;");
    expect(MARIADB_PREPARE_SQL).toContain(
      "GRANT PROCESS, REPLICATION CLIENT, SLAVE MONITOR ON *.*",
    );
    expect(MARIADB_PREPARE_SQL).toContain("GRANT SELECT ON performance_schema.*");
  });

  it("adds the consumer event on RDS only", () => {
    expect(sqlClient("rds", "prepare")).toBe(MARIADB_PREPARE_MANAGED_SQL);
    expect(MARIADB_PREPARE_MANAGED_SQL).toContain(MYSQL_CONSUMERS_EVENT_SQL);
    for (const tab of LOCAL_TABS) expect(sqlClient(tab, "prepare")).toBe(MARIADB_PREPARE_SQL);
  });

  it("runs the SQL in the tab's own MariaDB shell", () => {
    expect(variant(step("self-hosted", "prepare"), "mariadb").code.raw).toMatch(
      /^mariadb -h \{host\} /,
    );
    expect(variant(step("docker", "prepare"), "docker").code.raw).toContain(
      "MARIADB_ROOT_PASSWORD",
    );
    expect(variant(step("kubernetes", "check"), "kubectl").code.raw).toMatch(
      /^kubectl -n \{mariadbNamespace\} exec -i \{mariadbPod\} /,
    );
    expect(variant(step("rds", "prepare"), "mariadb").code.raw.split("\n")[0]).toContain(
      "--ssl --skip-ssl-verify-server-cert",
    );
  });
});

describe("the self-check names every FAIL's fix", () => {
  const rows = (sql: string) => sql.split("\nUNION ALL\n");

  it.each(TABS)("%s: every row is OK or FAIL with a fix", (tab) => {
    for (const r of rows(sqlClient(tab, "check"))) expect(r).toMatch(/IF\(.+, 'OK', 'FAIL: .+'\)/);
  });

  it("checks performance_schema first, and only variables MariaDB has", () => {
    for (const tab of TABS) {
      const sql = sqlClient(tab, "check");
      expect(rows(sql)[0]).toContain("@@performance_schema = 1");
      expect(sql).not.toContain("@@log_error_verbosity");
      expect(sql).not.toContain("@@log_timestamps");
    }
  });

  it("checks the log settings only where a log is tailed, and the event only on RDS", () => {
    for (const tab of TABS) {
      const sql = sqlClient(tab, "check");
      expect(sql.includes("@@innodb_print_all_deadlocks = 1"), tab).toBe(LOG_TABS.includes(tab));
      expect(sql.includes("enable_consumers"), tab).toBe(tab === "rds");
    }
    expect(mariadbCheckSql({ log: false, event: false })).not.toContain("@@log_error");
  });
});

// Verified on a replica (contrib 0.158.0): the metric is off by default, and instance health reads it for replica lag.
describe("the metrics receiver enables replica lag", () => {
  it.each(TABS)("%s: every configure variant turns mysql.replica.time_behind_source on", (tab) => {
    for (const v of variants(step(tab, "configure")).filter((x) => x.code)) {
      expect(v.code.raw).toMatch(
        /\n( +)mysql\.replica\.time_behind_source:\n\1 {2}enabled: true\n/,
      );
    }
  });
});

// Verified on the rig: without the prep line mysql:8.4 aborts on a root-owned log volume, and mariadb:11.4's 2750 directory hides the log from uid 10001.
describe("the Docker tab readies the error-log volume before the server starts", () => {
  it("prepares mariadblog for mysqld and a collector that is not root, then starts mariadb:11.4", () => {
    const lines = step("docker", "params").code!.raw.split("\n");
    const prep = lines.findIndex((l) =>
      l.startsWith("docker run --rm -v mariadblog:/var/log/mysql "),
    );
    const server = lines.findIndex((l) => l.startsWith("docker run -d "));
    expect(prep).toBeGreaterThanOrEqual(0);
    expect(prep).toBeLessThan(server);
    expect(lines[prep]).toContain("--entrypoint sh mariadb:11.4 ");
    expect(lines[prep]).toContain("install -d -o mysql -g mysql -m 755 /var/log/mysql");
    expect(lines[prep]).toContain("chmod 644 /var/log/mysql/error.log");
    for (const tab of TABS) {
      const run = variant(step(tab, "run"), "docker").code.raw;
      expect(run).not.toContain("--user");
    }
  });
});
