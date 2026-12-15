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

// The MySQL card: one hosting tab per place a MySQL server lives, each with its
// own parameter mechanism, connection shape and log-file reality, over one
// shared Auto / Manual path and one "where the collector runs" choice.

import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";

import { getImageURL } from "@/utils/zincutils";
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
  MYSQL_CONSUMERS_EVENT_SQL,
  MYSQL_DBM_LOG_FILE,
  dbmVerifyStep,
  mysqlCheckSql,
  mysqlDbmSetupConfig,
  mysqlParamsArgsYaml,
  mysqlParamsAzCommands,
  mysqlParamsBitnamiValues,
  mysqlParamsCnf,
  mysqlDockerLogVolumePrep,
  mysqlParamsDockerFlags,
  mysqlParamsGcloudFlags,
  mysqlParamsRdsJson,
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
  systemdServiceScript,
  systemdServiceVariants,
  tabStepId,
  withLogPathInputs,
} from "./dbmCard";

export type MysqlHostingId =
  "self-hosted" | "docker" | "kubernetes" | "rds" | "aurora" | "cloud-sql" | "azure";

// Verified on MySQL 8.4 with contrib 0.158.0: these grants fill every page; the collector peaks at seven connections and a rolling restart briefly runs two.
/** The user and every read-only grant the shipped receivers need, in one block. */
export const MYSQL_PREPARE_SQL = `CREATE USER IF NOT EXISTS '{user}'@'%' IDENTIFIED BY 'change-me' WITH MAX_USER_CONNECTIONS 15;
GRANT PROCESS, REPLICATION CLIENT ON *.* TO '{user}'@'%';
GRANT SELECT ON performance_schema.* TO '{user}'@'%';
GRANT SELECT ON mysql.innodb_table_stats TO '{user}'@'%';
GRANT SELECT ON mysql.innodb_index_stats TO '{user}'@'%';
-- Table health lists only tables the user holds a privilege on; REFERENCES shows them without reading a row.
GRANT REFERENCES ON *.* TO '{user}'@'%';
-- Optional: estimated plans need the statement's own table privilege.
-- GRANT SELECT ON {appDatabase}.* TO '{user}'@'%';`;

/** The managed prepare block: the user, then the event that keeps the consumers on, as no config file can. */
export const MYSQL_PREPARE_MANAGED_SQL = `${MYSQL_PREPARE_SQL}\n${MYSQL_CONSUMERS_EVENT_SQL}`;

/** The monitoring user's name, typed once on the user step and carried into every later command. */
export const MYSQL_USER_INPUT: RichCardInput = {
  id: "user",
  labelKey: "dbmSources.mysql.userLabel",
  default: "otel",
  placeholder: raw("otel"),
  helpKey: "dbmSources.mysql.userHelp",
  width: "sm",
};

// Its own id: the installer's `database` input must name a schema that exists, this one names a schema to read.
const MYSQL_APP_DATABASE_INPUT: RichCardInput = {
  id: "appDatabase",
  labelKey: "dbmSources.mysql.appDatabaseLabel",
  default: "mydb",
  placeholder: raw("mydb"),
  helpKey: "dbmSources.mysql.appDatabaseHelp",
};

const PASSWORD_PLACEHOLDER = "change-me";
const MYSQL_WIN_LOG_FILE = "C:\\ProgramData\\MySQL\\MySQL Server 8.4\\Data\\error.log";
const MYSQL_DOCKER_LOG_FILE = "/var/lib/docker/volumes/mysqllog/_data/error.log";
const COLLECTOR_NAME = "o2-mysql-collector";
const K8S_NAMESPACE = "o2-collectors";

interface MysqlHosting extends DbHosting<MysqlHostingId> {
  tls: "disable" | "require";
  prepare: { descriptionKey: I18nKey; sql: string };
  /** Readiness rows this hosting can answer; the log rows only where the collector tails a log. */
  checkSql: string;
  params: {
    descriptionKey: I18nKey;
    code?: RichCardCode;
    variants?: RichCardStepVariant[];
    inputs?: RichCardInput[];
  };
}

/** Where the deadlock log comes from on a hosting; MySQL has no slow-statement or executed-plan feed on any of them. */
function mysqlCoverage(
  t: TranslateFn,
  kind: "log" | "k8s" | "managed",
  provider?: I18nText,
): RichCardHostingCoverage[] {
  return coverageChips(DBM_COVERAGE_SIGNALS, (id) => {
    if (id === "slow-statements")
      return { state: "no", whyKey: "dbmSources.mysql.coverageWhySlow" };
    if (id === "executed-plans")
      return { state: "no", whyKey: "dbmSources.mysql.coverageWhyPlans" };
    if (id !== "deadlocks" || kind === "log") return { state: "yes" };
    if (kind === "k8s") return { state: "no", whyKey: "dbmSources.pgCoverageWhyK8s" };
    return { state: "no", why: t("dbmSources.pgCoverageWhyManaged", { provider }) };
  });
}

const endpointInputs = (
  h: Pick<MysqlHosting, "hostId" | "hostDefault" | "hostLabelKey" | "hostHelpKey">,
): RichCardInput[] => dbEndpointInputs(h, "3306");

const ADMIN_USER_INPUT: RichCardInput = adminUserInput({
  default: "admin",
  labelKey: "dbmSources.pgAdminUserLabel",
  helpKey: "dbmSources.pgAdminUserHelp",
});

function hostings(t: TranslateFn): MysqlHosting[] {
  const tool = sharedToolIcons();
  const aws = getImageURL("images/ingestion/aws.svg");
  const gcp = getImageURL("images/ingestion/gcp.svg");
  const k8sLogo = getImageURL("images/common/kubernetes.svg");
  const managed = (
    id: MysqlHostingId,
    tab: RichCardHosting,
    hostId: string,
    hostDefault: string,
    params: MysqlHosting["params"],
  ): MysqlHosting => {
    const conn = { hostId, hostDefault, hostLabelKey: "dbmSources.pgEndpointLabel" as const };
    return {
      id,
      tab,
      ...conn,
      tls: "require",
      auto: true,
      shell: {
        id: "mysql",
        label: raw("mysql"),
        icon: tool.terminal,
        inputs: [...endpointInputs(conn), ADMIN_USER_INPUT],
        connect: `mysql -h {${hostId}} -P {port} -u {adminUser} -p --ssl-mode=REQUIRED`,
      },
      prepare: {
        descriptionKey: "dbmSources.mysql.prepareManagedDesc",
        sql: MYSQL_PREPARE_MANAGED_SQL,
      },
      checkSql: mysqlCheckSql({ log: false, event: true }),
      params,
    };
  };

  // The host value doubles as the instance name every DBM page groups by, so its help says so.
  const selfConn = {
    hostId: "host",
    hostDefault: "localhost",
    hostLabelKey: "ingestion.setupCard.mysqlHostLabel" as const,
    hostHelpKey: "dbmSources.mysql.hostIdentityHelp" as const,
  };

  return [
    {
      id: "self-hosted",
      tab: {
        id: "self-hosted",
        labelKey: "dbmSources.hostingSelfHosted",
        icon: getImageURL("images/common/linux.svg"),
        descriptionKey: "dbmSources.mysql.hostingSelfHostedDesc",
        placementHintKey: "dbmSources.mysql.placementSelfHosted",
        coverage: mysqlCoverage(t, "log"),
        machines: SELF_HOSTED_MACHINES,
      },
      ...selfConn,
      tls: "disable",
      logPath: {
        id: "logpath",
        default: MYSQL_DBM_LOG_FILE,
        helpKey: "dbmSources.mysql.logPathHelp",
      },
      auto: true,
      shell: {
        id: "mysql",
        label: raw("mysql"),
        icon: tool.terminal,
        inputs: endpointInputs(selfConn),
        connect: "mysql -h {host} -P {port} -u root -p",
      },
      prepare: { descriptionKey: "dbmSources.mysql.prepareDesc", sql: MYSQL_PREPARE_SQL },
      checkSql: mysqlCheckSql({ log: true, event: false }),
      params: {
        descriptionKey: "dbmSources.mysql.paramsSelfHostedDesc",
        code: { lang: "ini", raw: mysqlParamsCnf(), filename: "my.cnf" },
      },
    },
    {
      id: "docker",
      tab: {
        id: "docker",
        label: raw("Docker"),
        icon: tool.docker,
        descriptionKey: "dbmSources.mysql.hostingDockerDesc",
        placementHintKey: "dbmSources.mysql.placementDocker",
        coverage: mysqlCoverage(t, "log"),
        machines: DOCKER_MACHINES,
        defaultMachine: "docker",
      },
      // Its own input: the Docker tab's collector usually runs in a container, where localhost is not the host.
      hostId: "dockerHost",
      hostDefault: "host.docker.internal",
      hostLabelKey: "ingestion.setupCard.mysqlHostLabel",
      hostHelpKey: "dbmSources.mysql.dockerHostHelp",
      tls: "disable",
      logPath: {
        id: "dockerLogpath",
        default: MYSQL_DOCKER_LOG_FILE,
        helpKey: "dbmSources.mysql.dockerLogPathHelp",
      },
      auto: true,
      collectorFirst: "docker",
      // The image's own MYSQL_ROOT_PASSWORD, so no password prompt competes with the statements on stdin.
      shell: {
        id: "docker",
        label: raw("Docker"),
        icon: tool.docker,
        connect: `docker exec -i mysql sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD"'`,
      },
      prepare: { descriptionKey: "dbmSources.mysql.prepareDesc", sql: MYSQL_PREPARE_SQL },
      checkSql: mysqlCheckSql({ log: true, event: false }),
      params: {
        descriptionKey: "dbmSources.mysql.paramsDockerDesc",
        code: bash(`# Once, first: the image has no /var/log/mysql, so a new volume is root-owned and mysqld aborts; the collector is not root either.
${mysqlDockerLogVolumePrep("mysqllog", "mysql:8.4")}
# The flags below go after the image name; recreate the container so they apply.
docker run -d --name mysql --restart unless-stopped -p 3306:3306 \\
  -e MYSQL_ROOT_PASSWORD='change-me' \\
  -v mysqldata:/var/lib/mysql -v mysqllog:/var/log/mysql \\
  mysql:8.4 \\
${mysqlParamsDockerFlags()}`),
      },
    },
    {
      id: "kubernetes",
      tab: {
        id: "kubernetes",
        label: raw("Kubernetes"),
        icon: k8sLogo,
        descriptionKey: "dbmSources.mysql.hostingKubernetesDesc",
        placementHintKey: "dbmSources.mysql.placementKubernetes",
        coverage: mysqlCoverage(t, "k8s"),
        machines: KUBERNETES_MACHINES,
        defaultMachine: "kubernetes",
      },
      hostId: "k8sHost",
      hostDefault: "mysql.default.svc",
      hostLabelKey: "dbmSources.k8sHostLabel",
      tls: "disable",
      auto: false,
      collectorFirst: "kubernetes",
      shell: {
        id: "kubectl",
        label: raw("kubectl"),
        icon: k8sLogo,
        inputs: [
          {
            id: "mysqlNamespace",
            labelKey: "dbmSources.k8sPgNamespaceLabel",
            default: "default",
            placeholder: raw("default"),
            width: "sm",
          },
          {
            id: "mysqlPod",
            labelKey: "dbmSources.mysql.k8sPodLabel",
            default: "mysql-0",
            placeholder: raw("mysql-0"),
            helpKey: "dbmSources.mysql.k8sPodHelp",
          },
        ],
        connect: `kubectl -n {mysqlNamespace} exec -i {mysqlPod} -- sh -c 'exec mysql -uroot -p"$MYSQL_ROOT_PASSWORD"'`,
      },
      prepare: { descriptionKey: "dbmSources.mysql.prepareK8sDesc", sql: MYSQL_PREPARE_SQL },
      checkSql: mysqlCheckSql({ log: false, event: false }),
      params: {
        descriptionKey: "dbmSources.mysql.paramsKubernetesDesc",
        variants: [
          {
            id: "statefulset",
            label: raw("StatefulSet (mysql image)"),
            code: { lang: "yaml", raw: mysqlParamsArgsYaml(), filename: "statefulset.yaml" },
          },
          {
            id: "bitnami",
            label: raw("Bitnami Helm chart"),
            code: { lang: "yaml", raw: mysqlParamsBitnamiValues(), filename: "values.yaml" },
          },
        ],
      },
    },
    managed(
      "rds",
      {
        id: "rds",
        label: raw("Amazon RDS"),
        icon: aws,
        descriptionKey: "dbmSources.mysql.hostingRdsDesc",
        placementHintKey: "dbmSources.mysql.placementAws",
        coverage: mysqlCoverage(t, "managed", raw("RDS")),
      },
      "rdsHost",
      "mydb.abc123xyz.us-east-1.rds.amazonaws.com",
      {
        descriptionKey: "dbmSources.mysql.paramsRdsDesc",
        inputs: [
          {
            id: "rdsParamGroup",
            labelKey: "dbmSources.rdsParamGroupLabel",
            default: "my-mysql-params",
            placeholder: raw("my-mysql-params"),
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
  --parameters '${mysqlParamsRdsJson()}'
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
        descriptionKey: "dbmSources.mysql.hostingAuroraDesc",
        placementHintKey: "dbmSources.mysql.placementAws",
        coverage: mysqlCoverage(t, "managed", raw("Aurora")),
      },
      "auroraHost",
      "mydb-instance-1.abc123xyz.us-east-1.rds.amazonaws.com",
      {
        descriptionKey: "dbmSources.mysql.paramsAuroraDesc",
        inputs: [
          {
            id: "auroraParamGroup",
            labelKey: "dbmSources.auroraClusterParamGroupLabel",
            default: "my-aurora-mysql-cluster-params",
            placeholder: raw("my-aurora-mysql-cluster-params"),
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
  --parameters '${mysqlParamsRdsJson()}'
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
        descriptionKey: "dbmSources.mysql.hostingCloudSqlDesc",
        placementHintKey: "dbmSources.mysql.placementGcp",
        coverage: mysqlCoverage(t, "managed", raw("Cloud SQL")),
      },
      "cloudSqlHost",
      "10.20.30.40",
      {
        descriptionKey: "dbmSources.mysql.paramsCloudSqlDesc",
        inputs: [
          {
            id: "cloudSqlInstance",
            labelKey: "dbmSources.cloudSqlInstanceLabel",
            default: "my-mysql",
            placeholder: raw("my-mysql"),
          },
        ],
        code: bash(`# --database-flags REPLACES the instance's flag list: append any flags it already has.
gcloud sql instances patch {cloudSqlInstance} \\
  --database-flags=${mysqlParamsGcloudFlags()}`),
      },
    ),
    managed(
      "azure",
      {
        id: "azure",
        label: raw("Azure Database"),
        icon: getImageURL("images/ingestion/azure.png"),
        descriptionKey: "dbmSources.mysql.hostingAzureDesc",
        placementHintKey: "dbmSources.mysql.placementAzure",
        coverage: mysqlCoverage(t, "managed", raw("Azure Database for MySQL")),
      },
      "azureHost",
      "myserver.mysql.database.azure.com",
      {
        descriptionKey: "dbmSources.mysql.paramsAzureDesc",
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
        code: bash(`${mysqlParamsAzCommands()}
# performance_schema is static: it applies on restart.
az mysql flexible-server restart -g {azureRg} -n {azureServer}`),
      },
    ),
  ];
}

const stepId = (h: MysqlHosting, base: string) => tabStepId(h.id, base);

const ENV: [string, string][] = [
  ["MYSQL_USER", "{user}"],
  ["MYSQL_PASSWORD", PASSWORD_PLACEHOLDER],
];

const runCommands = (h: MysqlHosting) =>
  collectorRunCommands({
    collectorName: COLLECTOR_NAME,
    namespace: K8S_NAMESPACE,
    collectorNameInputId: COLLECTOR_NAME_INPUT_ID,
    env: ENV,
    network: h.id === "self-hosted" ? "host" : h.id === "docker" ? "gateway" : "none",
    logPathId: h.logPath?.id,
  });

const SYSTEMD_SERVICE = systemdServiceScript({
  service: "otelcol-mysql",
  description: "OpenTelemetry Collector for MySQL monitoring",
  env: ENV,
});

export default function mysqlCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  const H = hostings(t);
  const logTabs = H.filter((h) => h.logPath).map((h) => h.id);
  const networkTabs = H.filter((h) => !h.logPath).map((h) => h.id);
  const containers = (h: MysqlHosting) => collectorPlace(h);
  const only = (h: MysqlHosting) => [h.id];

  const mysqlLogo = getImageURL("images/ingestion/mysql.svg");
  // `mysql -e` and a heredoc both print every result set; the heredoc keeps quotes in the SQL out of the shell.
  const sqlVariants = (h: MysqlHosting, code: string): RichCardStepVariant[] =>
    shellSqlVariants(h.shell, mysqlLogo, code, heredocSqlScript);

  const prepareStep = (h: MysqlHosting): RichCardStep => ({
    id: stepId(h, "prepare"),
    hostings: only(h),
    sectionKey: DBM_SECTION_PREPARE,
    titleKey: "dbmSources.mysql.prepareTitle",
    descriptionKey: h.prepare.descriptionKey,
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    inputs: [MYSQL_USER_INPUT, MYSQL_APP_DATABASE_INPUT],
    variants: sqlVariants(h, h.prepare.sql),
    note: t("dbmSources.mysql.prepareNote"),
  });

  const paramsStep = (h: MysqlHosting): RichCardStep => ({
    id: stepId(h, "params"),
    hostings: only(h),
    sectionKey: DBM_SECTION_PREPARE,
    titleKey: "dbmSources.pgParamsTitle",
    descriptionKey: h.params.descriptionKey,
    chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
    required: true,
    completeOn: "copy",
    inputs: h.params.inputs,
    code: h.params.code,
    variants: h.params.variants,
  });

  const checkStep = (h: MysqlHosting): RichCardStep => ({
    id: stepId(h, "check"),
    hostings: only(h),
    sectionKey: DBM_SECTION_PREPARE,
    titleKey: "dbmSources.pgCheckTitle",
    descriptionKey: h.logPath ? "dbmSources.mysql.checkLogsDesc" : "dbmSources.mysql.checkDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    variants: sqlVariants(h, h.checkSql),
  });

  const quickInstallStep = (h: MysqlHosting): RichCardStep => {
    const step = dbQuickInstallStep(t, subs, {
      db: "mysql",
      hostInputId: h.hostId,
      hostDefault: h.hostDefault,
      hostLabelKey: h.hostLabelKey,
      defaultPort: "3306",
      defaultUser: "otel",
      defaultDatabase: "mysql",
      dbm: true,
      dbmDefault: true,
      dbmLogPath: h.logPath
        ? {
            id: h.logPath.id,
            default: h.logPath.default,
            labelKey: "ingestion.setupCard.dbmMysqlLogPathLabel",
            helpKey: h.logPath.helpKey,
          }
        : undefined,
      noLogTail: !h.logPath,
    });
    const tail = `${t("ingestion.setupCard.dbInstallerNote", { version: DBM_CONTRIB_VERSION })} ${t("ingestion.setupCard.dbInstallerManualHint")}`;
    // The user and parameters sit ABOVE this step, so the shared installer notes' "steps below" would point the wrong way.
    const hostingName = h.tab.labelKey ? t(h.tab.labelKey) : (h.tab.label ?? raw(h.id));
    const noLog = h.logPath
      ? ""
      : ` ${t("dbmSources.mysql.installerNoLogCaveat", { hosting: hostingName })}`;
    const notes: Record<string, I18nText> = {
      metrics: raw(`${t("dbmSources.mysql.installerMetricsOnlyNote")} ${tail}`),
      "metrics-dbm": raw(`${t("dbmSources.mysql.installerDbmNote")}${noLog} ${tail}`),
    };
    // install.sh connects in plaintext unless told otherwise, so the TLS tabs pass the same TLS their manual config uses.
    const sslmode = (code: RichCardCode): RichCardCode =>
      h.tls === "require"
        ? {
            ...code,
            raw: code.raw.replace("--db=mysql", "--db=mysql \\\n  --sslmode=require"),
            masked: code.masked?.replace("--db=mysql", "--db=mysql \\\n  --sslmode=require"),
          }
        : code;
    return {
      ...step,
      id: stepId(h, "quick-install"),
      hostings: only(h),
      sectionKey: DBM_SECTION_COLLECTOR,
      descriptionKey:
        h.tls === "require"
          ? "dbmSources.mysql.quickInstallTlsDesc"
          : "dbmSources.mysql.quickInstallPlainDesc",
      variants: step.variants?.map((v) =>
        "variants" in v ? v : { ...v, code: sslmode(v.code), note: notes[v.id] ?? v.note },
      ),
    };
  };

  const installStep = (h: MysqlHosting): RichCardStep =>
    manualOnly({
      ...collectorInstallStep(t, DBM_CONTRIB_VERSION, containers(h)),
      id: stepId(h, "install"),
      hostings: only(h),
      sectionKey: DBM_SECTION_COLLECTOR,
      descriptionKey: "dbmSources.pgCollectorInstallDesc",
    });

  const configureStep = (h: MysqlHosting): RichCardStep => ({
    id: stepId(h, "configure"),
    hostings: only(h),
    sectionKey: DBM_SECTION_COLLECTOR,
    mode: "manual",
    titleKey: "ingestion.setupCard.configureCollectorTitle",
    descriptionKey: h.logPath
      ? "dbmSources.mysql.configureLogDesc"
      : "dbmSources.mysql.configureDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    required: true,
    completeOn: "copy",
    variantGroup: "os",
    variantToggle: false,
    inputs: endpointInputs(h),
    variants: withLogPathInputs(
      writeConfigVariants(
        mysqlDbmSetupConfig({ hostId: h.hostId, logPathId: h.logPath?.id, tls: h.tls }),
        subs,
        containers(h),
      ),
      {
        logPath: h.logPath,
        labelKey: "ingestion.setupCard.dbmMysqlLogPathLabel",
        windows:
          h.id === "self-hosted"
            ? {
                id: "winLogpath",
                default: MYSQL_WIN_LOG_FILE,
                helpKey: "dbmSources.mysql.logPathHelp",
              }
            : undefined,
      },
    ),
    note: t("dbmSources.mysql.configureNote"),
  });

  const runStep = (h: MysqlHosting): RichCardStep => ({
    id: stepId(h, "run"),
    hostings: only(h),
    sectionKey: DBM_SECTION_COLLECTOR,
    mode: "manual",
    titleKey: "ingestion.setupCard.runCollectorTitle",
    descriptionKey: "dbmSources.mysql.runDesc",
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
  const runServiceStep = (h: MysqlHosting): RichCardStep => ({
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
    variants: systemdServiceVariants(SYSTEMD_SERVICE, containers(h)),
  });

  const verifyDbm = dbmVerifyStep("full", true, "60s", "mysqlFloor");
  const verifyNote = t("dbmSources.dbmEnterpriseTabsNote");

  return {
    provider: {
      id: "mySQL",
      name: raw("MySQL"),
      tagline: t("dbmSources.mysql.tagline"),
      logo: getImageURL("images/ingestion/mysql.svg"),
      tone: "#00758F",
      metaBadges: [t("common.metrics"), t("common.logs")],
    },
    hostings: H.map((h) => h.tab),
    machines: collectorMachines(t),
    setupModes: DB_SETUP_MODES,
    steps: [
      ...H.map(prepareStep),
      ...H.map(paramsStep),
      ...H.map(checkStep),
      ...H.filter((h) => h.auto).map(quickInstallStep),
      ...H.map(installStep),
      ...H.map(configureStep),
      ...H.map(runStep),
      ...H.filter((h) => h.logPath).map(runServiceStep),
      {
        id: "verify",
        sectionKey: DBM_SECTION_COLLECTOR,
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "ingestion.setupCard.verifyMysqlMetricsDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipMetrics" },
        completeOn: "detect",
        detectionAnchor: true,
        // Plain-English summary, NOT the receiver metric names — so these are translated.
        pills: [
          t("ingestion.setupCard.pillBufferPool"),
          t("ingestion.setupCard.pillOperations"),
          t("ingestion.setupCard.pillThreads"),
          t("ingestion.setupCard.pillRowLocks"),
          t("ingestion.setupCard.pillHandlers"),
        ],
      },
      {
        ...verifyDbm,
        hostings: logTabs,
        sectionKey: DBM_SECTION_VERIFY,
        titleKey: "dbmSources.pgVerifyLogTitle",
        pills: undefined,
        links: dbmPageLinks(true),
        note: verifyNote,
      },
      {
        ...verifyDbm,
        id: "verify-dbm-network",
        hostings: networkTabs,
        sectionKey: DBM_SECTION_VERIFY,
        titleKey: "dbmSources.pgVerifyNetworkTitle",
        descriptionKey: "dbmSources.mysql.verifyNetworkDesc",
        // No Deadlocks link: no error log reaches these hosts, so the page would stay empty.
        pills: undefined,
        links: dbmPageLinks(false),
        note: verifyNote,
      },
    ],
    detect: { streamType: "metrics", match: "keyword", streamName: "mysql", filter: "" },
    extras: { uninstall: dbUninstallExtra() },
    docUrl: "https://openobserve.ai/blog/monitor-mysql-metrics-otel",
  };
}
