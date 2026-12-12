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

// MariaDB data-source setup card.
//
// MariaDB is wire-compatible with MySQL, so the metrics half reuses the
// `mysql` receiver and the `mysql` driver. The DBM half deliberately does NOT
// reuse MySQL's receivers: `detect_engine` maps the `mysql_lock_waits` tag and
// every `my_*` key to "mysql", which would file MariaDB rows under the wrong
// engine and — because the deadlock stitch groups on (engine, instance,
// database) — could merge two different servers' sides into one fabricated
// deadlock.

import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";

import { getImageURL } from "@/utils/zincutils";
import type {
  CardSubstitutions,
  RichCardCode,
  RichCardContent,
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
  mariadbCheckSql,
  mariadbDbmSetupConfig,
  mariadbParamsArgsYaml,
  mariadbParamsBitnamiValues,
  mariadbParamsCnf,
  mariadbParamsDockerFlags,
  mysqlDockerLogVolumePrep,
  mariadbParamsRdsJson,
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

// Azure Database for MariaDB was retired in September 2025 and Google Cloud has no managed MariaDB, so neither gets a tab.
export type MariadbHostingId = "self-hosted" | "docker" | "kubernetes" | "rds";

// Verified on MariaDB 10.6 and 11.4 with contrib 0.158.0: these grants fill every page.
/** The user and every read-only grant the shipped receivers need, in one block. */
export const MARIADB_PREPARE_SQL = `CREATE USER IF NOT EXISTS '{user}'@'%' IDENTIFIED BY 'change-me' WITH MAX_USER_CONNECTIONS 15;
-- SLAVE MONITOR (MariaDB 10.5.9+) lets the metrics receiver read replica status.
GRANT PROCESS, REPLICATION CLIENT, SLAVE MONITOR ON *.* TO '{user}'@'%';
GRANT SELECT ON performance_schema.* TO '{user}'@'%';
GRANT SELECT ON mysql.innodb_table_stats TO '{user}'@'%';
GRANT SELECT ON mysql.innodb_index_stats TO '{user}'@'%';
-- Table health lists only tables the user holds a privilege on; REFERENCES shows them without reading a row.
GRANT REFERENCES ON *.* TO '{user}'@'%';
-- Optional: estimated plans need the statement's own table privilege.
-- GRANT SELECT ON {appDatabase}.* TO '{user}'@'%';`;

/** The managed prepare block: the user, then the event that keeps the consumers on, as no config file can. */
export const MARIADB_PREPARE_MANAGED_SQL = `${MARIADB_PREPARE_SQL}\n${MYSQL_CONSUMERS_EVENT_SQL}`;

const MARIADB_USER_INPUT: RichCardInput = {
  id: "user",
  labelKey: "dbmSources.mariadb.userLabel",
  default: "otel",
  placeholder: raw("otel"),
  helpKey: "dbmSources.mariadb.userHelp",
  width: "sm",
};

// Its own id: the installer's `database` input must name a schema that exists, this one names a schema to read.
const MARIADB_APP_DATABASE_INPUT: RichCardInput = {
  id: "appDatabase",
  labelKey: "dbmSources.mariadb.appDatabaseLabel",
  default: "mydb",
  placeholder: raw("mydb"),
  helpKey: "dbmSources.mariadb.appDatabaseHelp",
};

const PASSWORD_PLACEHOLDER = "change-me";
const MARIADB_WIN_LOG_FILE = "C:\\Program Files\\MariaDB 11.4\\data\\error.log";
const MARIADB_DOCKER_LOG_FILE = "/var/lib/docker/volumes/mariadblog/_data/error.log";
const COLLECTOR_NAME = "o2-mariadb-collector";
const K8S_NAMESPACE = "o2-collectors";

interface MariadbHosting extends DbHosting<MariadbHostingId> {
  tls: "disable" | "require";
  prepare: { descriptionKey: I18nKey; sql: string };
  checkSql: string;
  params: {
    descriptionKey: I18nKey;
    code?: RichCardCode;
    variants?: RichCardStepVariant[];
    inputs?: RichCardInput[];
  };
}

/** Deadlocks only where the error log is readable; the two network signals with a MariaDB gap say so on hover. */
function mariadbCoverage(
  t: TranslateFn,
  kind: "log" | "k8s" | "managed",
  provider?: I18nText,
): RichCardHostingCoverage[] {
  return coverageChips(DBM_COVERAGE_SIGNALS, (id) => {
    if (id === "slow-statements")
      return { state: "no", whyKey: "dbmSources.mariadb.coverageWhySlow" };
    if (id === "executed-plans")
      return { state: "no", whyKey: "dbmSources.mariadb.coverageWhyPlans" };
    if (id === "activity")
      return { state: "yes", whyKey: "dbmSources.mariadb.coverageWhyActivity" };
    if (id === "table-health")
      return { state: "yes", whyKey: "dbmSources.mariadb.coverageWhyTableHealth" };
    if (id !== "deadlocks" || kind === "log") return { state: "yes" };
    if (kind === "k8s") return { state: "no", whyKey: "dbmSources.pgCoverageWhyK8s" };
    return { state: "no", why: t("dbmSources.pgCoverageWhyManaged", { provider }) };
  });
}

const endpointInputs = (
  h: Pick<MariadbHosting, "hostId" | "hostDefault" | "hostLabelKey" | "hostHelpKey">,
): RichCardInput[] => dbEndpointInputs(h, "3306");

const ADMIN_USER_INPUT: RichCardInput = adminUserInput({
  default: "admin",
  labelKey: "dbmSources.pgAdminUserLabel",
  helpKey: "dbmSources.pgAdminUserHelp",
});

function hostings(t: TranslateFn): MariadbHosting[] {
  const tool = sharedToolIcons();
  const k8sLogo = getImageURL("images/common/kubernetes.svg");

  // The host value doubles as the instance name every DBM page groups by, so its help says so.
  const selfConn = {
    hostId: "host",
    hostDefault: "localhost",
    hostLabelKey: "ingestion.setupCard.mariadbHostLabel" as const,
    hostHelpKey: "dbmSources.mariadb.hostIdentityHelp" as const,
  };
  const rdsConn = {
    hostId: "rdsHost",
    hostDefault: "mydb.abc123xyz.us-east-1.rds.amazonaws.com",
    hostLabelKey: "dbmSources.pgEndpointLabel" as const,
  };

  return [
    {
      id: "self-hosted",
      tab: {
        id: "self-hosted",
        labelKey: "dbmSources.hostingSelfHosted",
        icon: getImageURL("images/common/linux.svg"),
        descriptionKey: "dbmSources.mariadb.hostingSelfHostedDesc",
        placementHintKey: "dbmSources.mariadb.placementSelfHosted",
        coverage: mariadbCoverage(t, "log"),
        machines: SELF_HOSTED_MACHINES,
      },
      ...selfConn,
      tls: "disable",
      logPath: {
        id: "logpath",
        default: MYSQL_DBM_LOG_FILE,
        helpKey: "dbmSources.mariadb.logPathHelp",
      },
      auto: true,
      shell: {
        id: "mariadb",
        label: raw("mariadb"),
        icon: tool.terminal,
        inputs: endpointInputs(selfConn),
        connect: "mariadb -h {host} -P {port} -u root -p",
        note: t("dbmSources.mariadb.selfShellNote"),
      },
      prepare: { descriptionKey: "dbmSources.mariadb.prepareDesc", sql: MARIADB_PREPARE_SQL },
      checkSql: mariadbCheckSql({ log: true, event: false }),
      params: {
        descriptionKey: "dbmSources.mariadb.paramsSelfHostedDesc",
        code: { lang: "ini", raw: mariadbParamsCnf(), filename: "my.cnf" },
      },
    },
    {
      id: "docker",
      tab: {
        id: "docker",
        label: raw("Docker"),
        icon: tool.docker,
        descriptionKey: "dbmSources.mariadb.hostingDockerDesc",
        placementHintKey: "dbmSources.mariadb.placementDocker",
        coverage: mariadbCoverage(t, "log"),
        machines: DOCKER_MACHINES,
        defaultMachine: "docker",
      },
      // Its own input: the Docker tab's collector usually runs in a container, where localhost is not the host.
      hostId: "dockerHost",
      hostDefault: "host.docker.internal",
      hostLabelKey: "ingestion.setupCard.mariadbHostLabel",
      hostHelpKey: "dbmSources.mariadb.dockerHostHelp",
      tls: "disable",
      logPath: {
        id: "dockerLogpath",
        default: MARIADB_DOCKER_LOG_FILE,
        helpKey: "dbmSources.mariadb.dockerLogPathHelp",
      },
      auto: true,
      collectorFirst: "docker",
      // The image's own MARIADB_ROOT_PASSWORD, so no password prompt competes with the statements on stdin.
      shell: {
        id: "docker",
        label: raw("Docker"),
        icon: tool.docker,
        connect: `docker exec -i mariadb sh -c 'exec mariadb -uroot -p"$MARIADB_ROOT_PASSWORD"'`,
      },
      prepare: { descriptionKey: "dbmSources.mariadb.prepareDesc", sql: MARIADB_PREPARE_SQL },
      checkSql: mariadbCheckSql({ log: true, event: false }),
      params: {
        descriptionKey: "dbmSources.mariadb.paramsDockerDesc",
        code: bash(`# Once, first: the image's /var/log/mysql is 2750, which a collector that is not root cannot list.
${mysqlDockerLogVolumePrep("mariadblog", "mariadb:11.4")}
# The flags below go after the image name; recreate the container so they apply.
docker run -d --name mariadb --restart unless-stopped -p 3306:3306 \\
  -e MARIADB_ROOT_PASSWORD='change-me' \\
  -v mariadbdata:/var/lib/mysql -v mariadblog:/var/log/mysql \\
  mariadb:11.4 \\
${mariadbParamsDockerFlags()}`),
      },
    },
    {
      id: "kubernetes",
      tab: {
        id: "kubernetes",
        label: raw("Kubernetes"),
        icon: k8sLogo,
        descriptionKey: "dbmSources.mariadb.hostingKubernetesDesc",
        placementHintKey: "dbmSources.mariadb.placementKubernetes",
        coverage: mariadbCoverage(t, "k8s"),
        machines: KUBERNETES_MACHINES,
        defaultMachine: "kubernetes",
      },
      hostId: "k8sHost",
      hostDefault: "mariadb.default.svc",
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
            id: "mariadbNamespace",
            labelKey: "dbmSources.k8sPgNamespaceLabel",
            default: "default",
            placeholder: raw("default"),
            width: "sm",
          },
          {
            id: "mariadbPod",
            labelKey: "dbmSources.mariadb.k8sPodLabel",
            default: "mariadb-0",
            placeholder: raw("mariadb-0"),
            helpKey: "dbmSources.mariadb.k8sPodHelp",
          },
        ],
        connect: `kubectl -n {mariadbNamespace} exec -i {mariadbPod} -- sh -c 'exec mariadb -uroot -p"$MARIADB_ROOT_PASSWORD"'`,
      },
      prepare: { descriptionKey: "dbmSources.mariadb.prepareK8sDesc", sql: MARIADB_PREPARE_SQL },
      checkSql: mariadbCheckSql({ log: false, event: false }),
      params: {
        descriptionKey: "dbmSources.mariadb.paramsKubernetesDesc",
        variants: [
          {
            id: "statefulset",
            label: raw("StatefulSet (mariadb image)"),
            code: { lang: "yaml", raw: mariadbParamsArgsYaml(), filename: "statefulset.yaml" },
          },
          {
            id: "bitnami",
            label: raw("Bitnami Helm chart"),
            code: { lang: "yaml", raw: mariadbParamsBitnamiValues(), filename: "values.yaml" },
          },
        ],
      },
    },
    {
      id: "rds",
      tab: {
        id: "rds",
        label: raw("Amazon RDS"),
        icon: getImageURL("images/ingestion/aws.svg"),
        descriptionKey: "dbmSources.mariadb.hostingRdsDesc",
        placementHintKey: "dbmSources.mariadb.placementAws",
        coverage: mariadbCoverage(t, "managed", raw("RDS")),
      },
      ...rdsConn,
      tls: "require",
      auto: true,
      // The 11.4 client verifies the certificate by default, and the RDS CA is rarely in the local trust store.
      shell: {
        id: "mariadb",
        label: raw("mariadb"),
        icon: tool.terminal,
        inputs: [...endpointInputs(rdsConn), ADMIN_USER_INPUT],
        connect:
          "mariadb -h {rdsHost} -P {port} -u {adminUser} -p --ssl --skip-ssl-verify-server-cert",
      },
      prepare: {
        descriptionKey: "dbmSources.mariadb.prepareManagedDesc",
        sql: MARIADB_PREPARE_MANAGED_SQL,
      },
      checkSql: mariadbCheckSql({ log: false, event: true }),
      params: {
        descriptionKey: "dbmSources.mariadb.paramsRdsDesc",
        inputs: [
          {
            id: "rdsParamGroup",
            labelKey: "dbmSources.rdsParamGroupLabel",
            default: "my-mariadb-params",
            placeholder: raw("my-mariadb-params"),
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
  --parameters '${mariadbParamsRdsJson()}'
# pending-reboot parameters apply on the next reboot:
aws rds reboot-db-instance --db-instance-identifier {rdsInstance}`),
      },
    },
  ];
}

const stepId = (h: MariadbHosting, base: string) => tabStepId(h.id, base);

const ENV: [string, string][] = [
  ["MYSQL_USER", "{user}"],
  ["MYSQL_PASSWORD", PASSWORD_PLACEHOLDER],
];

const runCommands = (h: MariadbHosting) =>
  collectorRunCommands({
    collectorName: COLLECTOR_NAME,
    namespace: K8S_NAMESPACE,
    collectorNameInputId: COLLECTOR_NAME_INPUT_ID,
    env: ENV,
    network: h.id === "self-hosted" ? "host" : h.id === "docker" ? "gateway" : "none",
    logPathId: h.logPath?.id,
  });

const SYSTEMD_SERVICE = systemdServiceScript({
  service: "otelcol-mariadb",
  description: "OpenTelemetry Collector for MariaDB monitoring",
  env: ENV,
});

export default function mariadbCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  const H = hostings(t);
  const logTabs = H.filter((h) => h.logPath).map((h) => h.id);
  const networkTabs = H.filter((h) => !h.logPath).map((h) => h.id);
  const containers = (h: MariadbHosting) => collectorPlace(h);
  const only = (h: MariadbHosting) => [h.id];

  // No MariaDB mark ships with the app yet; MySQL's is the honest stand-in for a fork of MySQL, and beats a broken image.
  const logo = getImageURL("images/ingestion/mysql.svg");
  const sqlVariants = (h: MariadbHosting, code: string): RichCardStepVariant[] =>
    shellSqlVariants(h.shell, logo, code, heredocSqlScript);

  // First, because MariaDB ships performance_schema OFF and turning it on costs a restart.
  const paramsStep = (h: MariadbHosting): RichCardStep => ({
    id: stepId(h, "params"),
    hostings: only(h),
    sectionKey: DBM_SECTION_PREPARE,
    titleKey: "dbmSources.mariadb.paramsTitle",
    descriptionKey: h.params.descriptionKey,
    chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
    required: true,
    completeOn: "copy",
    inputs: h.params.inputs,
    code: h.params.code,
    variants: h.params.variants,
  });

  const prepareStep = (h: MariadbHosting): RichCardStep => ({
    id: stepId(h, "prepare"),
    hostings: only(h),
    sectionKey: DBM_SECTION_PREPARE,
    titleKey: "dbmSources.mariadb.prepareTitle",
    descriptionKey: h.prepare.descriptionKey,
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    inputs: [MARIADB_USER_INPUT, MARIADB_APP_DATABASE_INPUT],
    variants: sqlVariants(h, h.prepare.sql),
    note: t("dbmSources.mariadb.prepareNote"),
  });

  const checkStep = (h: MariadbHosting): RichCardStep => ({
    id: stepId(h, "check"),
    hostings: only(h),
    sectionKey: DBM_SECTION_PREPARE,
    titleKey: "dbmSources.pgCheckTitle",
    descriptionKey: h.logPath ? "dbmSources.mariadb.checkLogsDesc" : "dbmSources.mariadb.checkDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    variants: sqlVariants(h, h.checkSql),
  });

  const quickInstallStep = (h: MariadbHosting): RichCardStep => {
    const step = dbQuickInstallStep(t, subs, {
      db: "mariadb",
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
            labelKey: "ingestion.setupCard.dbmMariadbLogPathLabel",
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
      : ` ${t("dbmSources.mariadb.installerNoLogCaveat", { hosting: hostingName })}`;
    const notes: Record<string, I18nText> = {
      metrics: raw(`${t("dbmSources.mariadb.installerMetricsOnlyNote")} ${tail}`),
      "metrics-dbm": raw(`${t("dbmSources.mariadb.installerDbmNote")}${noLog} ${tail}`),
    };
    // install.sh connects in plaintext unless told otherwise, so the TLS tab passes the same TLS its manual config uses.
    const sslmode = (code: RichCardCode): RichCardCode =>
      h.tls === "require"
        ? {
            ...code,
            raw: code.raw.replace("--db=mariadb", "--db=mariadb \\\n  --sslmode=require"),
            masked: code.masked?.replace("--db=mariadb", "--db=mariadb \\\n  --sslmode=require"),
          }
        : code;
    return {
      ...step,
      id: stepId(h, "quick-install"),
      hostings: only(h),
      sectionKey: DBM_SECTION_COLLECTOR,
      descriptionKey:
        h.tls === "require"
          ? "dbmSources.mariadb.quickInstallTlsDesc"
          : "dbmSources.mariadb.quickInstallPlainDesc",
      variants: step.variants?.map((v) =>
        "variants" in v ? v : { ...v, code: sslmode(v.code), note: notes[v.id] ?? v.note },
      ),
    };
  };

  const installStep = (h: MariadbHosting): RichCardStep =>
    manualOnly({
      ...collectorInstallStep(t, DBM_CONTRIB_VERSION, containers(h)),
      id: stepId(h, "install"),
      hostings: only(h),
      sectionKey: DBM_SECTION_COLLECTOR,
      descriptionKey: "dbmSources.pgCollectorInstallDesc",
    });

  const configureStep = (h: MariadbHosting): RichCardStep => ({
    id: stepId(h, "configure"),
    hostings: only(h),
    sectionKey: DBM_SECTION_COLLECTOR,
    mode: "manual",
    titleKey: "ingestion.setupCard.configureCollectorTitle",
    descriptionKey: h.logPath
      ? "dbmSources.mariadb.configureLogDesc"
      : "dbmSources.mariadb.configureDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    required: true,
    completeOn: "copy",
    variantGroup: "os",
    variantToggle: false,
    inputs: endpointInputs(h),
    variants: withLogPathInputs(
      writeConfigVariants(
        mariadbDbmSetupConfig({ hostId: h.hostId, logPathId: h.logPath?.id, tls: h.tls }),
        subs,
        containers(h),
      ),
      {
        logPath: h.logPath,
        labelKey: "ingestion.setupCard.dbmMariadbLogPathLabel",
        windows:
          h.id === "self-hosted"
            ? {
                id: "winLogpath",
                default: MARIADB_WIN_LOG_FILE,
                helpKey: "dbmSources.mariadb.winLogPathHelp",
              }
            : undefined,
      },
    ),
    note: t("dbmSources.mariadb.configureNote"),
  });

  const runStep = (h: MariadbHosting): RichCardStep => ({
    id: stepId(h, "run"),
    hostings: only(h),
    sectionKey: DBM_SECTION_COLLECTOR,
    mode: "manual",
    titleKey: "ingestion.setupCard.runCollectorTitle",
    descriptionKey: "dbmSources.mariadb.runDesc",
    chip: { kind: "run", labelKey: "ingestion.setupCard.chipRun" },
    completeOn: "copy",
    variantGroup: "os",
    variantToggle: false,
    variants: withCollectorNameInput(
      collectorRunVariants(runCommands(h), containers(h)),
      COLLECTOR_NAME,
    ),
  });

  const runServiceStep = (h: MariadbHosting): RichCardStep => ({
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

  // Measured on 10.6 and 11.4: with performance_schema on, Activity rows carry the normalized statement, so no sample-text caveat.
  const verifyDbm = dbmVerifyStep("full", true, "60s", "plain");
  const verifyNote = t("dbmSources.dbmEnterpriseTabsNote");

  return {
    provider: {
      id: "mariaDB",
      name: raw("MariaDB"),
      tagline: t("dbmSources.mariadb.tagline"),
      logo,
      tone: "#C0765A",
      metaBadges: [t("common.metrics"), t("common.logs")],
    },
    hostings: H.map((h) => h.tab),
    machines: collectorMachines(t),
    setupModes: DB_SETUP_MODES,
    steps: [
      ...H.map(paramsStep),
      ...H.map(prepareStep),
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
        descriptionKey: "ingestion.setupCard.verifyMariadbMetricsDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipMetrics" },
        completeOn: "detect",
        detectionAnchor: true,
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
        descriptionKey: "dbmSources.mariadb.verifyNetworkDesc",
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
