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

import type { RichCardStep, RichCardStepVariant } from "../types";
import { MSSQL_TLS, mssqlDbmSetupConfig } from "./dbmShared";
import sqlServerCard, {
  MSSQL_CHECK_AZURE_SQLDB_SQL,
  MSSQL_CHECK_PER_DATABASE_SQL,
  MSSQL_CHECK_SQL,
  MSSQL_PASSWORD_PLACEHOLDER,
  type MssqlHostingId,
  perDatabaseConfigParts,
} from "./sqlServer";

const SUBS = { url: "https://test.openobserve.ai", org: "test-org", token: "test-ingest-token" };
const card = sqlServerCard(SUBS, gt);

const TABS: MssqlHostingId[] = [
  "self-hosted",
  "docker",
  "kubernetes",
  "rds",
  "azure-sql-database",
  "azure-managed-instance",
  "cloud-sql",
];
/** Services that refuse CONNECT ANY DATABASE, so the login gets a user per listed database. */
const PER_DB_TABS: MssqlHostingId[] = ["rds", "azure-sql-database", "cloud-sql"];
const VERIFY_TLS_TABS: MssqlHostingId[] = ["azure-sql-database", "azure-managed-instance"];
const HOSTS: Record<MssqlHostingId, string> = {
  "self-hosted": "host",
  docker: "dockerHost",
  kubernetes: "k8sHost",
  rds: "rdsHost",
  "azure-sql-database": "azureSqlHost",
  "azure-managed-instance": "azureMiHost",
  "cloud-sql": "cloudSqlHost",
};

const visible = (tab: MssqlHostingId): RichCardStep[] =>
  card.steps.filter((s) => !s.hostings || s.hostings.includes(tab));
const sid = (tab: MssqlHostingId, base: string) =>
  tab === "self-hosted" ? base : `${base}-${tab}`;
const step = (tab: MssqlHostingId, base: string) =>
  visible(tab).find((s) => s.id === sid(tab, base));
const variants = (s: RichCardStep) => (s.variants ?? []) as RichCardStepVariant[];
const code = (s: RichCardStep, id: string) => variants(s).find((v) => v.id === id)?.code?.raw ?? "";
const shellCode = (s: RichCardStep) => variants(s)[0].code!.raw;
const configOf = (tab: MssqlHostingId) => code(step(tab, "configure")!, "linux-amd64");
const tabOf = (tab: MssqlHostingId) => card.hostings!.find((h) => h.id === tab)!;

describe("the SQL Server card has one tab per hosting", () => {
  it("lists the seven hostings in order, each with a description and a placement hint", () => {
    expect(card.hostings!.map((h) => h.id)).toEqual(TABS);
    for (const h of card.hostings!) {
      expect(h.descriptionKey, h.id).toBeTruthy();
      expect(h.placementHintKey, h.id).toBeTruthy();
    }
  });

  it("gives every step a unique id", () => {
    const ids = card.steps.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each(TABS)("%s: Prepare, then Collector, then Verify", (tab) => {
    const sections = visible(tab).map((s) => s.sectionKey);
    const order = [
      "dbmSources.pgSectionPrepare",
      "dbmSources.pgSectionCollector",
      "dbmSources.pgSectionVerify",
    ];
    const firstIndex = order.map((k) => sections.indexOf(k));
    expect(firstIndex.every((i) => i >= 0)).toBe(true);
    expect([...firstIndex].sort((a, b) => a - b)).toEqual(firstIndex);
  });
});

describe("where the collector runs", () => {
  it("defaults the self-hosted tab to Windows, and offers Linux and macOS beside it", () => {
    const h = tabOf("self-hosted");
    expect(h.defaultMachine).toBe("windows-amd64");
    expect(h.machines).toEqual(
      expect.arrayContaining(["windows-amd64", "linux-amd64", "linux-arm64", "docker"]),
    );
  });

  it("offers the installer only on Linux and macOS, so Windows is Manual only", () => {
    const modes = Object.fromEntries(card.machines!.map((m) => [m.id, m.modes]));
    expect(modes["windows-amd64"]).toEqual(["manual"]);
    expect(modes["linux-amd64"]).toBeUndefined();
    expect(modes["darwin-arm64"]).toBeUndefined();
  });

  it("has no installer step where install.sh cannot serve the tab: Kubernetes and Azure SQL Database", () => {
    for (const tab of TABS) {
      const quick = step(tab, "quick-install");
      if (tab === "kubernetes" || tab === "azure-sql-database") expect(quick, tab).toBeUndefined();
      else expect(quick?.mode, tab).toBe("auto");
    }
  });

  it("installs with --dbm by default and says what metrics-only and --dbm each collect", () => {
    const quick = step("self-hosted", "quick-install")!;
    expect(variants(quick).map((v) => v.id)).toEqual(["metrics-dbm", "metrics"]);
    expect(code(quick, "metrics-dbm")).toContain("--db=sqlserver");
    expect(code(quick, "metrics-dbm")).toMatch(/--dbm$/);
    expect(code(quick, "metrics")).not.toContain("--dbm");
    const dbmNote = String(variants(quick)[0].note);
    expect(dbmNote).toContain("Deadlocks");
    expect(dbmNote).toContain("Table health");
    expect(String(variants(quick)[1].note)).toContain("No Database Monitoring pages");
  });

  it("puts a systemd unit only on the host tabs; containers restart the collector themselves", () => {
    expect(step("docker", "run-service")).toBeUndefined();
    expect(step("kubernetes", "run-service")).toBeUndefined();
    for (const tab of TABS.filter((t) => t !== "docker" && t !== "kubernetes")) {
      const unit = step(tab, "run-service")!;
      expect(variants(unit).map((v) => v.id)).toEqual(["linux-amd64", "linux-arm64"]);
      expect(code(unit, "linux-amd64")).toContain(`MSSQL_PASSWORD=${MSSQL_PASSWORD_PLACEHOLDER}`);
    }
  });
});

describe("one login block per tab", () => {
  it.each(TABS)(
    "%s: one runnable block, no commented-out statements, nothing about msdb",
    (tab) => {
      const prepare = step(tab, "prepare")!;
      expect(prepare.required).toBe(true);
      expect(prepare.inputs?.map((i) => i.id)).toEqual(["user"]);
      const shell = shellCode(prepare);
      expect(shell.match(/<<'SQL'/g)).toHaveLength(1);
      for (const v of variants(prepare)) {
        const sql = v.code!.raw;
        expect(sql, `${tab}/${v.id}`).not.toMatch(/^\s*--\s*(GRANT|CREATE|USE|ALTER|EXEC)\b/m);
        expect(sql.toLowerCase(), `${tab}/${v.id}`).not.toContain("msdb");
      }
    },
  );

  it("grants CONNECT ANY DATABASE where the server allows it, and a user per listed database where it does not", () => {
    for (const tab of TABS) {
      const sql = code(step(tab, "prepare")!, "sql-client");
      if (PER_DB_TABS.includes(tab)) {
        expect(sql, tab).not.toContain("CONNECT ANY DATABASE");
        const inputs = variants(step(tab, "prepare")!)[0].inputs!.map((i) => i.id);
        expect(inputs, tab).toContain("databases");
      } else {
        expect(sql, tab).toContain("GRANT CONNECT ANY DATABASE TO [{user}];");
      }
    }
  });

  it("splits the databases list into one USE + CREATE USER per database, without EXEC() on a function call", () => {
    for (const tab of ["rds", "cloud-sql"] as const) {
      const sql = code(step(tab, "prepare")!, "sql-client");
      expect(sql).toContain("STRING_SPLIT(N'{databases}', ',')");
      expect(sql).toContain(
        "N'USE ' + QUOTENAME(LTRIM(RTRIM(value))) + N'; CREATE USER [{user}] FOR LOGIN [{user}];'",
      );
      // EXEC('...' + QUOTENAME(x)) is a syntax error (Msg 102); the statement is built in @sql first.
      expect(sql).toContain("EXEC (@sql);");
      expect(sql).not.toMatch(/EXEC\s*\(\s*N?'[^)]*QUOTENAME/);
    }
  });

  it("uses the Azure server roles in master, then creates the user in each database over its own connection", () => {
    const prepare = step("azure-sql-database", "prepare")!;
    const shell = shellCode(prepare);
    expect(shell).toContain("ALTER SERVER ROLE ##MS_ServerStateReader## ADD MEMBER [{user}];");
    expect(shell).toContain("ALTER SERVER ROLE ##MS_DefinitionReader## ADD MEMBER [{user}];");
    expect(shell).not.toContain("GRANT VIEW SERVER STATE");
    expect(shell).toContain("for db in $(echo '{databases}' | tr ',' ' '); do");
    expect(shell).toContain('-d "$db" -b -Q "CREATE USER [{user}] FOR LOGIN [{user}];"');
  });

  it("takes the Cloud SQL user out of CustomerDbRootRole after granting through it", () => {
    const sql = code(step("cloud-sql", "prepare")!, "sql-client");
    expect(sql).toContain("GRANT VIEW SERVER STATE TO [{user}] AS CustomerDbRootRole;");
    expect(sql).toContain("ALTER SERVER ROLE CustomerDbRootRole DROP MEMBER [{user}];");
    expect(sql).not.toContain("CREATE LOGIN");
  });

  it("grants VIEW SERVER PERFORMANCE STATE only on SQL Server 2022 and newer", () => {
    for (const tab of ["self-hosted", "rds", "azure-managed-instance"] as const) {
      const sql = code(step(tab, "prepare")!, "sql-client");
      expect(sql).toContain(
        "IF CAST(SERVERPROPERTY('ProductMajorVersion') AS int) >= 16\n  EXEC('GRANT VIEW SERVER PERFORMANCE STATE TO [{user}]');",
      );
    }
  });

  it("says plainly that no parameter or restart is involved, and where deadlocks come from", () => {
    const desc = gt("dbmSources.sqlserver.prepareDesc");
    expect(desc).toContain("no parameter, no restart");
    expect(desc).toContain("system_health");
    expect(card.steps.some((s) => /param/i.test(s.id))).toBe(false);
  });
});

describe("the self-check runs as the monitoring login", () => {
  it.each(TABS)("%s: OK/FAIL rows from HAS_PERMS_BY_NAME", (tab) => {
    const check = step(tab, "check")!;
    const shell = shellCode(check);
    expect(shell).toContain("-U {user}");
    expect(shell).toContain("HAS_PERMS_BY_NAME");
    expect(shell).not.toContain("{adminUser}");
  });

  it("checks system_health and the deadlock history everywhere but Azure SQL Database", () => {
    expect(MSSQL_CHECK_SQL).toContain("sys.dm_xe_sessions WHERE name = N'system_health'");
    expect(MSSQL_CHECK_SQL).toContain("sys.fn_xe_file_target_read_file(N'system_health*.xel'");
    expect(MSSQL_CHECK_AZURE_SQLDB_SQL).not.toContain("system_health");
    for (const tab of TABS) {
      expect(shellCode(step(tab, "check")!).includes("system_health"), tab).toBe(
        tab !== "azure-sql-database",
      );
    }
  });

  it("names the fix only a permission error has, and says so when the file itself is missing", () => {
    expect(MSSQL_CHECK_SQL).toContain("ERROR_NUMBER() = 300");
    expect(MSSQL_CHECK_SQL).toContain("GRANT VIEW SERVER PERFORMANCE STATE (SQL Server 2022+)");
    expect(MSSQL_CHECK_SQL).toContain("no readable system_health file here");
  });

  it("checks a user in every listed database where CONNECT ANY DATABASE is not allowed", () => {
    expect(MSSQL_CHECK_PER_DATABASE_SQL).toContain("HAS_DBACCESS(d)");
    expect(MSSQL_CHECK_PER_DATABASE_SQL).toContain("STRING_SPLIT(N'{databases}', ',')");
    for (const tab of ["rds", "cloud-sql"] as const) {
      const check = step(tab, "check")!;
      expect(check.inputs?.map((i) => i.id)).toEqual(["databases"]);
      expect(shellCode(check)).toContain("N'user in ' + d");
    }
    expect(step("self-hosted", "check")!.inputs?.map((i) => i.id)).toEqual(["database"]);
  });

  it("runs the Azure SQL Database check once per listed database, with database-scoped permissions", () => {
    const shell = shellCode(step("azure-sql-database", "check")!);
    expect(shell).toContain("for db in $(echo '{databases}' | tr ',' ' '); do");
    expect(shell).toContain('-d "$db"');
    expect(shell).toContain("HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'VIEW DATABASE STATE')");
    expect(shell).toContain("##MS_ServerStateReader##");
  });
});

describe("TLS is explicit on every tab, with the keys the recipes use", () => {
  it.each(TABS)("%s: every datasource carries the tab's encryption keys", (tab) => {
    const config = configOf(tab);
    const datasources = [...config.matchAll(/datasource: "([^"]+)"/g)].map((m) => m[1]);
    expect(datasources.length).toBeGreaterThanOrEqual(5);
    const want = VERIFY_TLS_TABS.includes(tab) ? MSSQL_TLS.verify : MSSQL_TLS.trust;
    for (const ds of datasources) {
      expect(ds.endsWith(want), `${tab}: ${ds}`).toBe(true);
      expect(ds).toContain(`server={${HOSTS[tab]}};port={port}`);
    }
  });

  it("trusts the certificate in sqlcmd (-C) exactly where the collector does", () => {
    for (const tab of TABS) {
      const trusts = !VERIFY_TLS_TABS.includes(tab);
      for (const base of ["prepare", "check"]) {
        expect(/ -C( |$)/m.test(shellCode(step(tab, base)!)), `${tab}/${base}`).toBe(trusts);
      }
    }
  });

  it("asks the installer to verify only where the card verifies", () => {
    for (const tab of TABS) {
      const quick = step(tab, "quick-install");
      if (!quick) continue;
      for (const v of variants(quick)) {
        expect(v.code!.raw.includes("--sslmode=verify-full"), `${tab}/${v.id}`).toBe(
          VERIFY_TLS_TABS.includes(tab),
        );
        expect(v.code!.masked?.includes("--sslmode=verify-full"), `${tab}/${v.id}`).toBe(
          VERIFY_TLS_TABS.includes(tab),
        );
      }
    }
  });

  it("names the TLS choice in the configure note: trust, trust with the provider's CA, or verified", () => {
    const note = (tab: MssqlHostingId) => String(step(tab, "configure")!.note);
    expect(note("self-hosted")).toContain(gt("dbmSources.sqlserver.tlsTrustNote"));
    expect(note("rds")).toContain(gt("dbmSources.sqlserver.tlsManagedTrustNote"));
    expect(note("cloud-sql")).toContain(gt("dbmSources.sqlserver.tlsManagedTrustNote"));
    expect(note("azure-managed-instance")).toContain(gt("dbmSources.sqlserver.tlsVerifyNote"));
  });
});

describe("Azure SQL Database: one receiver set per database", () => {
  const yaml = mssqlDbmSetupConfig({
    hostId: "azureSqlHost",
    tls: "verify",
    azureSqlDatabase: true,
  });

  it("leaves the deadlock receiver out entirely, block and pipeline", () => {
    expect(yaml).not.toContain("mssql_deadlocks");
    expect(configOf("azure-sql-database")).not.toContain("mssql_deadlocks");
  });

  it("suffixes every receiver with the database and points its DSN at that database", () => {
    const { receivers, rest, lists } = perDatabaseConfigParts(yaml);
    const ids = [...receivers.matchAll(/^ {2}(\S+):$/gm)].map((m) => m[1]);
    expect(ids).toEqual([
      "sqlserver/@DB@",
      "sqlquery/mssql_blocking_@DB@",
      "sqlquery/mssql_table_stats_@DB@",
      "sqlquery/mssql_index_stats_@DB@",
      "sqlserver/dbm_events_@DB@",
    ]);
    expect(receivers).not.toContain("{database}");
    expect(receivers.match(/database=@DB@;encrypt=true"/g)).toHaveLength(5);
    expect(rest.startsWith("processors:")).toBe(true);
    expect(lists).toEqual([
      ["sqlserver/"],
      ["sqlquery/mssql_blocking_", "sqlquery/mssql_table_stats_", "sqlquery/mssql_index_stats_"],
      ["sqlserver/dbm_events_"],
    ]);
  });

  it("generates the config from the databases input on every collector machine", () => {
    const configure = step("azure-sql-database", "configure")!;
    expect(configure.inputs?.map((i) => i.id)).toEqual(["azureSqlHost", "port", "databases"]);
    for (const v of variants(configure)) {
      const raw = v.code!.raw;
      expect(raw, v.id).toContain("'{databases}'");
      expect(raw, v.id).toContain(`Basic ${SUBS.token}`);
      expect(v.code!.masked, v.id).not.toContain(SUBS.token);
      if (v.id === "windows-amd64") {
        expect(v.code!.lang).toBe("powershell");
        expect(raw).toContain("Set-Content -Path config.yaml -Value $cfg");
      } else {
        expect(v.code!.lang).toBe("bash");
        expect(raw).toContain("sed \"s/@DB@/$db/g\" <<'EOF'");
        expect(raw).toContain("} > config.yaml");
      }
    }
  });
});

describe("every tab says what it collects", () => {
  it.each(TABS)("%s: every unavailable signal carries its reason", (tab) => {
    for (const c of tabOf(tab).coverage!) {
      if (c.state !== "yes") expect(c.whyKey ?? c.why, `${tab}/${c.id}`).toBeTruthy();
    }
  });

  it("reads deadlocks from system_health over SQL everywhere but Azure SQL Database", () => {
    const deadlocks = (tab: MssqlHostingId) =>
      tabOf(tab).coverage!.find((c) => c.id === "deadlocks")!;
    for (const tab of TABS) {
      expect(deadlocks(tab).state, tab).toBe(tab === "azure-sql-database" ? "no" : "yes");
      expect(configOf(tab).includes("sqlquery/mssql_deadlocks"), tab).toBe(
        tab !== "azure-sql-database",
      );
    }
  });

  it("does not promise slow statements, and links Deadlocks only where it is collected", () => {
    for (const tab of TABS) {
      expect(tabOf(tab).coverage!.find((c) => c.id === "slow-statements")!.state).toBe("no");
    }
    const full = card.steps.find((s) => s.id === "verify-dbm")!;
    const azure = card.steps.find((s) => s.id === "verify-dbm-network")!;
    expect(full.hostings).toEqual(TABS.filter((t) => t !== "azure-sql-database"));
    expect(azure.hostings).toEqual(["azure-sql-database"]);
    expect(full.links!.map((l) => l.to)).toContain("/infra/databases/deadlocks");
    expect(azure.links!.map((l) => l.to)).not.toContain("/infra/databases/deadlocks");
  });
});

describe("the login travels from step 1 to every command", () => {
  it.each(TABS)(
    "%s: the run step's environment uses the login and the one password placeholder",
    (tab) => {
      const run = step(tab, "run")!;
      for (const v of variants(run)) {
        expect(v.code!.raw, `${tab}/${v.id}`).toContain("{user}");
        expect(v.code!.raw, `${tab}/${v.id}`).toContain(MSSQL_PASSWORD_PLACEHOLDER);
      }
      expect(code(step(tab, "prepare")!, "sql-client")).toContain("[{user}]");
    },
  );
});
