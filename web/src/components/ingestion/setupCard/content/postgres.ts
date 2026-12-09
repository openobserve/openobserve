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
  RichCardHostingCoverage,
  RichCardInput,
  RichCardMachine,
  RichCardStep,
  RichCardStepVariant,
} from "../types";
import { applySubs } from "../subs";
import {
  type CollectorPlace,
  collectorInstallStep,
  collectorRunVariants,
  contribImage,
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

export type PgHostingId =
  "self-hosted" | "docker" | "kubernetes" | "rds" | "aurora" | "cloud-sql" | "alloydb" | "azure";

/** The role, its read grant and the extension in one block, so no tab can ship a role that sees nothing. */
export const PG_PREPARE_SQL = `CREATE ROLE {user} WITH LOGIN PASSWORD 'change-me';
GRANT pg_monitor TO {user};
CREATE EXTENSION IF NOT EXISTS pg_stat_statements;
-- Optional: estimated plans for INSERT/UPDATE/DELETE need the table privilege, not just pg_monitor.
-- GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO {user};`;

/** The monitoring role's name, typed once on the role step and carried into every later command. */
export const PG_USER_INPUT: RichCardInput = {
  id: "user",
  labelKey: "ingestion.setupCard.pgUserLabel",
  default: "myuser",
  placeholder: raw("myuser"),
  helpKey: "ingestion.setupCard.pgUserHelp",
  width: "sm",
};
// CREATE EXTENSION is per database, so the role step must run in the one the collector will read.
export const PG_DATABASE_INPUT: RichCardInput = {
  id: "database",
  labelKey: "ingestion.setupCard.dbmDatabaseLabel",
  default: "postgres",
  placeholder: raw("postgres"),
  helpKey: "ingestion.setupCard.pgDatabaseHelp",
};

const PASSWORD_PLACEHOLDER = "change-me";
const PG_WIN_LOG_PATH = "C:\\Program Files\\PostgreSQL\\16\\data\\log\\postgresql-*.log";

// Verified on the rig (contrib 0.158.0, Postgres 16): EXPLAIN of a write needs the table privilege, so plans for writes fail with "permission denied" on pg_monitor alone.
const PREPARE_NOTE = raw(
  "pg_monitor is what lets the collector read OTHER sessions' query text; without it the Blocked queries page can show that something is blocking, but never what. It does NOT include privileges on your tables, and the receiver's EXPLAIN pass runs under this role: estimated plans for SELECTs work, but EXPLAIN of an INSERT, UPDATE or DELETE fails with 'failed to explain statement: permission denied' and those plans come back empty while everything else works. The commented GRANT buys exactly that — estimated plans for write statements — at the cost of a monitoring role that can read and change your data; grant it per schema if you take it. pg_stat_statements is what server top queries read; creating the extension here is safe, its counters start filling after the restart in the next step.",
);

const PG_LOG_PATH = "/var/log/postgresql/postgresql*.log";
const COLLECTOR_NAME = "o2-postgres-collector";
const K8S_NAMESPACE = "o2-collectors";

const psqlCmd = (connect: string) => `${connect} -c "${PG_PREPARE_SQL}"`;
// psql -c shows only the LAST statement's result, so a multi-query check goes through stdin.
const psqlScript = (connect: string, sql: string) => `${connect} <<'SQL'
${sql}
SQL`;

/** The shell each hosting reaches psql through; the role step and the self-check both run in it. */
interface PgShell {
  id: string;
  label: I18nText;
  icon: string;
  connect: string;
  inputs?: RichCardInput[];
  note?: I18nText;
}

interface PgHosting {
  id: PgHostingId;
  tab: RichCardHosting;
  /** Card input that holds the endpoint; one per tab so each keeps its own value and example. */
  hostId: string;
  hostDefault: string;
  hostLabelKey: I18nKey;
  hostHelpKey?: I18nKey;
  sslmode: "disable" | "require";
  /** Present only where a collector can read the server log; its id is per tab for the same reason as hostId. */
  logPath?: { id: string; default: string; helpKey: I18nKey };
  /** The one-command installer runs on a host; a cluster has none to run it on. */
  auto: boolean;
  collectorFirst?: CollectorPlace;
  shell: PgShell;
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

const sqlClientVariant = (icon: string, sql: string): RichCardStepVariant => ({
  id: "sql-client",
  labelKey: "ingestion.setupCard.sqlClientGuiVariant",
  icon,
  code: { lang: "sql", raw: sql },
});

const endpointInputs = (
  h: Pick<PgHosting, "hostId" | "hostDefault" | "hostLabelKey" | "hostHelpKey">,
): RichCardInput[] => [
  {
    id: h.hostId,
    labelKey: h.hostLabelKey,
    default: h.hostDefault,
    placeholder: raw(h.hostDefault),
    helpKey: h.hostHelpKey,
  },
  {
    id: "port",
    labelKey: "ingestion.setupCard.portLabel",
    default: "5432",
    placeholder: raw("5432"),
    width: "sm",
  },
];

const ADMIN_USER_INPUT: RichCardInput = {
  id: "adminUser",
  labelKey: "ingestion.setupCard.pgAdminUserLabel",
  default: "postgres",
  placeholder: raw("postgres"),
  helpKey: "ingestion.setupCard.pgAdminUserHelp",
  width: "sm",
};

/** psql over the network, as the managed tabs connect: the admin login, TLS on, against the primary endpoint. */
const managedShell = (
  h: Pick<PgHosting, "hostId" | "hostDefault" | "hostLabelKey">,
  terminalIcon: string,
  note?: I18nText,
): PgShell => ({
  id: "psql",
  label: raw("psql"),
  icon: terminalIcon,
  inputs: [...endpointInputs(h), ADMIN_USER_INPUT],
  connect: `psql "host={${h.hostId}} port={port} dbname={database} user={adminUser} sslmode=require"`,
  note,
});

const PG_NAMESPACE_INPUT: RichCardInput = {
  id: "pgNamespace",
  labelKey: "ingestion.setupCard.k8sPgNamespaceLabel",
  default: "default",
  placeholder: raw("default"),
  width: "sm",
};

const bash = (lines: string): RichCardCode => ({ lang: "bash", raw: lines });

/** Signals in the order the pages appear: the network ones first, then the three that need the server log. */
const COVERAGE_SIGNALS: { id: string; labelKey: I18nKey }[] = [
  { id: "metrics", labelKey: "ingestion.setupCard.pgCoverageMetrics" },
  { id: "activity", labelKey: "ingestion.setupCard.pgCoverageActivity" },
  { id: "top-queries", labelKey: "ingestion.setupCard.pgCoverageTopQueries" },
  { id: "blocked-queries", labelKey: "ingestion.setupCard.pgCoverageBlockedQueries" },
  { id: "table-health", labelKey: "ingestion.setupCard.pgCoverageTableHealth" },
  { id: "deadlocks", labelKey: "ingestion.setupCard.pgCoverageDeadlocks" },
  { id: "slow-statements", labelKey: "ingestion.setupCard.pgCoverageSlowStatements" },
  { id: "executed-plans", labelKey: "ingestion.setupCard.pgCoverageExecutedPlans" },
];
const LOG_SIGNALS = new Set(["deadlocks", "slow-statements", "executed-plans"]);

function hostings(t: TranslateFn): PgHosting[] {
  const tool = sharedToolIcons();
  // Only the log-fed signals differ by hosting, and only their reason does.
  const coverageFor = (
    kind: "log" | "k8s" | "managed" | "azure",
    provider?: I18nText,
  ): RichCardHostingCoverage[] =>
    COVERAGE_SIGNALS.map(({ id, labelKey }) => {
      if (!LOG_SIGNALS.has(id) || kind === "log") return { id, labelKey, state: "yes" };
      if (kind === "k8s")
        return { id, labelKey, state: "no", whyKey: "ingestion.setupCard.pgCoverageWhyK8s" };
      if (kind === "azure")
        return {
          id,
          labelKey,
          state: "optional",
          whyKey: "ingestion.setupCard.pgCoverageWhyAzure",
        };
      return {
        id,
        labelKey,
        state: "no",
        why: t(
          id === "executed-plans"
            ? "ingestion.setupCard.pgCoverageWhyManagedPlans"
            : "ingestion.setupCard.pgCoverageWhyManaged",
          { provider },
        ),
      };
    });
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
      hostLabelKey: "ingestion.setupCard.pgEndpointLabel" as const,
    };
    return {
      id,
      tab,
      ...conn,
      sslmode: "require",
      auto: true,
      shell: managedShell(conn, tool.terminal, prepareNote),
      prepare: { descriptionKey: "ingestion.setupCard.pgPrepareManagedDesc" },
      checkSql: PG_DBM_CHECK_SQL,
      params,
    };
  };

  // The host value doubles as the instance name every DBM page groups by, so its help says so.
  const selfConn = {
    hostId: "host",
    hostDefault: "localhost",
    hostLabelKey: "ingestion.setupCard.postgresqlHostLabel" as const,
    hostHelpKey: "ingestion.setupCard.pgHostIdentityHelp" as const,
  };

  return [
    {
      id: "self-hosted",
      tab: {
        id: "self-hosted",
        labelKey: "ingestion.setupCard.hostingSelfHosted",
        icon: getImageURL("images/common/linux.svg"),
        descriptionKey: "ingestion.setupCard.pgHostingSelfHostedDesc",
        placementHintKey: "ingestion.setupCard.pgPlacementSelfHosted",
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
      prepare: { descriptionKey: "ingestion.setupCard.pgPrepareDesc" },
      checkSql: PG_DBM_CHECK_SELF_HOSTED_SQL,
      params: {
        descriptionKey: "ingestion.setupCard.pgParamsSelfHostedDesc",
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
        descriptionKey: "ingestion.setupCard.pgHostingDockerDesc",
        placementHintKey: "ingestion.setupCard.pgPlacementDocker",
        coverage: coverageFor("log"),
        machines: DOCKER_MACHINES,
        defaultMachine: "docker",
      },
      // Its own input: the Docker tab's collector usually runs in a container, where localhost is not the host.
      hostId: "dockerHost",
      hostDefault: "host.docker.internal",
      hostLabelKey: "ingestion.setupCard.postgresqlHostLabel",
      hostHelpKey: "ingestion.setupCard.pgDockerHostHelp",
      sslmode: "disable",
      logPath: {
        id: "dockerLogpath",
        default: PG_DOCKER_LOG_GLOB,
        helpKey: "ingestion.setupCard.dbmPgDockerLogPathHelp",
      },
      auto: true,
      collectorFirst: "docker",
      shell: {
        id: "docker",
        label: raw("Docker"),
        icon: tool.docker,
        connect: "docker exec -i postgres psql -U postgres -d {database}",
      },
      prepare: { descriptionKey: "ingestion.setupCard.pgPrepareDesc" },
      checkSql: PG_DBM_CHECK_LOGGING_SQL,
      params: {
        descriptionKey: "ingestion.setupCard.pgParamsDockerDesc",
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
        descriptionKey: "ingestion.setupCard.pgHostingKubernetesDesc",
        placementHintKey: "ingestion.setupCard.pgPlacementKubernetes",
        coverage: coverageFor("k8s"),
        machines: KUBERNETES_MACHINES,
        defaultMachine: "kubernetes",
      },
      hostId: "k8sHost",
      hostDefault: "postgres-rw.default.svc",
      hostLabelKey: "ingestion.setupCard.k8sHostLabel",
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
            labelKey: "ingestion.setupCard.k8sPgPodLabel",
            default: "postgres-1",
            placeholder: raw("postgres-1"),
            helpKey: "ingestion.setupCard.k8sPgPodHelp",
          },
        ],
        connect: "kubectl -n {pgNamespace} exec -i {pgPod} -- psql -U postgres -d {database}",
      },
      prepare: { descriptionKey: "ingestion.setupCard.pgPrepareK8sDesc" },
      checkSql: PG_DBM_CHECK_SQL,
      params: {
        descriptionKey: "ingestion.setupCard.pgParamsKubernetesDesc",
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
        descriptionKey: "ingestion.setupCard.pgHostingRdsDesc",
        placementHintKey: "ingestion.setupCard.pgPlacementAws",
        coverage: coverageFor("managed", raw("RDS")),
      },
      "rdsHost",
      "mydb.abc123xyz.us-east-1.rds.amazonaws.com",
      {
        descriptionKey: "ingestion.setupCard.pgParamsRdsDesc",
        inputs: [
          {
            id: "rdsParamGroup",
            labelKey: "ingestion.setupCard.rdsParamGroupLabel",
            default: "my-postgres-params",
            placeholder: raw("my-postgres-params"),
          },
          {
            id: "rdsInstance",
            labelKey: "ingestion.setupCard.rdsInstanceLabel",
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
        descriptionKey: "ingestion.setupCard.pgHostingAuroraDesc",
        placementHintKey: "ingestion.setupCard.pgPlacementAws",
        coverage: coverageFor("managed", raw("Aurora")),
      },
      "auroraHost",
      "mydb-instance-1.abc123xyz.us-east-1.rds.amazonaws.com",
      {
        descriptionKey: "ingestion.setupCard.pgParamsAuroraDesc",
        inputs: [
          {
            id: "auroraParamGroup",
            labelKey: "ingestion.setupCard.auroraClusterParamGroupLabel",
            default: "my-aurora-cluster-params",
            placeholder: raw("my-aurora-cluster-params"),
          },
          {
            id: "auroraInstance",
            labelKey: "ingestion.setupCard.auroraInstanceLabel",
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
        descriptionKey: "ingestion.setupCard.pgHostingCloudSqlDesc",
        placementHintKey: "ingestion.setupCard.pgPlacementGcp",
        coverage: coverageFor("managed", raw("Cloud SQL")),
      },
      "cloudSqlHost",
      "10.20.30.40",
      {
        descriptionKey: "ingestion.setupCard.pgParamsCloudSqlDesc",
        inputs: [
          {
            id: "cloudSqlInstance",
            labelKey: "ingestion.setupCard.cloudSqlInstanceLabel",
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
        descriptionKey: "ingestion.setupCard.pgHostingAlloydbDesc",
        placementHintKey: "ingestion.setupCard.pgPlacementGcp",
        coverage: coverageFor("managed", raw("AlloyDB")),
      },
      "alloydbHost",
      "10.20.30.40",
      {
        descriptionKey: "ingestion.setupCard.pgParamsAlloydbDesc",
        inputs: [
          {
            id: "alloydbInstance",
            labelKey: "ingestion.setupCard.alloydbInstanceLabel",
            default: "my-primary",
            placeholder: raw("my-primary"),
          },
          {
            id: "alloydbCluster",
            labelKey: "ingestion.setupCard.alloydbClusterLabel",
            default: "my-cluster",
            placeholder: raw("my-cluster"),
          },
          {
            id: "alloydbRegion",
            labelKey: "ingestion.setupCard.alloydbRegionLabel",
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
        descriptionKey: "ingestion.setupCard.pgHostingAzureDesc",
        placementHintKey: "ingestion.setupCard.pgPlacementAzure",
        coverage: coverageFor("azure"),
      },
      "azureHost",
      "myserver.postgres.database.azure.com",
      {
        descriptionKey: "ingestion.setupCard.pgParamsAzureDesc",
        inputs: [
          {
            id: "azureRg",
            labelKey: "ingestion.setupCard.azureRgLabel",
            default: "my-resource-group",
            placeholder: raw("my-resource-group"),
          },
          {
            id: "azureServer",
            labelKey: "ingestion.setupCard.azureServerLabel",
            default: "myserver",
            placeholder: raw("myserver"),
          },
        ],
        code: bash(`${pgParamsAzCommands()}
# Static parameters apply on restart:
az postgres flexible-server restart -g {azureRg} -n {azureServer}`),
      },
      t("ingestion.setupCard.pgAzurePrepareNote"),
    ),
  ];
}

/** Step ids stay bare on the first tab, which is what the existing specs and deep links name. */
const stepId = (h: PgHosting, base: string) => (h.id === "self-hosted" ? base : `${base}-${h.id}`);

const runCommands = (h: PgHosting) => {
  const image = contribImage(DBM_CONTRIB_VERSION);
  // The log directory is mounted at its own path so the glob in config.yaml resolves unchanged inside the container.
  const logMount = h.logPath
    ? ` \\\n  -v "$(dirname '{${h.logPath.id}}'):$(dirname '{${h.logPath.id}}'):ro"`
    : "";
  // A database on the host's loopback needs host networking (Linux only); a published container port is
  // reachable everywhere through host.docker.internal once the gateway alias exists.
  const network =
    h.id === "self-hosted"
      ? " \\\n  --network host"
      : h.id === "docker"
        ? " \\\n  --add-host=host.docker.internal:host-gateway"
        : "";
  const creds = `PGUSER='{user}' PGPASS='${PASSWORD_PLACEHOLDER}'`;
  return {
    unix: `${creds} otelcol-contrib --config ./config.yaml`,
    windows: `$env:PGUSER='{user}'; $env:PGPASS='${PASSWORD_PLACEHOLDER}'
.\\otelcol-contrib.exe --config .\\config.yaml`,
    docker: `docker run -d --name ${COLLECTOR_NAME} --restart unless-stopped${network} \\
  -e PGUSER='{user}' -e PGPASS='${PASSWORD_PLACEHOLDER}' \\
  -v "$PWD/config.yaml:/etc/otelcol-contrib/config.yaml:ro"${logMount} \\
  ${image}`,
    kubernetes: `kubectl -n ${K8S_NAMESPACE} create secret generic ${COLLECTOR_NAME} \\
  --from-literal=PGUSER='{user}' --from-literal=PGPASS='${PASSWORD_PLACEHOLDER}' \\
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n ${K8S_NAMESPACE} create configmap ${COLLECTOR_NAME} --from-file=config.yaml \\
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n ${K8S_NAMESPACE} apply -f - <<'EOF'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${COLLECTOR_NAME}
spec:
  replicas: 1
  selector:
    matchLabels:
      app: ${COLLECTOR_NAME}
  template:
    metadata:
      labels:
        app: ${COLLECTOR_NAME}
    spec:
      containers:
        - name: otelcol
          image: ${image}
          args: ["--config=/etc/otelcol-contrib/config.yaml"]
          envFrom:
            - secretRef:
                name: ${COLLECTOR_NAME}
          volumeMounts:
            - name: config
              mountPath: /etc/otelcol-contrib
          resources:
            limits:
              memory: 1Gi
      volumes:
        - name: config
          configMap:
            name: ${COLLECTOR_NAME}
EOF
kubectl -n ${K8S_NAMESPACE} rollout restart deployment/${COLLECTOR_NAME}`,
  };
};

// The env file keeps the password out of the unit, which `systemctl cat` prints to anyone who can read units.
const SYSTEMD_SERVICE = `sudo install -d -m 755 /etc/otelcol-postgres && sudo cp config.yaml /etc/otelcol-postgres/config.yaml
sudo install -m 600 /dev/stdin /etc/otelcol-postgres.env <<'ENV'
PGUSER={user}
PGPASS=${PASSWORD_PLACEHOLDER}
ENV
sudo tee /etc/systemd/system/otelcol-postgres.service >/dev/null <<'UNIT'
[Unit]
Description=OpenTelemetry Collector for PostgreSQL monitoring
After=network-online.target

[Service]
EnvironmentFile=/etc/otelcol-postgres.env
ExecStart=/usr/local/bin/otelcol-contrib --config /etc/otelcol-postgres/config.yaml
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload && sudo systemctl enable --now otelcol-postgres
systemctl status otelcol-postgres --no-pager`;

// install.sh is a systemd/launchd script, so the one-command path exists only on Linux and macOS.
const MANUAL_ONLY_MACHINES = new Set(["windows-amd64", "docker", "kubernetes"]);
const HOST_MACHINES = [
  "linux-amd64",
  "linux-arm64",
  "darwin-arm64",
  "darwin-amd64",
  "windows-amd64",
];
// A database outside a cluster is not watched from one; a cluster is watched from inside it or a VM.
const SELF_HOSTED_MACHINES = [...HOST_MACHINES, "docker"];
const DOCKER_MACHINES = ["docker", ...HOST_MACHINES];
const KUBERNETES_MACHINES = ["kubernetes", "linux-amd64", "linux-arm64"];

/** The picker's ids ARE the "os" variant ids, taken from the install step so the two can never drift. */
const collectorMachines = (t: TranslateFn): RichCardMachine[] =>
  (collectorInstallStep(t, DBM_CONTRIB_VERSION, { containers: true }).variants ?? []).flatMap(
    (v) =>
      "variants" in v
        ? []
        : [
            {
              id: v.id,
              label: v.label,
              labelKey: v.labelKey,
              icon: v.icon,
              iconInvertDark: v.iconInvertDark,
              modes: MANUAL_ONLY_MACHINES.has(v.id) ? ["manual" as const] : undefined,
            },
          ],
  );

// Section labels: the collector and the Azure ARM pipeline are different mechanisms and must read as such.
const SECTION_PREPARE = "ingestion.setupCard.pgSectionPrepare" as const;
const SECTION_COLLECTOR = "ingestion.setupCard.pgSectionCollector" as const;
const SECTION_AZURE_LOGS = "ingestion.setupCard.pgSectionAzureLogs" as const;
const SECTION_VERIFY = "ingestion.setupCard.pgSectionVerify" as const;

export default function postgresCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  const H = hostings(t);
  const logTabs = H.filter((h) => h.logPath).map((h) => h.id);
  const networkTabs = H.filter((h) => !h.logPath).map((h) => h.id);
  // Azure has no log file a collector can read, but its Diagnostic Settings pipeline delivers the same events.
  const verifyLogTabs: PgHostingId[] = [...logTabs, "azure"];
  const verifyNetworkTabs = networkTabs.filter((id) => id !== "azure");
  const containers = (h: PgHosting) => ({ containers: true, first: h.collectorFirst });
  const only = (h: PgHosting) => [h.id];

  const pgLogo = getImageURL("images/ingestion/postgres.png");
  // The same two ways in on every step that runs SQL: the hosting's shell, or any SQL client.
  const sqlVariants = (h: PgHosting, code: string, script = false): RichCardStepVariant[] => [
    {
      id: h.shell.id,
      label: h.shell.label,
      icon: h.shell.icon,
      inputs: h.shell.inputs,
      code: bash(script ? psqlScript(h.shell.connect, code) : psqlCmd(h.shell.connect)),
      note: h.shell.note,
    },
    sqlClientVariant(pgLogo, code),
  ];

  const prepareStep = (h: PgHosting): RichCardStep => ({
    id: stepId(h, "prepare"),
    hostings: only(h),
    sectionKey: SECTION_PREPARE,
    titleKey: "ingestion.setupCard.pgPrepareTitle",
    descriptionKey: h.prepare.descriptionKey,
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    inputs: [PG_USER_INPUT, PG_DATABASE_INPUT],
    variants: sqlVariants(h, PG_PREPARE_SQL),
    note: PREPARE_NOTE,
  });

  const checkStep = (h: PgHosting): RichCardStep => ({
    id: stepId(h, "check"),
    hostings: only(h),
    sectionKey: SECTION_PREPARE,
    titleKey: "ingestion.setupCard.pgCheckTitle",
    descriptionKey: h.logPath
      ? "ingestion.setupCard.pgCheckLogsDesc"
      : "ingestion.setupCard.pgCheckDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    variants: sqlVariants(h, h.checkSql, true),
  });

  const paramsStep = (h: PgHosting): RichCardStep => ({
    id: stepId(h, "params"),
    hostings: only(h),
    sectionKey: SECTION_PREPARE,
    titleKey: "ingestion.setupCard.pgParamsTitle",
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
    });
    const tail = `${t("ingestion.setupCard.dbInstallerNote", { version: DBM_CONTRIB_VERSION })} ${t("ingestion.setupCard.dbInstallerManualHint")}`;
    // The role and parameters sit ABOVE this step here, so the shared installer notes' "steps below" would point the wrong way.
    // Without a log file the installer's tail runs against nothing, so the DBM variant says which pages that costs.
    const hostingName = h.tab.labelKey ? t(h.tab.labelKey) : (h.tab.label ?? raw(h.id));
    const noLog = h.logPath
      ? ""
      : ` ${t(
          h.id === "azure"
            ? "ingestion.setupCard.pgInstallerNoLogCaveatAzure"
            : "ingestion.setupCard.pgInstallerNoLogCaveat",
          { hosting: hostingName },
        )}`;
    const notes: Record<string, I18nText> = {
      metrics: raw(`${t("ingestion.setupCard.dbInstallerMetricsOnlyNoteAbove")} ${tail}`),
      "metrics-dbm": raw(`${t("ingestion.setupCard.dbInstallerDbmNoteAbove")}${noLog} ${tail}`),
    };
    return {
      ...step,
      id: stepId(h, "quick-install"),
      hostings: only(h),
      sectionKey: SECTION_COLLECTOR,
      // install.sh connects with sslmode=require; where the card itself expects no SSL, the user must know before copying.
      ...(h.sslmode === "disable"
        ? { descriptionKey: "ingestion.setupCard.pgQuickInstallSslDesc" as const }
        : {}),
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
      descriptionKey: "ingestion.setupCard.pgCollectorInstallDesc",
    });

  const configureStep = (h: PgHosting): RichCardStep => ({
    id: stepId(h, "configure"),
    hostings: only(h),
    sectionKey: SECTION_COLLECTOR,
    mode: "manual",
    titleKey: "ingestion.setupCard.configureCollectorTitle",
    descriptionKey: h.logPath
      ? "ingestion.setupCard.pgConfigureLogDesc"
      : "ingestion.setupCard.pgConfigureDesc",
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

  // The log path lives on the variant, because a Windows collector reads a Windows path and must not see the Linux field.
  const logPathVariants = (
    h: PgHosting,
    variants: RichCardStepVariant[],
  ): RichCardStepVariant[] => {
    if (!h.logPath) return variants;
    const logInput: RichCardInput = {
      id: h.logPath.id,
      labelKey: "ingestion.setupCard.dbmPgLogPathLabel",
      default: h.logPath.default,
      placeholder: raw(h.logPath.default),
      helpKey: h.logPath.helpKey,
    };
    const winInput: RichCardInput = {
      id: "winLogpath",
      labelKey: "ingestion.setupCard.dbmPgLogPathLabel",
      default: PG_WIN_LOG_PATH,
      placeholder: raw(PG_WIN_LOG_PATH),
      helpKey: "ingestion.setupCard.dbmPgWinLogPathHelp",
    };
    const toWin = (text?: string) => text?.replaceAll(`{${h.logPath!.id}}`, "{winLogpath}");
    return variants.map((v) =>
      v.id === "windows-amd64" && h.id === "self-hosted"
        ? {
            ...v,
            inputs: [winInput],
            code: { ...v.code, raw: toWin(v.code.raw)!, masked: toWin(v.code.masked) },
          }
        : { ...v, inputs: [logInput] },
    );
  };

  const runStep = (h: PgHosting): RichCardStep => ({
    id: stepId(h, "run"),
    hostings: only(h),
    sectionKey: SECTION_COLLECTOR,
    mode: "manual",
    titleKey: "ingestion.setupCard.runCollectorTitle",
    descriptionKey: "ingestion.setupCard.pgRunDesc",
    chip: { kind: "run", labelKey: "ingestion.setupCard.chipRun" },
    completeOn: "copy",
    variantGroup: "os",
    variantToggle: false,
    variants: collectorRunVariants(runCommands(h), containers(h)),
  });

  // Linux only has a unit to show; other machines read the description and get no code block.
  const runServiceStep = (h: PgHosting): RichCardStep => ({
    id: stepId(h, "run-service"),
    hostings: only(h),
    sectionKey: SECTION_COLLECTOR,
    mode: "manual",
    titleKey: "ingestion.setupCard.pgRunServiceTitle",
    descriptionKey: "ingestion.setupCard.pgRunServiceDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    collapsed: true,
    variantGroup: "os",
    variantToggle: false,
    variants: collectorRunVariants(
      { unix: SYSTEMD_SERVICE, windows: "", docker: "", kubernetes: "" },
      containers(h),
    ).filter((v) => v.id.startsWith("linux-")),
  });

  // Flexible Server never exposes its log file; Diagnostic Settings → Event Hub → a Function that emits the
  // card's own filelog attribute names is the only route to deadlocks, slow statements and executed plans.
  const azureLogsSteps: RichCardStep[] = [
    {
      id: "azure-logs-params",
      hostings: ["azure"],
      sectionKey: SECTION_AZURE_LOGS,
      titleKey: "ingestion.setupCard.pgAzureLogsParamsTitle",
      descriptionKey: "ingestion.setupCard.pgAzureLogsParamsDesc",
      chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
      completeOn: "copy",
      collapsed: true,
      code: bash(pgAzureLogParamsCommands()),
    },
    {
      id: "azure-logs-deploy",
      hostings: ["azure"],
      sectionKey: SECTION_AZURE_LOGS,
      titleKey: "ingestion.setupCard.pgAzureLogsDeployTitle",
      descriptionKey: "ingestion.setupCard.pgAzureLogsDeployDesc",
      chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
      completeOn: "copy",
      collapsed: true,
      inputs: [
        {
          id: "azureLogsRg",
          labelKey: "ingestion.setupCard.azureLogsRgLabel",
          default: "rg-openobserve-postgres-logs",
          placeholder: raw("rg-openobserve-postgres-logs"),
        },
        {
          id: "azureLocation",
          labelKey: "ingestion.setupCard.azureLocationLabel",
          default: "eastus",
          placeholder: raw("eastus"),
          width: "sm",
        },
      ],
      code: bash(applySubs(azurePgLogsDeployCommand(), subs)),
      links: [
        { id: "deploy-to-azure", label: raw("Deploy to Azure"), href: AZURE_PG_LOGS_PORTAL_URL },
      ],
      note: t("ingestion.setupCard.pgAzureLogsDeployNote"),
    },
  ];

  const dbmLinks = (deadlocks: boolean) => [
    { id: "activity", label: raw("Activity"), to: "/infra/databases/activity" },
    { id: "queries", label: raw("Queries"), to: "/infra/databases/queries" },
    { id: "blocking", label: raw("Blocked queries"), to: "/infra/databases/blocking" },
    ...(deadlocks
      ? [{ id: "deadlocks", label: raw("Deadlocks"), to: "/infra/databases/deadlocks" }]
      : []),
    { id: "table-health", label: raw("Table health"), to: "/infra/databases/table-health" },
  ];

  // 300s: the pg table/index recipes tick every 5 minutes, not every 60s.
  const verifyDbm = dbmVerifyStep("full", true, "300s", "plain");
  const verifyNote = raw(
    `${t("ingestion.setupCard.dbmEnterpriseTabsNote")} ${t("ingestion.setupCard.pgVerifyExplainNoise")}`,
  );
  // Table and index stats carry no database column, so two cards on one server share one Table health view.
  const verifyNetworkNote = raw(
    `${verifyNote} ${t("ingestion.setupCard.pgVerifyTableHealthPerInstance")}`,
  );

  return {
    provider: {
      id: "postgres",
      name: raw("Postgres"),
      tagline: t("ingestion.setupCard.pgTagline"),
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
        titleKey: "ingestion.setupCard.pgVerifyLogTitle",
        pills: undefined,
        links: dbmLinks(true),
        note: verifyNote,
      },
      {
        ...verifyDbm,
        id: "verify-dbm-network",
        hostings: verifyNetworkTabs,
        sectionKey: SECTION_VERIFY,
        titleKey: "ingestion.setupCard.pgVerifyNetworkTitle",
        descriptionKey: "ingestion.setupCard.dbmVerifyNetworkDesc",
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
    docLinks: [
      { label: t("ingestion.setupCard.pgAzureLogsDocLink"), url: AZURE_PG_LOGS_README_URL },
    ],
  };
}
