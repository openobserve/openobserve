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
  MYSQL_CONSUMERS_EVENT_SQL,
  MYSQL_DBM_CONSUMERS,
  MYSQL_DBM_PARAMS,
  mysqlCheckSql,
  mysqlDbmSetupConfig,
  mysqlParamsArgsYaml,
  mysqlParamsAzCommands,
  mysqlParamsBitnamiValues,
  mysqlParamsCnf,
  mysqlParamsDockerFlags,
  mysqlParamsGcloudFlags,
  mysqlParamsRdsJson,
} from "./dbmShared";
import mysqlCard, { MYSQL_PREPARE_SQL, type MysqlHostingId } from "./mysql";

const SUBS = { url: "https://test.openobserve.ai", org: "test-org", token: "test-ingest-token" };
const card = mysqlCard(SUBS, gt);

const TABS: MysqlHostingId[] = [
  "self-hosted",
  "docker",
  "kubernetes",
  "rds",
  "aurora",
  "cloud-sql",
  "azure",
];
const LOG_TABS: MysqlHostingId[] = ["self-hosted", "docker"];
const MANAGED_TABS: MysqlHostingId[] = ["rds", "aurora", "cloud-sql", "azure"];
const NETWORK_TABS = TABS.filter((t) => !LOG_TABS.includes(t));

const visible = (c: RichCardContent, tab: MysqlHostingId): RichCardStep[] =>
  c.steps.filter((s) => !s.hostings || s.hostings.includes(tab));
const ids = (tab: MysqlHostingId) => visible(card, tab).map((s) => s.id);
/** The id every per-tab step uses; the first tab keeps the bare ids. */
const sid = (tab: MysqlHostingId, base: string) =>
  tab === "self-hosted" ? base : `${base}-${tab}`;
const step = (tab: MysqlHostingId, base: string) =>
  visible(card, tab).find((s) => s.id === sid(tab, base))!;
const variants = (s: RichCardStep) => (s.variants ?? []) as RichCardStepVariant[];
const variant = (s: RichCardStep, id: string) => variants(s).find((v) => v.id === id)!;
/** The tab's config as the Linux collector writes it. */
const config = (tab: MysqlHostingId) => {
  const s = step(tab, "configure");
  return (variant(s, "linux-amd64") ?? variants(s)[0]).code.raw;
};
const sqlClient = (tab: MysqlHostingId, base: string) =>
  variant(step(tab, base), "sql-client").code.raw;

describe("the MySQL card has one tab per hosting", () => {
  it("lists the seven hostings in order, each with a description, icon and placement hint", () => {
    expect(card.hostings!.map((h) => h.id)).toEqual(TABS);
    for (const h of card.hostings!) {
      expect(h.descriptionKey, `${h.id} needs a description`).toBeDefined();
      expect(h.icon, `${h.id} needs an icon`).toBeTruthy();
      expect(h.placementHintKey, `${h.id} needs a placement hint`).toBeDefined();
    }
  });

  it.each(TABS)("%s: shows the same journey in the same order", (tab) => {
    expect(ids(tab)).toEqual([
      sid(tab, "prepare"),
      sid(tab, "params"),
      sid(tab, "check"),
      ...(tab === "kubernetes" ? [] : [sid(tab, "quick-install")]),
      sid(tab, "install"),
      sid(tab, "configure"),
      sid(tab, "run"),
      ...(LOG_TABS.includes(tab) ? [sid(tab, "run-service")] : []),
      "verify",
      LOG_TABS.includes(tab) ? "verify-dbm" : "verify-dbm-network",
    ]);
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
    const tab = (id: MysqlHostingId) => card.hostings!.find((h) => h.id === id)!;
    expect(tab("docker").defaultMachine).toBe("docker");
    expect(tab("kubernetes").defaultMachine).toBe("kubernetes");
    expect(tab("kubernetes").machines).not.toContain("darwin-arm64");
  });
});

describe("every tab says what it collects and what it cannot", () => {
  const chips = (tab: MysqlHostingId) =>
    Object.fromEntries(card.hostings!.find((h) => h.id === tab)!.coverage!.map((c) => [c.id, c]));

  it.each(TABS)("%s: the network signals work everywhere", (tab) => {
    for (const id of ["metrics", "activity", "top-queries", "blocked-queries", "table-health"])
      expect(chips(tab)[id].state, `${tab} ${id}`).toBe("yes");
  });

  it("marks deadlocks available only where the collector tails the error log, with the reason elsewhere", () => {
    for (const tab of LOG_TABS) expect(chips(tab).deadlocks.state).toBe("yes");
    for (const tab of NETWORK_TABS) {
      expect(chips(tab).deadlocks.state, tab).toBe("no");
      expect(chips(tab).deadlocks.whyKey ?? chips(tab).deadlocks.why, tab).toBeTruthy();
    }
    expect(String(chips("rds").deadlocks.why)).toContain("RDS");
    expect(String(chips("azure").deadlocks.why)).toContain("Azure Database for MySQL");
  });

  it.each(TABS)("%s: never promises slow statements or executed plans", (tab) => {
    expect(chips(tab)["slow-statements"]).toMatchObject({
      state: "no",
      whyKey: "dbmSources.mysql.coverageWhySlow",
    });
    expect(chips(tab)["executed-plans"]).toMatchObject({
      state: "no",
      whyKey: "dbmSources.mysql.coverageWhyPlans",
    });
  });

  it("names each receiver's page in the configure step, the log receiver only where it tails one", () => {
    for (const tab of LOG_TABS)
      expect(step(tab, "configure").descriptionKey).toBe("dbmSources.mysql.configureLogDesc");
    for (const tab of NETWORK_TABS)
      expect(step(tab, "configure").descriptionKey).toBe("dbmSources.mysql.configureDesc");
  });

  it("links every DBM page, and Deadlocks only where a log is read", () => {
    const links = (id: string) => card.steps.find((s) => s.id === id)!.links!.map((l) => l.id);
    expect(links("verify-dbm")).toContain("deadlocks");
    expect(links("verify-dbm-network")).not.toContain("deadlocks");
    expect(links("verify-dbm-network")).toEqual([
      "activity",
      "queries",
      "blocking",
      "table-health",
    ]);
  });
});

describe("log-file receivers never leak into hostings without a readable log", () => {
  it.each(NETWORK_TABS)("%s: ships no filelog receiver and no log path", (tab) => {
    expect(config(tab)).not.toContain("filelog/mysql_deadlocks");
    expect(config(tab)).not.toContain("{logpath}");
    expect(variants(step(tab, "configure")).flatMap((v) => v.inputs ?? [])).toEqual([]);
  });

  it("tails the self-hosted and Docker logs from their own path inputs", () => {
    expect(config("self-hosted")).toContain("include: [{logpath}]");
    expect(config("docker")).toContain("include: [{dockerLogpath}]");
    const winInputs = variant(step("self-hosted", "configure"), "windows-amd64").inputs!;
    expect(winInputs.map((i) => i.id)).toEqual(["winLogpath"]);
  });
});

describe("each tab keeps its own endpoint and TLS", () => {
  it.each(TABS)("%s: renames {host} to the tab's own input", (tab) => {
    const hostId = step(tab, "configure").inputs![0].id;
    expect(config(tab)).toContain(`endpoint: "{${hostId}}:{port}"`);
    if (hostId !== "host") expect(config(tab)).not.toContain("{host}");
  });

  it.each(MANAGED_TABS)("%s: every connection uses TLS without certificate verification", (tab) => {
    const c = config(tab);
    const dsns = c.match(/datasource: "[^"]+"/g)!;
    expect(dsns.length).toBe(4);
    for (const d of dsns) expect(d).toMatch(/\/\?tls=skip-verify"$/);
    expect(c.match(/insecure_skip_verify: true/g)?.length).toBe(2);
    expect(c).not.toContain("insecure: true");
  });

  it.each(["self-hosted", "docker", "kubernetes"] as MysqlHostingId[])(
    "%s: connects in plaintext, as the local servers usually allow",
    (tab) => {
      const c = config(tab);
      expect(c).not.toContain("?tls=");
      expect(c.match(/insecure: true/g)?.length).toBe(2);
    },
  );

  it("connects without a default database, so the user needs no privilege on any schema", () => {
    for (const tab of TABS) {
      expect(config(tab)).not.toContain("{database}");
      expect(config(tab)).not.toMatch(/^ {4}database:/m);
    }
  });

  it.each(MANAGED_TABS)("%s: the admin shell connects with --ssl-mode=REQUIRED", (tab) => {
    expect(variant(step(tab, "prepare"), "mysql").code.raw.split("\n")[0]).toContain(
      "--ssl-mode=REQUIRED",
    );
  });
});

describe("the one-command installer uses the tab's TLS", () => {
  const commands = (tab: MysqlHostingId) =>
    variants(step(tab, "quick-install")).flatMap((v) => [v.code.raw, v.code.masked ?? ""]);

  it.each(MANAGED_TABS)("%s: passes --sslmode=require in both variants and says so", (tab) => {
    for (const c of commands(tab)) expect(c).toContain("--db=mysql \\\n  --sslmode=require{flag:");
    expect(step(tab, "quick-install").descriptionKey).toBe("dbmSources.mysql.quickInstallTlsDesc");
  });

  it.each(LOG_TABS)(
    "%s: stays plaintext and tells the user the flag for a TLS-only server",
    (tab) => {
      for (const c of commands(tab)) expect(c).not.toContain("--sslmode");
      expect(step(tab, "quick-install").descriptionKey).toBe(
        "dbmSources.mysql.quickInstallPlainDesc",
      );
    },
  );

  it("tells the installer variants apart, with the no-log caveat only where no log is read", () => {
    for (const tab of LOG_TABS)
      expect(String(variant(step(tab, "quick-install"), "metrics-dbm").note)).not.toContain(
        "tails no log",
      );
    for (const tab of MANAGED_TABS)
      expect(String(variant(step(tab, "quick-install"), "metrics-dbm").note)).toContain(
        "tails no log",
      );
  });

  it("tells the installer to tail no log only on the managed tabs, and only with --dbm", () => {
    for (const tab of MANAGED_TABS) {
      const quick = step(tab, "quick-install");
      expect(variant(quick, "metrics-dbm").code.raw).toContain("--dbm \\\n  --log-path=none");
      expect(variant(quick, "metrics").code.raw).not.toContain("--log-path");
    }
    for (const tab of LOG_TABS)
      expect(variant(step(tab, "quick-install"), "metrics-dbm").code.raw).not.toContain(
        "--log-path=none",
      );
  });
});

describe("MYSQL_DBM_PARAMS is the one source for every parameter rendering", () => {
  const all = MYSQL_DBM_PARAMS.filter((p) => p.scope === "all");
  const logOnly = MYSQL_DBM_PARAMS.filter((p) => p.scope === "log");
  const flag = (name: string) => name.replaceAll("_", "-");

  it("asks for performance_schema, the 4096-byte digest and text lengths, and the deadlock log settings", () => {
    const byName = Object.fromEntries(MYSQL_DBM_PARAMS.map((p) => [p.name, p.value]));
    expect(byName).toMatchObject({
      performance_schema: "ON",
      max_digest_length: "4096",
      performance_schema_max_digest_length: "4096",
      performance_schema_max_sql_text_length: "4096",
      innodb_print_all_deadlocks: "ON",
      log_error_verbosity: "3",
    });
    expect(MYSQL_DBM_CONSUMERS.map((c) => c.name)).toEqual([
      "events_statements_current",
      "events_waits_current",
    ]);
  });

  it("renders every setting and consumer into my.cnf and the docker flags", () => {
    for (const p of MYSQL_DBM_PARAMS) {
      expect(mysqlParamsCnf()).toContain(`\n${p.name} = ${p.value}`);
      expect(mysqlParamsDockerFlags()).toContain(`--${flag(p.name)}=${p.value}`);
    }
    for (const c of MYSQL_DBM_CONSUMERS) {
      expect(mysqlParamsCnf()).toContain(`performance-schema-consumer-${flag(c.name)} = ON`);
      expect(mysqlParamsDockerFlags()).toContain(
        `--performance-schema-consumer-${flag(c.name)}=ON`,
      );
    }
    expect(mysqlParamsCnf()).toContain("log_timestamps = UTC");
  });

  it("leaves the log settings out of the cluster flags, where no collector reads the pod's log", () => {
    for (const rendered of [mysqlParamsArgsYaml(), mysqlParamsBitnamiValues()]) {
      for (const p of all) expect(rendered).toContain(`--${flag(p.name)}=${p.value}`);
      for (const p of logOnly) expect(rendered).not.toContain(flag(p.name));
      for (const c of MYSQL_DBM_CONSUMERS)
        expect(rendered).toContain(`--performance-schema-consumer-${flag(c.name)}=ON`);
    }
  });

  it("gives managed servers the settings plus event_scheduler, and no consumer options they cannot take", () => {
    const rds = mysqlParamsRdsJson();
    const gcloud = mysqlParamsGcloudFlags();
    for (const p of all) {
      expect(rds).toContain(`"ParameterName": "${p.name}"`);
      expect(gcloud).toContain(`${p.name}=${p.value.toLowerCase()}`);
    }
    for (const rendered of [rds, gcloud, mysqlParamsAzCommands()]) {
      expect(rendered).toContain("event_scheduler");
      expect(rendered).not.toContain("performance-schema-consumer");
      for (const p of logOnly) expect(rendered).not.toContain(p.name);
    }
    expect(JSON.parse(rds)).toHaveLength(all.length + 1);
  });

  it("spells RDS booleans 0/1, keeps event_scheduler's ON/OFF enum, and reboots only for static ones", () => {
    const rows = JSON.parse(mysqlParamsRdsJson()) as Record<string, string>[];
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

  it("puts each tab's rendering on its parameters step, with the tab's own inputs", () => {
    expect(step("self-hosted", "params").code!.raw).toBe(mysqlParamsCnf());
    expect(step("docker", "params").code!.raw).toContain(mysqlParamsDockerFlags());
    expect(variants(step("kubernetes", "params")).map((v) => v.id)).toEqual([
      "statefulset",
      "bitnami",
    ]);
    expect(step("rds", "params").code!.raw).toContain("--db-parameter-group-name {rdsParamGroup}");
    expect(step("aurora", "params").code!.raw).toContain("modify-db-cluster-parameter-group");
    expect(step("cloud-sql", "params").code!.raw).toContain(
      `gcloud sql instances patch {cloudSqlInstance} \\\n  --database-flags=${mysqlParamsGcloudFlags()}`,
    );
    expect(step("azure", "params").code!.raw).toContain("-g {azureRg} -s {azureServer}");
  });
});

describe("the monitoring user", () => {
  it("creates one user with exactly the grants the receivers read, capped at 15 connections", () => {
    const grants = MYSQL_PREPARE_SQL.split("\n").filter((l) => l.startsWith("GRANT"));
    expect(grants).toEqual([
      "GRANT PROCESS, REPLICATION CLIENT ON *.* TO '{user}'@'%';",
      "GRANT SELECT ON performance_schema.* TO '{user}'@'%';",
      "GRANT SELECT ON mysql.innodb_table_stats TO '{user}'@'%';",
      "GRANT SELECT ON mysql.innodb_index_stats TO '{user}'@'%';",
      "GRANT REFERENCES ON *.* TO '{user}'@'%';",
    ]);
    expect(MYSQL_PREPARE_SQL).toContain("WITH MAX_USER_CONNECTIONS 15;");
    expect(MYSQL_PREPARE_SQL).toContain("-- GRANT SELECT ON {appDatabase}.*");
  });

  it("adds the consumer event on the managed tabs only", () => {
    for (const tab of MANAGED_TABS)
      expect(sqlClient(tab, "prepare")).toBe(`${MYSQL_PREPARE_SQL}\n${MYSQL_CONSUMERS_EVENT_SQL}`);
    for (const tab of ["self-hosted", "docker", "kubernetes"] as MysqlHostingId[])
      expect(sqlClient(tab, "prepare")).toBe(MYSQL_PREPARE_SQL);
    for (const c of MYSQL_DBM_CONSUMERS) expect(MYSQL_CONSUMERS_EVENT_SQL).toContain(`'${c.name}'`);
  });

  it("carries the user's name from the first step into every credential and check", () => {
    for (const tab of TABS) {
      expect(step(tab, "prepare").inputs!.map((i) => i.id)).toEqual(["user", "appDatabase"]);
      expect(sqlClient(tab, "check")).toContain("'''{user}''@%'");
      for (const v of variants(step(tab, "run")))
        expect(v.code.raw, `${tab} ${v.id}`).toMatch(/MYSQL_USER[=']+\{user\}|\{user\}/);
    }
  });

  it("runs the prepare and check SQL in the tab's own shell", () => {
    expect(variant(step("docker", "prepare"), "docker").code.raw).toMatch(/^docker exec -i mysql /);
    expect(variant(step("kubernetes", "check"), "kubectl").code.raw).toMatch(
      /^kubectl -n \{mysqlNamespace\} exec -i \{mysqlPod\} /,
    );
  });
});

describe("the self-check names every FAIL's fix", () => {
  const rows = (sql: string) => sql.split("\nUNION ALL\n");

  it.each(TABS)("%s: every row is OK or FAIL with a fix", (tab) => {
    for (const r of rows(sqlClient(tab, "check"))) expect(r).toMatch(/IF\(.+, 'OK', 'FAIL: .+'\)/);
  });

  it("checks performance_schema, each consumer, the lengths and both privileges on every tab", () => {
    for (const tab of TABS) {
      const sql = sqlClient(tab, "check");
      expect(sql).toContain("@@performance_schema = 1");
      for (const c of MYSQL_DBM_CONSUMERS) expect(sql).toContain(`WHERE NAME = '${c.name}'`);
      expect(sql.match(/>= 4096/g)?.length).toBe(6);
      expect(sql).toContain("PRIVILEGE_TYPE = 'PROCESS'");
      expect(sql).toContain("TABLE_SCHEMA = 'performance_schema' AND PRIVILEGE_TYPE = 'SELECT'");
    }
  });

  it("checks the log settings only where a log is tailed, and the event only where it is created", () => {
    for (const tab of TABS) {
      const sql = sqlClient(tab, "check");
      expect(sql.includes("@@log_error_verbosity = 3"), tab).toBe(LOG_TABS.includes(tab));
      expect(sql.includes("@@innodb_print_all_deadlocks = 1"), tab).toBe(LOG_TABS.includes(tab));
      expect(sql.includes("enable_consumers"), tab).toBe(MANAGED_TABS.includes(tab));
    }
    expect(mysqlCheckSql({ log: false, event: false })).not.toContain("@@log_error");
  });
});

describe("mysqlDbmSetupConfig", () => {
  it("drops exactly the log-file receiver when no log path is given", () => {
    const withLog = mysqlDbmSetupConfig({ hostId: "host", logPathId: "logpath", tls: "disable" });
    const without = mysqlDbmSetupConfig({ hostId: "host", tls: "disable" });
    expect(withLog).toContain("filelog/mysql_deadlocks:");
    expect(without).not.toContain("filelog/mysql_deadlocks");
    expect(without).toContain("sqlquery/mysql_locks:");
    expect(without).toContain("mysql/dbm_events:");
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
  it("prepares mysqllog for mysqld and a collector that is not root, then starts mysql:8.4", () => {
    const lines = step("docker", "params").code!.raw.split("\n");
    const prep = lines.findIndex((l) =>
      l.startsWith("docker run --rm -v mysqllog:/var/log/mysql "),
    );
    const server = lines.findIndex((l) => l.startsWith("docker run -d "));
    expect(prep).toBeGreaterThanOrEqual(0);
    expect(prep).toBeLessThan(server);
    expect(lines[prep]).toContain("--entrypoint sh mysql:8.4 ");
    expect(lines[prep]).toContain("install -d -o mysql -g mysql -m 755 /var/log/mysql");
    expect(lines[prep]).toContain("chmod 644 /var/log/mysql/error.log");
    for (const tab of TABS) {
      const run = variant(step(tab, "run"), "docker").code.raw;
      expect(run).not.toContain("--user");
    }
  });
});
