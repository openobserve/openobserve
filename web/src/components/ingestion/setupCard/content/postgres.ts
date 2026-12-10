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

// The Postgres card: one hosting tab per place a Postgres server lives, each
// with its own parameter mechanism, connection shape and log-file reality,
// over one shared Auto / Manual path and one shared "where the collector runs"
// choice. Every tab is generated from the HOSTINGS table below.

import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";

import { getImageURL } from "@/utils/zincutils";
import type {
  CardSubstitutions,
  RichCardCode,
  RichCardContent,
  RichCardHosting,
  RichCardInput,
  RichCardStep,
  RichCardStepVariant,
} from "../types";
import { applySubs } from "../subs";
import {
  collectorInstallStep,
  collectorRunVariants,
  sharedToolIcons,
  writeConfigVariants,
} from "./otelShared";
import { DB_SETUP_MODES, dbQuickInstallStep, dbUninstallExtra, manualOnly } from "./dbInstaller";
import {
  AZURE_PG_LOGS_PORTAL_URL,
  AZURE_PG_LOGS_README_URL,
  DBM_CONTRIB_VERSION,
  PG_DBM_AUTO_EXPLAIN_CONF,
  PG_DBM_CHECK_LOGGING_SQL,
  PG_DBM_CHECK_SELF_HOSTED_SQL,
  PG_DBM_CHECK_SQL,
  PG_DBM_SELF_HOSTED_CONF,
  PG_DOCKER_LOG_GLOB,
  PG_TOP_QUERY_DATABASE,
  azurePgLogsDeployCommand,
  dbmVerifyStep,
  pgAzureLogParamsCommands,
  pgDbmSetupConfig,
  pgLogSettingsDockerFlags,
  pgParamsAzCommands,
  pgParamsBitnamiValues,
  pgParamsCnpgYaml,
  pgParamsDockerFlags,
  pgParamsGcloudFlags,
  pgParamsRdsJson,
} from "./dbmShared";
import {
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
  dbmCoverage,
  dbmPageLinks,
  endpointInputs as dbEndpointInputs,
  heredocSqlScript,
  shellSqlVariants,
  systemdServiceScript,
  systemdServiceVariants,
  tabStepId,
  withLogPathInputs,
} from "./dbmCard";

export type PgHostingId =
  "self-hosted" | "docker" | "kubernetes" | "rds" | "aurora" | "cloud-sql" | "alloydb" | "azure";

/** The role, its read grant and the extension in one block, run in the postgres database where server top queries read it. */
export const PG_PREPARE_SQL = `CREATE ROLE {user} WITH LOGIN PASSWORD 'change-me';
GRANT pg_monitor TO {user};
-- In the ${PG_TOP_QUERY_DATABASE} database: server top queries read pg_stat_statements there, whatever database you monitor.
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
-- Optional, in {database}: estimated plans for INSERT/UPDATE/DELETE need the table privilege, not just pg_monitor.
-- \\c {database}
-- GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO {user};`;

/** The monitoring role's name, typed once on the role step and carried into every later command. */
export const PG_USER_INPUT: RichCardInput = {
  id: "user",
  labelKey: "dbmSources.pgUserLabel",
  default: "myuser",
  placeholder: raw("myuser"),
  helpKey: "dbmSources.pgUserHelp",
  width: "sm",
};
// The prepare and check steps connect to the postgres database; this one feeds the metrics receiver and the recipes.
export const PG_DATABASE_INPUT: RichCardInput = {
  id: "database",
  labelKey: "ingestion.setupCard.dbmDatabaseLabel",
  default: "postgres",
  placeholder: raw("postgres"),
  helpKey: "dbmSources.pgDatabaseHelp",
};

const PASSWORD_PLACEHOLDER = "change-me";
const PG_WIN_LOG_PATH = "C:\\Program Files\\PostgreSQL\\16\\data\\log\\postgresql-*.log";

// Verified on the rig (contrib 0.158.0, Postgres 16): EXPLAIN of a write needs the table privilege, so plans for writes fail with "permission denied" on pg_monitor alone.
const PREPARE_NOTE = raw(
  "pg_monitor is what lets the collector read OTHER sessions' query text; without it the Blocked queries page can show that something is blocking, but never what. It does NOT include privileges on your tables, and the receiver's EXPLAIN pass runs under this role: estimated plans for SELECTs work, but EXPLAIN of an INSERT, UPDATE or DELETE fails with 'failed to explain statement: permission denied' and those plans come back empty while everything else works. The commented GRANT buys exactly that — estimated plans for write statements — at the cost of a monitoring role that can read and change your data; grant it per schema if you take it. pg_stat_statements is what server top queries read, and the collector always reads it from the postgres database whatever database it monitors, so the block runs there; creating the extension is safe, its counters start filling after the restart in the next step.",
);

const PG_LOG_PATH = "/var/log/postgresql/postgresql*.log";
const COLLECTOR_NAME = "o2-postgres-collector";
const DOCKER_RESTART_FLAG = "--restart unless-stopped";
const K8S_NAMESPACE = "o2-collectors";

interface PgHosting extends DbHosting<PgHostingId> {
  sslmode: "disable" | "require";
  prepare: { descriptionKey: I18nKey };
  /** Readiness rows this hosting can answer; the log rows only where the collector tails a log. */
  checkSql: string;
  params: {
    descriptionKey: I18nKey;
    code?: RichCardCode;
    variants?: RichCardStepVariant[];
    inputs?: RichCardInput[];
    note?: I18nText;
  };
}

// Facts verified on the reference rig; kept verbatim where the earlier card stated them.
const LOGGING_NOTE = raw(
  "RESTART Postgres after this — log_line_prefix, logging_collector and shared_preload_libraries are not reloadable, so a reload appears to do nothing. log_min_duration_statement = 100ms decides which calls can ever reach the Slowest-calls page and what the log costs: the comments in the file carry the measured numbers; on a contended primary set 500ms or 1s instead.",
);

const AUTO_EXPLAIN_NOTE = raw(
  "Optional, with a real cost: log_analyze = on instruments every statement auto_explain samples — log_min_duration only controls what is LOGGED, sample_rate controls what PAYS. The shipped values are the cheap end of the published range: sample_rate = 0.01 is exactly the 1-in-100 case Percona measure at under 2% throughput cost, against over 40% for full-verbosity logging of every statement. On a busy primary start at sample_rate = 0.01 and log_min_duration = '2s', keep log_timing off, and watch p99 for a full business cycle before widening. Requires log_destination = 'stderr' (the parameters step's setting); syslog splits multi-line plans and is unsupported. No server-side switch: OpenObserve ingests these records whenever Database Monitoring is enabled.",
);

const CONFIGURE_NOTE_COMMON =
  "Needs the upstream OpenTelemetry Collector Contrib from the install step, v0.148.0 or newer (verified at v0.158.0) — the OpenObserve collector build does not include the database receivers. Activity samples and top queries are switched on here (events: … enabled: true; the collector's own default has been off since v0.148.0); set either to false to trim load, and give the _o2_dbm_server stream a shorter retention if sample volume is a concern. Point it at a primary — a standby shows empty pages. Measured footprint on the reference rig: 0.060% of database execution time and 13 connections. Metrics only? Delete the two logs pipelines and the logs receivers from the file.";

const CONFIGURE_NOTE_LOG = raw(
  `${CONFIGURE_NOTE_COMMON} The filelog receiver tails the log file at the path above; a collector running in Docker mounts that directory read-only (the run step does), and a collector in Kubernetes cannot see a host file at all.`,
);

const CONFIGURE_NOTE_NETWORK = raw(
  `${CONFIGURE_NOTE_COMMON} Deadlocks, slow-statement samples and auto_explain plans come from the server's log file, which this hosting gives a collector no way to read, so this file carries no filelog receiver and those pages stay empty by design; everything else works over the network.`,
);

const K8S_PARAMS_NOTE = raw(
  "The shipped log parser reads Postgres's plain-text log file, and no operator hands one to a separate collector pod: CloudNativePG does not persist the file at all — it re-emits every Postgres log line as a JSON record on the pod's stdout — and the Bitnami chart keeps it inside the database pod's data volume. Deadlock, slow-statement and auto_explain capture on Kubernetes therefore need either a sidecar sharing that volume or a parser for the operator's JSON stdout format — neither is covered by this card.",
);

const endpointInputs = (
  h: Pick<PgHosting, "hostId" | "hostDefault" | "hostLabelKey" | "hostHelpKey">,
): RichCardInput[] => dbEndpointInputs(h, "5432");

const ADMIN_USER_INPUT: RichCardInput = adminUserInput({
  default: "postgres",
  labelKey: "dbmSources.pgAdminUserLabel",
  helpKey: "dbmSources.pgAdminUserHelp",
});

/** psql over the network, as the managed tabs connect: the admin login, TLS on, against the primary endpoint. */
const managedShell = (
  h: Pick<PgHosting, "hostId" | "hostDefault" | "hostLabelKey">,
  terminalIcon: string,
  note?: I18nText,
): DbShell => ({
  id: "psql",
  label: raw("psql"),
  icon: terminalIcon,
  inputs: [...endpointInputs(h), ADMIN_USER_INPUT],
  connect: `psql "host={${h.hostId}} port={port} dbname={database} user={adminUser} sslmode=require"`,
  note,
});

const PG_NAMESPACE_INPUT: RichCardInput = {
  id: "pgNamespace",
  labelKey: "dbmSources.k8sPgNamespaceLabel",
  default: "default",
  placeholder: raw("default"),
  width: "sm",
};

function hostings(t: TranslateFn): PgHosting[] {
  const tool = sharedToolIcons();
  const coverageFor = (kind: Parameters<typeof dbmCoverage>[1], provider?: I18nText) =>
    dbmCoverage(t, kind, provider);
  const aws = getImageURL("images/ingestion/aws.svg");
  const gcp = getImageURL("images/ingestion/gcp.svg");
  const k8sLogo = getImageURL("images/common/kubernetes.svg");
  const managed = (
    id: PgHostingId,
    tab: RichCardHosting,
    hostId: string,
    hostDefault: string,
    params: PgHosting["params"],
    prepareNote?: I18nText,
  ): PgHosting => {
    const conn = {
      hostId,
      hostDefault,
      hostLabelKey: "dbmSources.pgEndpointLabel" as const,
    };
    return {
      id,
      tab,
      ...conn,
      sslmode: "require",
      auto: true,
      shell: managedShell(conn, tool.terminal, prepareNote),
      prepare: { descriptionKey: "dbmSources.pgPrepareManagedDesc" },
      checkSql: PG_DBM_CHECK_SQL,
      params,
    };
  };

  // The host value doubles as the instance name every DBM page groups by, so its help says so.
  const selfConn = {
    hostId: "host",
    hostDefault: "localhost",
    hostLabelKey: "ingestion.setupCard.postgresqlHostLabel" as const,
    hostHelpKey: "dbmSources.pgHostIdentityHelp" as const,
  };

  return [
    {
      id: "self-hosted",
      tab: {
        id: "self-hosted",
        labelKey: "dbmSources.hostingSelfHosted",
        icon: getImageURL("images/common/linux.svg"),
        descriptionKey: "dbmSources.pgHostingSelfHostedDesc",
        placementHintKey: "dbmSources.pgPlacementSelfHosted",
        coverage: coverageFor("log"),
        machines: SELF_HOSTED_MACHINES,
      },
      ...selfConn,
      sslmode: "disable",
      logPath: {
        id: "logpath",
        default: PG_LOG_PATH,
        helpKey: "ingestion.setupCard.dbmPgLogPathHelp",
      },
      auto: true,
      shell: {
        id: "psql",
        label: raw("psql"),
        icon: tool.terminal,
        inputs: endpointInputs(selfConn),
        connect: "psql -h {host} -p {port} -U postgres -d {database}",
        note: t("ingestion.setupCard.postgresSuperuserNote"),
      },
      prepare: { descriptionKey: "dbmSources.pgPrepareDesc" },
      checkSql: PG_DBM_CHECK_SELF_HOSTED_SQL,
      params: {
        descriptionKey: "dbmSources.pgParamsSelfHostedDesc",
        code: { lang: "ini", raw: PG_DBM_SELF_HOSTED_CONF, filename: "postgresql.conf" },
        note: LOGGING_NOTE,
      },
    },
    {
      id: "docker",
      tab: {
        id: "docker",
        label: raw("Docker"),
        icon: tool.docker,
        descriptionKey: "dbmSources.pgHostingDockerDesc",
        placementHintKey: "dbmSources.pgPlacementDocker",
        coverage: coverageFor("log"),
        machines: DOCKER_MACHINES,
        defaultMachine: "docker",
      },
      // Its own input: the Docker tab's collector usually runs in a container, where localhost is not the host.
      hostId: "dockerHost",
      hostDefault: "host.docker.internal",
      hostLabelKey: "ingestion.setupCard.postgresqlHostLabel",
      hostHelpKey: "dbmSources.pgDockerHostHelp",
      sslmode: "disable",
      logPath: {
        id: "dockerLogpath",
        default: PG_DOCKER_LOG_GLOB,
        helpKey: "dbmSources.dbmPgDockerLogPathHelp",
      },
      auto: true,
      collectorFirst: "docker",
      shell: {
        id: "docker",
        label: raw("Docker"),
        icon: tool.docker,
        connect: "docker exec -i postgres psql -U postgres -d {database}",
      },
      prepare: { descriptionKey: "dbmSources.pgPrepareDesc" },
      checkSql: PG_DBM_CHECK_LOGGING_SQL,
      params: {
        descriptionKey: "dbmSources.pgParamsDockerDesc",
        code: bash(`# The flags below go after the image name; recreate the container so they apply.
docker run -d --name postgres --restart unless-stopped -p 5432:5432 \\
  -e POSTGRES_PASSWORD='change-me' \\
  -v pgdata:/var/lib/postgresql/data \\
  postgres:16 \\
${pgParamsDockerFlags()} \\
${pgLogSettingsDockerFlags()}`),
        note: LOGGING_NOTE,
      },
    },
    {
      id: "kubernetes",
      tab: {
        id: "kubernetes",
        label: raw("Kubernetes"),
        icon: k8sLogo,
        descriptionKey: "dbmSources.pgHostingKubernetesDesc",
        placementHintKey: "dbmSources.pgPlacementKubernetes",
        coverage: coverageFor("k8s"),
        machines: KUBERNETES_MACHINES,
        defaultMachine: "kubernetes",
      },
      hostId: "k8sHost",
      hostDefault: "postgres-rw.default.svc",
      hostLabelKey: "dbmSources.k8sHostLabel",
      sslmode: "disable",
      auto: false,
      collectorFirst: "kubernetes",
      shell: {
        id: "kubectl",
        label: raw("kubectl"),
        icon: k8sLogo,
        inputs: [
          PG_NAMESPACE_INPUT,
          {
            id: "pgPod",
            labelKey: "dbmSources.k8sPgPodLabel",
            default: "postgres-1",
            placeholder: raw("postgres-1"),
            helpKey: "dbmSources.k8sPgPodHelp",
          },
        ],
        connect: "kubectl -n {pgNamespace} exec -i {pgPod} -- psql -U postgres -d {database}",
      },
      prepare: { descriptionKey: "dbmSources.pgPrepareK8sDesc" },
      checkSql: PG_DBM_CHECK_SQL,
      params: {
        descriptionKey: "dbmSources.pgParamsKubernetesDesc",
        variants: [
          {
            id: "cnpg",
            label: raw("CloudNativePG"),
            code: { lang: "yaml", raw: pgParamsCnpgYaml(), filename: "cluster.yaml" },
          },
          {
            id: "bitnami",
            label: raw("Bitnami Helm chart"),
            code: { lang: "yaml", raw: pgParamsBitnamiValues(), filename: "values.yaml" },
          },
        ],
        note: K8S_PARAMS_NOTE,
      },
    },
    managed(
      "rds",
      {
        id: "rds",
        label: raw("Amazon RDS"),
        icon: aws,
        descriptionKey: "dbmSources.pgHostingRdsDesc",
        placementHintKey: "dbmSources.pgPlacementAws",
        coverage: coverageFor("managed", raw("RDS")),
      },
      "rdsHost",
      "mydb.abc123xyz.us-east-1.rds.amazonaws.com",
      {
        descriptionKey: "dbmSources.pgParamsRdsDesc",
        inputs: [
          {
            id: "rdsParamGroup",
            labelKey: "dbmSources.rdsParamGroupLabel",
            default: "my-postgres-params",
            placeholder: raw("my-postgres-params"),
          },
          {
            id: "rdsInstance",
            labelKey: "dbmSources.rdsInstanceLabel",
            default: "mydb",
            placeholder: raw("mydb"),
          },
        ],
        code: bash(`aws rds modify-db-parameter-group \\
  --db-parameter-group-name {rdsParamGroup} \\
  --parameters '${pgParamsRdsJson()}'
# pending-reboot parameters apply on the next reboot:
aws rds reboot-db-instance --db-instance-identifier {rdsInstance}`),
      },
    ),
    managed(
      "aurora",
      {
        id: "aurora",
        label: raw("Amazon Aurora"),
        icon: aws,
        descriptionKey: "dbmSources.pgHostingAuroraDesc",
        placementHintKey: "dbmSources.pgPlacementAws",
        coverage: coverageFor("managed", raw("Aurora")),
      },
      "auroraHost",
      "mydb-instance-1.abc123xyz.us-east-1.rds.amazonaws.com",
      {
        descriptionKey: "dbmSources.pgParamsAuroraDesc",
        inputs: [
          {
            id: "auroraParamGroup",
            labelKey: "dbmSources.auroraClusterParamGroupLabel",
            default: "my-aurora-cluster-params",
            placeholder: raw("my-aurora-cluster-params"),
          },
          {
            id: "auroraInstance",
            labelKey: "dbmSources.auroraInstanceLabel",
            default: "mydb-instance-1",
            placeholder: raw("mydb-instance-1"),
          },
        ],
        code: bash(`aws rds modify-db-cluster-parameter-group \\
  --db-cluster-parameter-group-name {auroraParamGroup} \\
  --parameters '${pgParamsRdsJson()}'
# pending-reboot parameters apply when the writer reboots:
aws rds reboot-db-instance --db-instance-identifier {auroraInstance}`),
      },
    ),
    managed(
      "cloud-sql",
      {
        id: "cloud-sql",
        label: raw("Google Cloud SQL"),
        icon: gcp,
        descriptionKey: "dbmSources.pgHostingCloudSqlDesc",
        placementHintKey: "dbmSources.pgPlacementGcp",
        coverage: coverageFor("managed", raw("Cloud SQL")),
      },
      "cloudSqlHost",
      "10.20.30.40",
      {
        descriptionKey: "dbmSources.pgParamsCloudSqlDesc",
        inputs: [
          {
            id: "cloudSqlInstance",
            labelKey: "dbmSources.cloudSqlInstanceLabel",
            default: "my-postgres",
            placeholder: raw("my-postgres"),
          },
        ],
        code: bash(`# --database-flags REPLACES the instance's flag list: append any flags it already has.
gcloud sql instances patch {cloudSqlInstance} \\
  --database-flags=${pgParamsGcloudFlags()}`),
      },
    ),
    managed(
      "alloydb",
      {
        id: "alloydb",
        label: raw("AlloyDB"),
        icon: gcp,
        descriptionKey: "dbmSources.pgHostingAlloydbDesc",
        placementHintKey: "dbmSources.pgPlacementGcp",
        coverage: coverageFor("managed", raw("AlloyDB")),
      },
      "alloydbHost",
      "10.20.30.40",
      {
        descriptionKey: "dbmSources.pgParamsAlloydbDesc",
        inputs: [
          {
            id: "alloydbInstance",
            labelKey: "dbmSources.alloydbInstanceLabel",
            default: "my-primary",
            placeholder: raw("my-primary"),
          },
          {
            id: "alloydbCluster",
            labelKey: "dbmSources.alloydbClusterLabel",
            default: "my-cluster",
            placeholder: raw("my-cluster"),
          },
          {
            id: "alloydbRegion",
            labelKey: "dbmSources.alloydbRegionLabel",
            default: "us-central1",
            placeholder: raw("us-central1"),
            width: "sm",
          },
        ],
        code: bash(`# --database-flags REPLACES the instance's flag list: append any flags it already has.
gcloud alloydb instances update {alloydbInstance} \\
  --cluster={alloydbCluster} --region={alloydbRegion} \\
  --database-flags=${pgParamsGcloudFlags()}`),
      },
    ),
    managed(
      "azure",
      {
        id: "azure",
        label: raw("Azure Database"),
        icon: getImageURL("images/ingestion/azure.png"),
        descriptionKey: "dbmSources.pgHostingAzureDesc",
        placementHintKey: "dbmSources.pgPlacementAzure",
        coverage: coverageFor("azure"),
      },
      "azureHost",
      "myserver.postgres.database.azure.com",
      {
        descriptionKey: "dbmSources.pgParamsAzureDesc",
        inputs: [
          {
            id: "azureRg",
            labelKey: "dbmSources.azureRgLabel",
            default: "my-resource-group",
            placeholder: raw("my-resource-group"),
          },
          {
            id: "azureServer",
            labelKey: "dbmSources.azureServerLabel",
            default: "myserver",
            placeholder: raw("myserver"),
          },
        ],
        code: bash(`${pgParamsAzCommands()}
# Static parameters apply on restart:
az postgres flexible-server restart -g {azureRg} -n {azureServer}`),
      },
      t("dbmSources.pgAzurePrepareNote"),
    ),
  ];
}

const stepId = (h: PgHosting, base: string) => tabStepId(h.id, base);

const runCommands = (h: PgHosting) => {
  const cmds = collectorRunCommands({
    collectorName: COLLECTOR_NAME,
    namespace: K8S_NAMESPACE,
    collectorNameInputId: COLLECTOR_NAME_INPUT_ID,
    env: [
      ["PGUSER", "{user}"],
      ["PGPASS", PASSWORD_PLACEHOLDER],
    ],
    network: h.id === "self-hosted" ? "host" : h.id === "docker" ? "gateway" : "none",
    logPathId: h.logPath?.id,
  });
  // The image's Postgres keeps log/ at 0700 and its files at 0600 for its own uid; the contrib image runs as 10001.
  return h.id === "docker"
    ? {
        ...cmds,
        docker: cmds.docker.replace(DOCKER_RESTART_FLAG, `${DOCKER_RESTART_FLAG} --user 0`),
      }
    : cmds;
};

const SYSTEMD_SERVICE = systemdServiceScript({
  service: "otelcol-postgres",
  description: "OpenTelemetry Collector for PostgreSQL monitoring",
  env: [
    ["PGUSER", "{user}"],
    ["PGPASS", PASSWORD_PLACEHOLDER],
  ],
});

const SECTION_PREPARE = DBM_SECTION_PREPARE;
const SECTION_COLLECTOR = DBM_SECTION_COLLECTOR;
const SECTION_AZURE_LOGS = "dbmSources.pgSectionAzureLogs" as const;
const SECTION_VERIFY = DBM_SECTION_VERIFY;

export default function postgresCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  const H = hostings(t);
  const logTabs = H.filter((h) => h.logPath).map((h) => h.id);
  const networkTabs = H.filter((h) => !h.logPath).map((h) => h.id);
  // Azure has no log file a collector can read, but its Diagnostic Settings pipeline delivers the same events.
  const verifyLogTabs: PgHostingId[] = [...logTabs, "azure"];
  const verifyNetworkTabs = networkTabs.filter((id) => id !== "azure");
  const containers = (h: PgHosting) => collectorPlace(h);
  const only = (h: PgHosting) => [h.id];

  const pgLogo = getImageURL("images/ingestion/postgres.png");
  // The hosting's shell or any SQL client, through stdin so psql prints every result and honours \c.
  const topQueryDbVariants = (h: PgHosting, code: string): RichCardStepVariant[] =>
    shellSqlVariants(
      { ...h.shell, connect: h.shell.connect.replace("{database}", PG_TOP_QUERY_DATABASE) },
      pgLogo,
      code,
      heredocSqlScript,
    );

  const prepareStep = (h: PgHosting): RichCardStep => ({
    id: stepId(h, "prepare"),
    hostings: only(h),
    sectionKey: SECTION_PREPARE,
    titleKey: "dbmSources.pgPrepareTitle",
    descriptionKey: h.prepare.descriptionKey,
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    inputs: [PG_USER_INPUT, PG_DATABASE_INPUT],
    variants: topQueryDbVariants(h, PG_PREPARE_SQL),
    note: PREPARE_NOTE,
  });

  const checkStep = (h: PgHosting): RichCardStep => ({
    id: stepId(h, "check"),
    hostings: only(h),
    sectionKey: SECTION_PREPARE,
    titleKey: "dbmSources.pgCheckTitle",
    descriptionKey: h.logPath ? "dbmSources.pgCheckLogsDesc" : "dbmSources.pgCheckDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    variants: topQueryDbVariants(h, h.checkSql),
  });

  const paramsStep = (h: PgHosting): RichCardStep => ({
    id: stepId(h, "params"),
    hostings: only(h),
    sectionKey: SECTION_PREPARE,
    titleKey: "dbmSources.pgParamsTitle",
    descriptionKey: h.params.descriptionKey,
    chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
    required: true,
    completeOn: "copy",
    inputs: h.params.inputs,
    code: h.params.code,
    variants: h.params.variants,
    note: h.params.note,
  });

  const quickInstallStep = (h: PgHosting): RichCardStep => {
    const step = dbQuickInstallStep(t, subs, {
      db: "postgres",
      hostInputId: h.hostId,
      hostDefault: h.hostDefault,
      hostLabelKey: h.hostLabelKey,
      sslmode: h.sslmode,
      defaultPort: "5432",
      defaultUser: "myuser",
      defaultDatabase: "postgres",
      dbm: true,
      dbmDefault: true,
      dbmLogPath: h.logPath
        ? {
            id: h.logPath.id,
            default: h.logPath.default,
            labelKey: "ingestion.setupCard.dbmPgLogPathLabel",
            helpKey: h.logPath.helpKey,
          }
        : undefined,
      noLogTail: !h.logPath,
    });
    const tail = `${t("ingestion.setupCard.dbInstallerNote", { version: DBM_CONTRIB_VERSION })} ${t("ingestion.setupCard.dbInstallerManualHint")}`;
    // The role and parameters sit ABOVE this step here, so the shared installer notes' "steps below" would point the wrong way.
    // Without a log file the installer's tail runs against nothing, so the DBM variant says which pages that costs.
    const hostingName = h.tab.labelKey ? t(h.tab.labelKey) : (h.tab.label ?? raw(h.id));
    const noLog = h.logPath
      ? ""
      : ` ${t(
          h.id === "azure"
            ? "dbmSources.pgInstallerNoLogCaveatAzure"
            : "dbmSources.pgInstallerNoLogCaveat",
          { hosting: hostingName },
        )}`;
    const notes: Record<string, I18nText> = {
      metrics: raw(`${t("dbmSources.dbInstallerMetricsOnlyNoteAbove")} ${tail}`),
      "metrics-dbm": raw(`${t("dbmSources.dbInstallerDbmNoteAbove")}${noLog} ${tail}`),
    };
    return {
      ...step,
      id: stepId(h, "quick-install"),
      hostings: only(h),
      sectionKey: SECTION_COLLECTOR,
      variants: step.variants?.map((v) =>
        "variants" in v ? v : { ...v, note: notes[v.id] ?? v.note },
      ),
    };
  };

  const installStep = (h: PgHosting): RichCardStep =>
    manualOnly({
      ...collectorInstallStep(t, DBM_CONTRIB_VERSION, containers(h)),
      id: stepId(h, "install"),
      hostings: only(h),
      sectionKey: SECTION_COLLECTOR,
      // The platform is chosen at the top of the card now, so the shared "pick your platform" line would point at nothing.
      descriptionKey: "dbmSources.pgCollectorInstallDesc",
    });

  const configureStep = (h: PgHosting): RichCardStep => ({
    id: stepId(h, "configure"),
    hostings: only(h),
    sectionKey: SECTION_COLLECTOR,
    mode: "manual",
    titleKey: "ingestion.setupCard.configureCollectorTitle",
    descriptionKey: h.logPath ? "dbmSources.pgConfigureLogDesc" : "dbmSources.pgConfigureDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    required: true,
    completeOn: "copy",
    variantGroup: "os",
    variantToggle: false,
    inputs: [...endpointInputs(h), PG_DATABASE_INPUT],
    variants: logPathVariants(
      h,
      writeConfigVariants(
        pgDbmSetupConfig({ hostId: h.hostId, logPathId: h.logPath?.id, sslmode: h.sslmode }),
        subs,
        containers(h),
      ),
    ),
    note: h.logPath ? CONFIGURE_NOTE_LOG : CONFIGURE_NOTE_NETWORK,
  });

  const logPathVariants = (h: PgHosting, variants: RichCardStepVariant[]) =>
    withLogPathInputs(variants, {
      logPath: h.logPath,
      labelKey: "ingestion.setupCard.dbmPgLogPathLabel",
      windows:
        h.id === "self-hosted"
          ? {
              id: "winLogpath",
              default: PG_WIN_LOG_PATH,
              helpKey: "dbmSources.dbmPgWinLogPathHelp",
            }
          : undefined,
    });

  const runStep = (h: PgHosting): RichCardStep => ({
    id: stepId(h, "run"),
    hostings: only(h),
    sectionKey: SECTION_COLLECTOR,
    mode: "manual",
    titleKey: "ingestion.setupCard.runCollectorTitle",
    descriptionKey: "dbmSources.pgRunDesc",
    chip: { kind: "run", labelKey: "ingestion.setupCard.chipRun" },
    completeOn: "copy",
    variantGroup: "os",
    variantToggle: false,
    variants: withCollectorNameInput(
      collectorRunVariants(runCommands(h), containers(h)),
      COLLECTOR_NAME,
    ),
  });

  // Linux only has a unit to show; other machines read the description and get no code block.
  const runServiceStep = (h: PgHosting): RichCardStep => ({
    id: stepId(h, "run-service"),
    hostings: only(h),
    sectionKey: SECTION_COLLECTOR,
    mode: "manual",
    titleKey: "dbmSources.pgRunServiceTitle",
    descriptionKey: "dbmSources.pgRunServiceDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    collapsed: true,
    variantGroup: "os",
    variantToggle: false,
    variants: systemdServiceVariants(SYSTEMD_SERVICE, containers(h)),
  });

  // Flexible Server never exposes its log file; Diagnostic Settings → Event Hub → a Function that emits the
  // card's own filelog attribute names is the only route to deadlocks, slow statements and executed plans.
  const azureLogsSteps: RichCardStep[] = [
    {
      id: "azure-logs-params",
      hostings: ["azure"],
      sectionKey: SECTION_AZURE_LOGS,
      titleKey: "dbmSources.pgAzureLogsParamsTitle",
      descriptionKey: "dbmSources.pgAzureLogsParamsDesc",
      chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
      completeOn: "copy",
      collapsed: true,
      code: bash(pgAzureLogParamsCommands()),
    },
    {
      id: "azure-logs-deploy",
      hostings: ["azure"],
      sectionKey: SECTION_AZURE_LOGS,
      titleKey: "dbmSources.pgAzureLogsDeployTitle",
      descriptionKey: "dbmSources.pgAzureLogsDeployDesc",
      chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
      completeOn: "copy",
      collapsed: true,
      inputs: [
        {
          id: "azureLogsRg",
          labelKey: "dbmSources.azureLogsRgLabel",
          default: "rg-openobserve-postgres-logs",
          placeholder: raw("rg-openobserve-postgres-logs"),
        },
        {
          id: "azureLocation",
          labelKey: "dbmSources.azureLocationLabel",
          default: "eastus",
          placeholder: raw("eastus"),
          width: "sm",
        },
      ],
      code: bash(applySubs(azurePgLogsDeployCommand(), subs)),
      links: [
        { id: "deploy-to-azure", label: raw("Deploy to Azure"), href: AZURE_PG_LOGS_PORTAL_URL },
      ],
      note: t("dbmSources.pgAzureLogsDeployNote"),
    },
  ];

  const dbmLinks = dbmPageLinks;

  // 300s: the pg table/index recipes tick every 5 minutes, not every 60s.
  const verifyDbm = dbmVerifyStep("full", true, "300s", "plain");
  const verifyNote = raw(
    `${t("dbmSources.dbmEnterpriseTabsNote")} ${t("dbmSources.pgVerifyExplainNoise")}`,
  );
  // Table and index stats carry no database column, so two cards on one server share one Table health view.
  const verifyNetworkNote = raw(`${verifyNote} ${t("dbmSources.pgVerifyTableHealthPerInstance")}`);

  return {
    provider: {
      id: "postgres",
      name: raw("Postgres"),
      tagline: t("dbmSources.pgTagline"),
      logo: getImageURL("images/ingestion/postgres.png"),
      tone: "#336791",
      metaBadges: [t("common.metrics"), t("common.logs")],
    },
    hostings: H.map((h) => h.tab),
    machines: collectorMachines(t),
    setupModes: DB_SETUP_MODES,
    steps: [
      ...H.map(prepareStep),
      ...H.map(paramsStep),
      // Sits with the parameters because both edit postgresql.conf and share one restart.
      {
        id: "dbm-auto-explain",
        hostings: logTabs,
        sectionKey: SECTION_PREPARE,
        titleKey: "ingestion.setupCard.dbmPgAutoExplainTitle",
        descriptionKey: "ingestion.setupCard.dbmPgAutoExplainDesc",
        chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
        completeOn: "copy",
        collapsed: true,
        code: { lang: "ini", raw: PG_DBM_AUTO_EXPLAIN_CONF, filename: "postgresql.conf" },
        note: AUTO_EXPLAIN_NOTE,
      },
      ...H.map(checkStep),
      ...H.filter((h) => h.auto).map(quickInstallStep),
      ...H.map(installStep),
      ...H.map(configureStep),
      ...H.map(runStep),
      ...H.filter((h) => h.logPath).map(runServiceStep),
      {
        id: "verify",
        sectionKey: SECTION_COLLECTOR,
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "ingestion.setupCard.verifyPostgresqlMetricsDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipMetrics" },
        completeOn: "detect",
        detectionAnchor: true,
        // Plain-English summary, NOT the pg_stat_database counter names — so these are translated.
        pills: [
          t("ingestion.setupCard.pillActiveBackends"),
          t("ingestion.setupCard.pillCommits"),
          t("ingestion.setupCard.pillRollbacks"),
          t("ingestion.setupCard.pillDatabaseSize"),
          t("ingestion.setupCard.pillBlocksRead"),
        ],
      },
      // After the collector's own verify step: the pipeline is a separate, optional route, not a collector step.
      ...azureLogsSteps,
      {
        ...verifyDbm,
        hostings: verifyLogTabs,
        sectionKey: SECTION_VERIFY,
        titleKey: "dbmSources.pgVerifyLogTitle",
        pills: undefined,
        links: dbmLinks(true),
        note: verifyNote,
      },
      {
        ...verifyDbm,
        id: "verify-dbm-network",
        hostings: verifyNetworkTabs,
        sectionKey: SECTION_VERIFY,
        titleKey: "dbmSources.pgVerifyNetworkTitle",
        descriptionKey: "dbmSources.dbmVerifyNetworkDesc",
        // No Deadlocks link: no log reaches these hosts, so the page would stay empty.
        pills: undefined,
        links: dbmLinks(false),
        note: verifyNetworkNote,
      },
    ],
    detect: {
      streamType: "metrics",
      match: "keyword",
      streamName: "postgresql",
      filter: "",
    },
    extras: { uninstall: dbUninstallExtra() },
    docUrl: "https://openobserve.ai/blog/how-to-monitor-postgresql-performance",
    docLinks: [{ label: t("dbmSources.pgAzureLogsDocLink"), url: AZURE_PG_LOGS_README_URL }],
  };
}
