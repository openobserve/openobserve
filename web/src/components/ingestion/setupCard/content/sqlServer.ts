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

// The SQL Server card: one hosting tab per place a SQL Server lives. Everything
// is read over SQL — deadlocks too, from system_health — so the tabs differ only
// in how the login is created, how the connection is encrypted and where the
// collector runs. Every tab is generated from the hostings table below.

import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";

import { getImageURL } from "@/utils/zincutils";
import { applySubs, applySubsMasked } from "../subs";
import type {
  CardSubstitutions,
  RichCardCode,
  RichCardContent,
  RichCardHosting,
  RichCardHostingCoverage,
  RichCardInput,
  RichCardStep,
  RichCardStepVariant,
} from "../types";
import {
  collectorInstallStep,
  collectorRunVariants,
  sharedToolIcons,
  writeConfigVariants,
} from "./otelShared";
import { DB_SETUP_MODES, dbQuickInstallStep, dbUninstallExtra, manualOnly } from "./dbInstaller";
import {
  DBM_CONTRIB_VERSION,
  MSSQL_2022_PLUS,
  type MssqlTls,
  dbmVerifyStep,
  mssqlDbmSetupConfig,
} from "./dbmShared";
import {
  DBM_COVERAGE_SIGNALS,
  DBM_SECTION_COLLECTOR,
  DBM_SECTION_PREPARE,
  DBM_SECTION_VERIFY,
  DOCKER_MACHINES,
  KUBERNETES_MACHINES,
  SELF_HOSTED_MACHINES,
  type DbHosting,
  type DbShell,
  adminUserInput,
  bash,
  collectorMachines,
  collectorPlace,
  COLLECTOR_NAME_INPUT_ID,
  collectorRunCommands,
  withCollectorNameInput,
  coverageChips,
  dbmPageLinks,
  endpointInputs as dbEndpointInputs,
  heredocSqlScript,
  shellSqlVariants,
  sqlClientVariant,
  systemdServiceScript,
  systemdServiceVariants,
  tabStepId,
} from "./dbmCard";

export type MssqlHostingId =
  | "self-hosted"
  | "docker"
  | "kubernetes"
  | "rds"
  | "azure-sql-database"
  | "azure-managed-instance"
  | "cloud-sql";

// SQL Server's password policy rejects a password under 8 characters, from fewer than three classes, or containing the login name.
export const MSSQL_PASSWORD_PLACEHOLDER = "Change-me-1";

const VIEW_PERF_STATE = `${MSSQL_2022_PLUS}
  EXEC('GRANT VIEW SERVER PERFORMANCE STATE TO [{user}]');`;

/** Login plus every read grant, for a server that allows CONNECT ANY DATABASE (self-hosted, containers, Managed Instance). */
export const MSSQL_PREPARE_SQL = `USE master;
CREATE LOGIN [{user}] WITH PASSWORD = N'${MSSQL_PASSWORD_PLACEHOLDER}';
GRANT VIEW SERVER STATE TO [{user}];
GRANT VIEW ANY DEFINITION TO [{user}];
GRANT CONNECT ANY DATABASE TO [{user}];
${VIEW_PERF_STATE}`;

// Without CONNECT ANY DATABASE the collector can only open a database where the login has a user; EXEC() takes no function calls, hence @sql.
const PER_DATABASE_USERS = `DECLARE @sql nvarchar(max) = N'';
SELECT @sql += N'USE ' + QUOTENAME(LTRIM(RTRIM(value))) + N'; CREATE USER [{user}] FOR LOGIN [{user}];'
  FROM STRING_SPLIT(N'{databases}', ',') WHERE LTRIM(RTRIM(value)) <> N'';
EXEC (@sql);`;

/** Amazon RDS: the master user cannot grant CONNECT ANY DATABASE, so the login gets a user per listed database. */
export const MSSQL_PREPARE_RDS_SQL = `USE master;
CREATE LOGIN [{user}] WITH PASSWORD = N'${MSSQL_PASSWORD_PLACEHOLDER}';
GRANT VIEW SERVER STATE TO [{user}];
GRANT VIEW ANY DEFINITION TO [{user}];
${VIEW_PERF_STATE}
${PER_DATABASE_USERS}`;

/** Cloud SQL: the user is created in the console, inside CustomerDbRootRole, which grants far more than monitoring needs. */
export const MSSQL_PREPARE_CLOUD_SQL_SQL = `USE master;
GRANT VIEW SERVER STATE TO [{user}] AS CustomerDbRootRole;
GRANT VIEW ANY DEFINITION TO [{user}] AS CustomerDbRootRole;
ALTER SERVER ROLE CustomerDbRootRole DROP MEMBER [{user}];
${PER_DATABASE_USERS}`;

/** Azure SQL Database, run in master: server roles stand in for the GRANTs it does not accept. */
export const MSSQL_PREPARE_AZURE_SQLDB_MASTER_SQL = `CREATE LOGIN [{user}] WITH PASSWORD = N'${MSSQL_PASSWORD_PLACEHOLDER}';
CREATE USER [{user}] FOR LOGIN [{user}];
ALTER SERVER ROLE ##MS_ServerStateReader## ADD MEMBER [{user}];
ALTER SERVER ROLE ##MS_ServerPerformanceStateReader## ADD MEMBER [{user}];
ALTER SERVER ROLE ##MS_DefinitionReader## ADD MEMBER [{user}];`;
export const MSSQL_PREPARE_AZURE_SQLDB_DB_SQL = `CREATE USER [{user}] FOR LOGIN [{user}];`;

const CHECK_DATABASE_ROW = `INSERT @r SELECT N'database {database} reachable',
  CASE WHEN HAS_DBACCESS(N'{database}') = 1 THEN N'OK'
       ELSE N'FAIL: give the login a user in {database}, or GRANT CONNECT ANY DATABASE' END;`;

// HAS_DBACCESS is NULL for a database that does not exist, so a typo fails too.
const CHECK_PER_DATABASE_ROWS = `INSERT @r SELECT N'user in ' + d,
  CASE WHEN HAS_DBACCESS(d) = 1 THEN N'OK'
       ELSE N'FAIL: USE [' + d + N']; CREATE USER [{user}] FOR LOGIN [{user}]; (or the database does not exist)' END
  FROM (SELECT LTRIM(RTRIM(value)) AS d FROM STRING_SPLIT(N'{databases}', ',')) s WHERE d <> N'';`;

// Run as the monitoring login: HAS_PERMS_BY_NAME then answers for role-based grants too (Azure's ##MS_*## roles).
const checkRows = (deadlocks: boolean, perDatabase: boolean) => `SET NOCOUNT ON;
DECLARE @r TABLE ([check] nvarchar(80), result nvarchar(400));
INSERT @r SELECT N'connected as ' + SUSER_SNAME(), N'OK';
INSERT @r SELECT N'VIEW SERVER STATE',
  CASE WHEN HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW SERVER STATE') = 1 THEN N'OK'
       ELSE N'FAIL: GRANT VIEW SERVER STATE to this login' END;
INSERT @r SELECT N'VIEW ANY DEFINITION',
  CASE WHEN HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW ANY DEFINITION') = 1 THEN N'OK'
       ELSE N'FAIL: GRANT VIEW ANY DEFINITION to this login (Table health misses tables otherwise)' END;
${perDatabase ? CHECK_PER_DATABASE_ROWS : CHECK_DATABASE_ROW}${
  deadlocks
    ? `
INSERT @r SELECT N'system_health session running',
  CASE WHEN EXISTS (SELECT 1 FROM sys.dm_xe_sessions WHERE name = N'system_health') THEN N'OK'
       ELSE N'FAIL: ALTER EVENT SESSION system_health ON SERVER STATE = START' END;
BEGIN TRY
  DECLARE @n int = (SELECT COUNT(*) FROM sys.fn_xe_file_target_read_file(N'system_health*.xel', NULL, NULL, NULL));
  INSERT @r SELECT N'deadlock history readable', N'OK';
END TRY
BEGIN CATCH
  INSERT @r SELECT N'deadlock history readable',
    N'FAIL: ' + ERROR_MESSAGE() + CASE WHEN ERROR_NUMBER() = 300
      THEN N' — GRANT VIEW SERVER PERFORMANCE STATE (SQL Server 2022+)'
      ELSE N' — no readable system_health file here, so Deadlocks stays empty' END;
END CATCH;`
    : ""
}
SELECT [check], result FROM @r;`;

export const MSSQL_CHECK_SQL = checkRows(true, false);
/** RDS and Cloud SQL: one row per listed database instead of the single database the collector reads. */
export const MSSQL_CHECK_PER_DATABASE_SQL = checkRows(true, true);

// Azure SQL Database has no server scope inside a user database; the ##MS_*## roles surface here as database permissions.
export const MSSQL_CHECK_AZURE_SQLDB_SQL = `SET NOCOUNT ON;
DECLARE @r TABLE ([check] nvarchar(80), result nvarchar(400));
INSERT @r SELECT N'connected as ' + SUSER_SNAME() + N' to ' + DB_NAME(), N'OK';
INSERT @r SELECT N'VIEW DATABASE STATE',
  CASE WHEN HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'VIEW DATABASE STATE') = 1 THEN N'OK'
       ELSE N'FAIL: in master, ALTER SERVER ROLE ##MS_ServerStateReader## ADD MEMBER [{user}]' END;
INSERT @r SELECT N'VIEW DEFINITION',
  CASE WHEN HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'VIEW DEFINITION') = 1 THEN N'OK'
       ELSE N'FAIL: in master, ALTER SERVER ROLE ##MS_DefinitionReader## ADD MEMBER [{user}]' END;
SELECT [check], result FROM @r;`;

/** The monitoring login's name, typed once on the login step and carried into every later command. */
export const MSSQL_USER_INPUT: RichCardInput = {
  id: "user",
  labelKey: "dbmSources.sqlserver.userLabel",
  default: "otel",
  placeholder: raw("otel"),
  helpKey: "dbmSources.sqlserver.userHelp",
  width: "sm",
};

export const MSSQL_DATABASE_INPUT: RichCardInput = {
  id: "database",
  labelKey: "ingestion.setupCard.dbmDatabaseLabel",
  default: "master",
  placeholder: raw("master"),
  helpKey: "dbmSources.sqlserver.databaseHelp",
};

const MSSQL_DATABASES_INPUT: RichCardInput = {
  id: "databases",
  labelKey: "dbmSources.sqlserver.databasesLabel",
  default: "appdb",
  placeholder: raw("appdb,reporting"),
  helpKey: "dbmSources.sqlserver.databasesHelp",
};

// One default for every tab: inputs are global by id, and sa is the one admin name a fresh server always has.
const ADMIN_USER_INPUT: RichCardInput = adminUserInput({
  default: "sa",
  labelKey: "dbmSources.pgAdminUserLabel",
  helpKey: "dbmSources.sqlserver.adminUserHelp",
});

const CONTAINER_INPUT: RichCardInput = {
  id: "msContainer",
  labelKey: "dbmSources.sqlserver.containerLabel",
  default: "sqlserver",
  placeholder: raw("sqlserver"),
  width: "sm",
};

const COLLECTOR_NAME = "o2-sqlserver-collector";
const K8S_NAMESPACE = "o2-collectors";
const SQLCMD = "/opt/mssql-tools18/bin/sqlcmd";

interface MssqlHosting extends DbHosting<MssqlHostingId> {
  tls: MssqlTls;
  prepare: { descriptionKey: I18nKey; sql: string };
  /** Services without CONNECT ANY DATABASE: the login step asks which databases get a user. */
  perDatabase?: boolean;
  azureSqlDatabase?: boolean;
  /** The shell the check runs in, as the monitoring login rather than the admin. */
  checkShell: DbShell;
}

type Conn = Pick<MssqlHosting, "hostId" | "hostDefault" | "hostLabelKey" | "hostHelpKey">;

const endpointInputs = (conn: Conn): RichCardInput[] => dbEndpointInputs(conn, "1433");

/** sqlcmd over the network; `-C` trusts a certificate the client cannot verify, `-b` fails on the first error. */
const networkShell = (
  conn: Conn,
  icon: string,
  login: "admin" | "monitor",
  trust: boolean,
  extraInputs: RichCardInput[] = [],
): DbShell => {
  const trustFlag = trust ? " -C" : "";
  return {
    id: "sqlcmd",
    label: raw("sqlcmd"),
    icon,
    inputs:
      login === "admin" ? [...endpointInputs(conn), ADMIN_USER_INPUT, ...extraInputs] : undefined,
    connect:
      login === "admin"
        ? `sqlcmd -S {${conn.hostId}},{port} -U {adminUser} -d master -b${trustFlag}`
        : `SQLCMDPASSWORD='${MSSQL_PASSWORD_PLACEHOLDER}' sqlcmd -S {${conn.hostId}},{port} -U {user} -d master -b${trustFlag} -W`,
  };
};

const coverage = (deadlocks: boolean): RichCardHostingCoverage[] =>
  coverageChips(DBM_COVERAGE_SIGNALS, (id) => {
    if (id === "deadlocks")
      return deadlocks
        ? { state: "yes", whyKey: "dbmSources.sqlserver.coverageWhyDeadlocks" }
        : { state: "no", whyKey: "dbmSources.sqlserver.coverageWhyDeadlocksAzureSqlDb" };
    if (id === "slow-statements")
      return { state: "no", whyKey: "dbmSources.sqlserver.coverageWhySlow" };
    if (id === "executed-plans")
      return { state: "yes", whyKey: "dbmSources.sqlserver.coverageWhyPlans" };
    return { state: "yes" };
  });

function hostings(): MssqlHosting[] {
  const tool = sharedToolIcons();
  const logo = getImageURL("images/ingestion/sqlserver.png");
  const aws = getImageURL("images/ingestion/aws.svg");
  const gcp = getImageURL("images/ingestion/gcp.svg");
  const azure = getImageURL("images/ingestion/azure.png");
  const k8sLogo = getImageURL("images/common/kubernetes.svg");
  const managedConn = (hostId: string, hostDefault: string): Conn => ({
    hostId,
    hostDefault,
    hostLabelKey: "dbmSources.pgEndpointLabel",
  });

  const managed = (
    id: MssqlHostingId,
    tab: RichCardHosting,
    conn: Conn,
    tls: MssqlTls,
    prepare: MssqlHosting["prepare"],
    extra: Partial<MssqlHosting> = {},
  ): MssqlHosting => ({
    id,
    tab,
    ...conn,
    tls,
    auto: true,
    shell: networkShell(
      conn,
      tool.terminal,
      "admin",
      tls === "trust",
      extra.perDatabase ? [MSSQL_DATABASES_INPUT] : [],
    ),
    checkShell: networkShell(conn, tool.terminal, "monitor", tls === "trust"),
    prepare,
    ...extra,
  });

  const selfConn: Conn = {
    hostId: "host",
    hostDefault: "localhost",
    hostLabelKey: "ingestion.setupCard.sqlServerHostLabel",
    hostHelpKey: "dbmSources.sqlserver.hostIdentityHelp",
  };
  const k8sInputs: RichCardInput[] = [
    {
      id: "msNamespace",
      labelKey: "dbmSources.k8sPgNamespaceLabel",
      default: "default",
      placeholder: raw("default"),
      width: "sm",
    },
    {
      id: "msPod",
      labelKey: "dbmSources.sqlserver.podLabel",
      default: "mssql-0",
      placeholder: raw("mssql-0"),
    },
  ];
  const prepareDefault: MssqlHosting["prepare"] = {
    descriptionKey: "dbmSources.sqlserver.prepareDesc",
    sql: MSSQL_PREPARE_SQL,
  };

  return [
    {
      id: "self-hosted",
      tab: {
        id: "self-hosted",
        labelKey: "dbmSources.hostingSelfHosted",
        icon: logo,
        descriptionKey: "dbmSources.sqlserver.hostingSelfHostedDesc",
        placementHintKey: "dbmSources.sqlserver.placementSelfHosted",
        coverage: coverage(true),
        machines: SELF_HOSTED_MACHINES,
        defaultMachine: "windows-amd64",
      },
      ...selfConn,
      tls: "trust",
      auto: true,
      shell: networkShell(selfConn, tool.terminal, "admin", true),
      checkShell: networkShell(selfConn, tool.terminal, "monitor", true),
      prepare: prepareDefault,
    },
    {
      id: "docker",
      tab: {
        id: "docker",
        label: raw("Docker"),
        icon: tool.docker,
        descriptionKey: "dbmSources.sqlserver.hostingDockerDesc",
        placementHintKey: "dbmSources.sqlserver.placementDocker",
        coverage: coverage(true),
        machines: DOCKER_MACHINES,
        defaultMachine: "docker",
      },
      hostId: "dockerHost",
      hostDefault: "host.docker.internal",
      hostLabelKey: "ingestion.setupCard.sqlServerHostLabel",
      hostHelpKey: "dbmSources.sqlserver.dockerHostHelp",
      tls: "trust",
      auto: true,
      collectorFirst: "docker",
      shell: {
        id: "docker",
        label: raw("Docker"),
        icon: tool.docker,
        inputs: [CONTAINER_INPUT],
        connect: `docker exec -i -e SQLCMDPASSWORD {msContainer} ${SQLCMD} -S localhost -U sa -d master -b -C`,
      },
      checkShell: {
        id: "docker",
        label: raw("Docker"),
        icon: tool.docker,
        inputs: [CONTAINER_INPUT],
        connect: `docker exec -i {msContainer} ${SQLCMD} -S localhost -U {user} -P '${MSSQL_PASSWORD_PLACEHOLDER}' -d master -b -C -W`,
      },
      prepare: prepareDefault,
    },
    {
      id: "kubernetes",
      tab: {
        id: "kubernetes",
        label: raw("Kubernetes"),
        icon: k8sLogo,
        descriptionKey: "dbmSources.sqlserver.hostingKubernetesDesc",
        placementHintKey: "dbmSources.sqlserver.placementKubernetes",
        coverage: coverage(true),
        machines: KUBERNETES_MACHINES,
        defaultMachine: "kubernetes",
      },
      hostId: "k8sHost",
      hostDefault: "mssql.default.svc",
      hostLabelKey: "dbmSources.k8sHostLabel",
      tls: "trust",
      auto: false,
      collectorFirst: "kubernetes",
      shell: {
        id: "kubectl",
        label: raw("kubectl"),
        icon: k8sLogo,
        inputs: k8sInputs,
        connect: `kubectl -n {msNamespace} exec -i {msPod} -- ${SQLCMD} -S localhost -U sa -P "$SQLCMDPASSWORD" -d master -b -C`,
      },
      checkShell: {
        id: "kubectl",
        label: raw("kubectl"),
        icon: k8sLogo,
        connect: `kubectl -n {msNamespace} exec -i {msPod} -- ${SQLCMD} -S localhost -U {user} -P '${MSSQL_PASSWORD_PLACEHOLDER}' -d master -b -C -W`,
      },
      prepare: { descriptionKey: "dbmSources.sqlserver.prepareK8sDesc", sql: MSSQL_PREPARE_SQL },
    },
    managed(
      "rds",
      {
        id: "rds",
        label: raw("Amazon RDS"),
        icon: aws,
        descriptionKey: "dbmSources.sqlserver.hostingRdsDesc",
        placementHintKey: "dbmSources.sqlserver.placementAws",
        coverage: coverage(true),
      },
      managedConn("rdsHost", "mydb.abc123xyz.us-east-1.rds.amazonaws.com"),
      "trust",
      { descriptionKey: "dbmSources.sqlserver.prepareRdsDesc", sql: MSSQL_PREPARE_RDS_SQL },
      { perDatabase: true },
    ),
    managed(
      "azure-sql-database",
      {
        id: "azure-sql-database",
        labelKey: "dbmSources.sqlserver.hostingAzureSqlDbLabel",
        icon: azure,
        descriptionKey: "dbmSources.sqlserver.hostingAzureSqlDbDesc",
        placementHintKey: "dbmSources.sqlserver.placementAzure",
        coverage: coverage(false),
      },
      managedConn("azureSqlHost", "myserver.database.windows.net"),
      "verify",
      {
        descriptionKey: "dbmSources.sqlserver.prepareAzureSqlDbDesc",
        sql: MSSQL_PREPARE_AZURE_SQLDB_MASTER_SQL,
      },
      // install.sh writes one database's receivers and the deadlock one Azure SQL Database cannot serve.
      { perDatabase: true, azureSqlDatabase: true, auto: false },
    ),
    managed(
      "azure-managed-instance",
      {
        id: "azure-managed-instance",
        labelKey: "dbmSources.sqlserver.hostingAzureMiLabel",
        icon: azure,
        descriptionKey: "dbmSources.sqlserver.hostingAzureMiDesc",
        placementHintKey: "dbmSources.sqlserver.placementAzure",
        coverage: coverage(true),
      },
      managedConn("azureMiHost", "myinstance.abc123.database.windows.net"),
      "verify",
      prepareDefault,
    ),
    managed(
      "cloud-sql",
      {
        id: "cloud-sql",
        label: raw("Google Cloud SQL"),
        icon: gcp,
        descriptionKey: "dbmSources.sqlserver.hostingCloudSqlDesc",
        placementHintKey: "dbmSources.sqlserver.placementGcp",
        coverage: coverage(true),
      },
      managedConn("cloudSqlHost", "10.0.0.5"),
      "trust",
      {
        descriptionKey: "dbmSources.sqlserver.prepareCloudSqlDesc",
        sql: MSSQL_PREPARE_CLOUD_SQL_SQL,
      },
      { perDatabase: true },
    ),
  ];
}

const stepId = (h: MssqlHosting, base: string) => tabStepId(h.id, base);

const ENV: [string, string][] = [
  ["MSSQL_USER", "{user}"],
  ["MSSQL_PASSWORD", MSSQL_PASSWORD_PLACEHOLDER],
];

const runCommands = (h: MssqlHosting) =>
  collectorRunCommands({
    collectorName: COLLECTOR_NAME,
    namespace: K8S_NAMESPACE,
    collectorNameInputId: COLLECTOR_NAME_INPUT_ID,
    env: ENV,
    network: h.id === "self-hosted" ? "host" : h.id === "docker" ? "gateway" : "none",
  });

const SYSTEMD_SERVICE = systemdServiceScript({
  service: "otelcol-sqlserver",
  description: "OpenTelemetry Collector for SQL Server monitoring",
  env: ENV,
});

const TLS_NOTE: Record<MssqlTls | "managedTrust", I18nKey> = {
  trust: "dbmSources.sqlserver.tlsTrustNote",
  managedTrust: "dbmSources.sqlserver.tlsManagedTrustNote",
  verify: "dbmSources.sqlserver.tlsVerifyNote",
};

const tlsNoteKey = (h: MssqlHosting): I18nKey =>
  h.tls === "verify"
    ? TLS_NOTE.verify
    : h.id === "rds" || h.id === "cloud-sql"
      ? TLS_NOTE.managedTrust
      : TLS_NOTE.trust;

const configYaml = (h: MssqlHosting) =>
  mssqlDbmSetupConfig({ hostId: h.hostId, tls: h.tls, azureSqlDatabase: h.azureSqlDatabase });

const configVariants = (h: MssqlHosting, subs: CardSubstitutions) =>
  writeConfigVariants(configYaml(h), subs, collectorPlace(h));

/** Splits a config into a per-database receiver template and the shared rest, each pipeline's receiver list a placeholder. */
export function perDatabaseConfigParts(config: string) {
  const end = config.indexOf("\nprocessors:");
  // Component names cannot contain a slash, so the database is appended with an underscore.
  const receivers = config
    .slice("receivers:\n".length, end)
    .replace(/\n+$/, "")
    .replace(/^ {2}([a-z_]+)(\/[a-z_]+)?:$/gm, (_m, type: string, name?: string) =>
      name ? `  ${type}${name}_@DB@:` : `  ${type}/@DB@:`,
    )
    .replaceAll("{database}", "@DB@");
  const lists: string[][] = [];
  const rest = config
    .slice(end + 1)
    .replace(/^( {6}receivers: )\[([^\]]*)\]$/gm, (_m, lead: string, list: string) => {
      lists.push(
        list.split(",").map((r) => {
          const id = r.trim();
          return id.includes("/") ? `${id}_` : `${id}/`;
        }),
      );
      return `${lead}[@R${lists.length - 1}@]`;
    });
  return { receivers, rest, lists };
}

const azureBash = (config: string) => {
  const { receivers, rest, lists } = perDatabaseConfigParts(config);
  const seds = lists.map((l, i) => ` -e "s|@R${i}@|$(ids ${l.join(" ")})|"`).join("");
  return `dbs=$(echo '{databases}' | tr ',' ' ')
ids() { for db in $dbs; do for r in "$@"; do printf '%s, ' "$r$db"; done; done | sed 's/, $//'; }
{
echo "receivers:"
for db in $dbs; do
sed "s/@DB@/$db/g" <<'EOF'
${receivers}
EOF
done
sed${seds} <<'EOF'
${rest}
EOF
} > config.yaml`;
};

const azurePowerShell = (config: string) => {
  const { receivers, rest, lists } = perDatabaseConfigParts(config);
  const reps = lists
    .map((l, i) => `.Replace('@R${i}@', (Ids ${l.map((r) => `'${r}'`).join(",")}))`)
    .join("");
  return `$dbs = '{databases}'.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ }
function Ids([string[]]$p) { ($dbs | ForEach-Object { $db = $_; $p | ForEach-Object { "$_$db" } }) -join ', ' }
$receivers = @'
${receivers}
'@
$rest = @'
${rest}
'@
$cfg = "receivers:\`n" + (($dbs | ForEach-Object { $receivers.Replace('@DB@', $_) }) -join "\`n") + "\`n" + $rest${reps}
Set-Content -Path config.yaml -Value $cfg`;
};

/** Azure SQL Database: one set of receivers per listed database, generated into a single config.yaml. */
const azureSqlDbConfigVariants = (
  h: MssqlHosting,
  subs: CardSubstitutions,
): RichCardStepVariant[] => {
  const yaml = configYaml(h);
  const code = (write: (c: string) => string, lang: string): RichCardCode => ({
    lang,
    raw: write(applySubs(yaml, subs)),
    masked: write(applySubsMasked(yaml, subs)),
  });
  const sh = code(azureBash, "bash");
  const ps = code(azurePowerShell, "powershell");
  return configVariants(h, subs).map((v) =>
    "variants" in v ? v : { ...v, code: v.code?.lang === "powershell" ? ps : sh },
  );
};

export default function sqlServerCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  const H = hostings();
  const only = (h: MssqlHosting) => [h.id];
  const logo = getImageURL("images/ingestion/sqlserver.png");
  const passwordNote = t("dbmSources.sqlserver.passwordNote");

  // Azure SQL Database cannot switch databases inside one connection, so its per-database users come from a loop.
  const azureSqlDbPrepare = (h: MssqlHosting): RichCardStepVariant[] => {
    const perDb = h.shell.connect.replace("-d master", '-d "$db"');
    return [
      {
        id: h.shell.id,
        label: h.shell.label,
        icon: h.shell.icon,
        inputs: h.shell.inputs,
        code: bash(`${heredocSqlScript(h.shell.connect, MSSQL_PREPARE_AZURE_SQLDB_MASTER_SQL)}
for db in $(echo '{databases}' | tr ',' ' '); do
  ${perDb} -Q "${MSSQL_PREPARE_AZURE_SQLDB_DB_SQL}"
done`),
        note: passwordNote,
      },
      sqlClientVariant(
        logo,
        `-- In master:
${MSSQL_PREPARE_AZURE_SQLDB_MASTER_SQL}
-- Then, connected to each database you monitor:
${MSSQL_PREPARE_AZURE_SQLDB_DB_SQL}`,
      ),
    ];
  };

  const prepareStep = (h: MssqlHosting): RichCardStep => ({
    id: stepId(h, "prepare"),
    hostings: only(h),
    sectionKey: DBM_SECTION_PREPARE,
    titleKey: "dbmSources.sqlserver.prepareTitle",
    descriptionKey: h.prepare.descriptionKey,
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    required: true,
    completeOn: "copy",
    inputs: [MSSQL_USER_INPUT],
    variants: h.azureSqlDatabase
      ? azureSqlDbPrepare(h)
      : shellSqlVariants({ ...h.shell, note: passwordNote }, logo, h.prepare.sql, heredocSqlScript),
    note: t("dbmSources.sqlserver.prepareNote"),
  });

  // Azure SQL Database answers for one database per connection, so the check runs once per listed database.
  const azureSqlDbCheck = (h: MssqlHosting): RichCardStepVariant[] => [
    {
      id: h.checkShell.id,
      label: h.checkShell.label,
      icon: h.checkShell.icon,
      code: bash(`for db in $(echo '{databases}' | tr ',' ' '); do
${heredocSqlScript(h.checkShell.connect.replace("-d master", '-d "$db"'), MSSQL_CHECK_AZURE_SQLDB_SQL)}
done`),
    },
    sqlClientVariant(logo, MSSQL_CHECK_AZURE_SQLDB_SQL),
  ];

  const checkStep = (h: MssqlHosting): RichCardStep => ({
    id: stepId(h, "check"),
    hostings: only(h),
    sectionKey: DBM_SECTION_PREPARE,
    titleKey: "dbmSources.sqlserver.checkTitle",
    descriptionKey: h.azureSqlDatabase
      ? "dbmSources.sqlserver.checkAzureSqlDbDesc"
      : "dbmSources.sqlserver.checkDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    inputs: [h.perDatabase ? MSSQL_DATABASES_INPUT : MSSQL_DATABASE_INPUT],
    variants: h.azureSqlDatabase
      ? azureSqlDbCheck(h)
      : shellSqlVariants(
          h.checkShell,
          logo,
          h.perDatabase ? MSSQL_CHECK_PER_DATABASE_SQL : MSSQL_CHECK_SQL,
          heredocSqlScript,
        ),
  });

  const quickInstallStep = (h: MssqlHosting): RichCardStep => {
    const step = dbQuickInstallStep(t, subs, {
      db: "sqlserver",
      hostInputId: h.hostId,
      hostDefault: h.hostDefault,
      hostLabelKey: h.hostLabelKey,
      defaultPort: "1433",
      defaultUser: "otel",
      defaultDatabase: "master",
      dbm: true,
      dbmDefault: true,
    });
    const tail = `${t("ingestion.setupCard.dbInstallerNote", { version: DBM_CONTRIB_VERSION })} ${t("ingestion.setupCard.dbInstallerManualHint")}`;
    const tls = ` ${t(h.tls === "verify" ? "dbmSources.sqlserver.installerTlsVerifyNote" : "dbmSources.sqlserver.installerTlsTrustNote")}`;
    const notes: Record<string, I18nText> = {
      metrics: raw(`${t("dbmSources.sqlserver.installerMetricsOnlyNote")}${tls} ${tail}`),
      "metrics-dbm": raw(`${t("dbmSources.sqlserver.installerDbmNote")}${tls} ${tail}`),
    };
    // install.sh encrypts and trusts the server certificate unless --sslmode=verify-full asks it to verify.
    const withTls = (code: RichCardCode): RichCardCode =>
      h.tls === "verify"
        ? {
            ...code,
            raw: `${code.raw} \\\n  --sslmode=verify-full`,
            masked: code.masked && `${code.masked} \\\n  --sslmode=verify-full`,
          }
        : code;
    return {
      ...step,
      id: stepId(h, "quick-install"),
      hostings: only(h),
      sectionKey: DBM_SECTION_COLLECTOR,
      variants: step.variants?.map((v) =>
        "variants" in v ? v : { ...v, code: withTls(v.code), note: notes[v.id] ?? v.note },
      ),
    };
  };

  const installStep = (h: MssqlHosting): RichCardStep =>
    manualOnly({
      ...collectorInstallStep(t, DBM_CONTRIB_VERSION, collectorPlace(h)),
      id: stepId(h, "install"),
      hostings: only(h),
      sectionKey: DBM_SECTION_COLLECTOR,
      descriptionKey: "dbmSources.pgCollectorInstallDesc",
    });

  const configureStep = (h: MssqlHosting): RichCardStep => ({
    id: stepId(h, "configure"),
    hostings: only(h),
    sectionKey: DBM_SECTION_COLLECTOR,
    mode: "manual",
    titleKey: "ingestion.setupCard.configureCollectorTitle",
    descriptionKey: h.azureSqlDatabase
      ? "dbmSources.sqlserver.configureAzureSqlDbDesc"
      : "dbmSources.sqlserver.configureDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    required: true,
    completeOn: "copy",
    variantGroup: "os",
    variantToggle: false,
    inputs: [
      ...endpointInputs(h),
      h.azureSqlDatabase ? MSSQL_DATABASES_INPUT : MSSQL_DATABASE_INPUT,
    ],
    variants: h.azureSqlDatabase ? azureSqlDbConfigVariants(h, subs) : configVariants(h, subs),
    note: raw(`${t(tlsNoteKey(h))} ${t("dbmSources.sqlserver.configureNote")}`),
  });

  const runStep = (h: MssqlHosting): RichCardStep => ({
    id: stepId(h, "run"),
    hostings: only(h),
    sectionKey: DBM_SECTION_COLLECTOR,
    mode: "manual",
    titleKey: "ingestion.setupCard.runCollectorTitle",
    descriptionKey: "dbmSources.sqlserver.runDesc",
    chip: { kind: "run", labelKey: "ingestion.setupCard.chipRun" },
    completeOn: "copy",
    variantGroup: "os",
    variantToggle: false,
    variants: withCollectorNameInput(
      collectorRunVariants(runCommands(h), collectorPlace(h)),
      COLLECTOR_NAME,
    ),
  });

  // Linux only has a unit to show; other machines read the description and get no code block.
  const runServiceStep = (h: MssqlHosting): RichCardStep => ({
    id: stepId(h, "run-service"),
    hostings: only(h),
    sectionKey: DBM_SECTION_COLLECTOR,
    mode: "manual",
    titleKey: "dbmSources.pgRunServiceTitle",
    descriptionKey: "dbmSources.pgRunServiceDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    collapsed: true,
    variantGroup: "os",
    variantToggle: false,
    variants: systemdServiceVariants(SYSTEMD_SERVICE, collectorPlace(h)),
  });

  const verifyDbm = dbmVerifyStep("full", true, "60s", "plain");
  const verifyNote = t("dbmSources.dbmEnterpriseTabsNote");
  const deadlockTabs = H.filter((h) => !h.azureSqlDatabase).map((h) => h.id);

  return {
    provider: {
      id: "sqlServer",
      name: raw("SQL Server"),
      tagline: t("dbmSources.sqlserver.tagline"),
      logo,
      tone: "#cc2927",
      metaBadges: [t("common.metrics"), t("common.logs")],
    },
    hostings: H.map((h) => h.tab),
    machines: collectorMachines(t),
    setupModes: DB_SETUP_MODES,
    steps: [
      ...H.map(prepareStep),
      ...H.map(checkStep),
      ...H.filter((h) => h.auto).map(quickInstallStep),
      ...H.map(installStep),
      ...H.map(configureStep),
      ...H.map(runStep),
      // A container or a cluster restarts the collector itself; a host needs a unit.
      ...H.filter((h) => h.id !== "kubernetes" && h.id !== "docker").map(runServiceStep),
      {
        id: "verify",
        sectionKey: DBM_SECTION_COLLECTOR,
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "ingestion.setupCard.verifySqlserverMetricsDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipMetrics" },
        completeOn: "detect",
        detectionAnchor: true,
        // Plain-English summary, NOT the performance-counter names — so these are translated.
        pills: [
          t("ingestion.setupCard.pillUserConnections"),
          t("ingestion.setupCard.pillBatchRequestRate"),
          t("ingestion.setupCard.pillSqlCompilationRate"),
          t("ingestion.setupCard.pillLockWaitRate"),
          t("ingestion.setupCard.pillBufferCacheHitRatio"),
        ],
      },
      {
        ...verifyDbm,
        hostings: deadlockTabs,
        sectionKey: DBM_SECTION_VERIFY,
        titleKey: "dbmSources.sqlserver.verifyTitle",
        pills: undefined,
        links: dbmPageLinks(true),
        note: verifyNote,
      },
      {
        ...verifyDbm,
        id: "verify-dbm-network",
        hostings: ["azure-sql-database"],
        sectionKey: DBM_SECTION_VERIFY,
        titleKey: "dbmSources.sqlserver.verifyAzureSqlDbTitle",
        descriptionKey: "dbmSources.sqlserver.verifyAzureSqlDbDesc",
        // No Deadlocks link: the deadlock history cannot be read there.
        pills: undefined,
        links: dbmPageLinks(false),
        note: verifyNote,
      },
    ],
    // Metrics fan out into one stream per metric — match by keyword.
    detect: { streamType: "metrics", match: "keyword", streamName: "sqlserver", filter: "" },
    extras: { uninstall: dbUninstallExtra() },
    docUrl: "https://openobserve.ai/blog/monitor-sql-server-with-otel/",
  };
}
