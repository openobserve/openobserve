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

// The Oracle card: one hosting tab per place an Oracle database lives. The
// backend has no Oracle server-side recipe, so the card collects metrics with
// the oracledb receiver and points apps at traces for query monitoring.

import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";

import { getImageURL } from "@/utils/zincutils";
import type {
  CardSubstitutions,
  RichCardContent,
  RichCardHostingCoverage,
  RichCardInput,
  RichCardStep,
  RichCardStepLink,
  RichCardStepVariant,
  RichCardStepVariantGroup,
} from "../types";
import { applySubs, applySubsMasked } from "../subs";
import {
  collectorInstallStep,
  collectorRunVariants,
  sharedToolIcons,
  writeConfigVariants,
} from "./otelShared";
import { DBM_CONTRIB_VERSION } from "./dbmShared";
import {
  DBM_SECTION_PREPARE,
  DBM_SECTION_VERIFY,
  DOCKER_MACHINES,
  HOST_MACHINES,
  KUBERNETES_MACHINES,
  SELF_HOSTED_MACHINES,
  type DbHosting,
  type DbmSignal,
  adminUserInput,
  bash,
  collectorMachines,
  collectorPlace,
  COLLECTOR_NAME_INPUT_ID,
  collectorRunCommands,
  coverageChips,
  systemdServiceScript,
  systemdServiceVariants,
  tabStepId,
  withCollectorNameInput,
} from "./dbmCard";

export type OracleHostingId = "self-hosted" | "docker" | "kubernetes" | "rds" | "autonomous";

const DEFAULT_PORT = "1521";
const ADB_PORT = "1522";
const PASSWORD_PLACEHOLDER = "change-me";
const COLLECTOR_NAME = "o2-oracle-collector";
const K8S_NAMESPACE = "o2-collectors";
const SECTION_COLLECTOR = "dbmSources.oracle.sectionCollector" as const;

// Verified against oracledbreceiver 0.158.0 (default metrics plus SGA): a user holding only these logs no ORA-00942.
/** Views a CDB-root connection reads: its per-PDB queries use V$CON_SYSSTAT and the CDB_ views instead of V$SYSSTAT and DBA_. */
export const ORACLE_CDB_VIEWS = [
  "V_$SESSION",
  "V_$CON_SYSSTAT",
  "V_$CONTAINERS",
  "V_$RESOURCE_LIMIT",
  "V_$SGAINFO",
  "V_$INSTANCE",
  "V_$DATABASE",
  "V_$DATAFILE",
  "CDB_TABLESPACE_USAGE_METRICS",
  "CDB_TABLESPACES",
];

/** Views a non-CDB or single-PDB connection reads; V$PDBS only answers the receiver's hosting probe. */
export const ORACLE_LOCAL_VIEWS = [
  "V_$SESSION",
  "V_$SYSSTAT",
  "V_$RESOURCE_LIMIT",
  "V_$SGAINFO",
  "V_$INSTANCE",
  "V_$DATABASE",
  "V_$DATAFILE",
  "V_$PDBS",
  "DBA_TABLESPACES",
  "DBA_TABLESPACE_USAGE_METRICS",
];

// The receiver tells RDS apart by V$DATAFILE's path; an RDS multitenant tenant is a PDB, so it probes V$PDBS too.
export const ORACLE_RDS_VIEWS = ORACLE_LOCAL_VIEWS;

// CDB_SERVICES confirms the OCI hosting that the V$PDBS probe suggests.
export const ORACLE_ADB_VIEWS = [...ORACLE_LOCAL_VIEWS, "CDB_SERVICES"];

/** The name a query uses: the public V$ synonym for a V_$ view, the view itself otherwise. */
const synonym = (view: string) => view.replace(/^V_\$/, "V$");

/** The common user and its container-wide grants, run in the CDB root. */
export const oracleCdbPrepareSql = (
  user = "{user}",
) => `CREATE USER ${user} IDENTIFIED BY "${PASSWORD_PLACEHOLDER}" CONTAINER=ALL;
GRANT CREATE SESSION TO ${user} CONTAINER=ALL;
${ORACLE_CDB_VIEWS.map((v) => `GRANT SELECT ON ${v} TO ${user} CONTAINER=ALL;`).join("\n")}
-- Without this the root's V$ and CDB_ views return only the root's own rows.
ALTER USER ${user} SET CONTAINER_DATA=ALL CONTAINER=CURRENT;`;

/** A local user and its grants; with `pdbId`, the SYSDBA session first switches into that PDB. */
export const oracleLocalPrepareSql = (opts: { user?: string; pdbId?: string } = {}) => {
  const user = opts.user ?? "{user}";
  const into = opts.pdbId
    ? `-- Non-CDB: delete the next line.
ALTER SESSION SET CONTAINER = {${opts.pdbId}};
`
    : "";
  return `${into}CREATE USER ${user} IDENTIFIED BY "${PASSWORD_PLACEHOLDER}";
GRANT CREATE SESSION TO ${user};
${ORACLE_LOCAL_VIEWS.map((v) => `GRANT SELECT ON ${v} TO ${user};`).join("\n")}`;
};

/** RDS has no SYSDBA: the master user grants each view through the rdsadmin package, which wants the grantee in upper case. */
export const oracleRdsPrepareSql = (
  user = "{dbUser}",
) => `CREATE USER ${user} IDENTIFIED BY "${PASSWORD_PLACEHOLDER}";
GRANT CREATE SESSION TO ${user};
${ORACLE_RDS_VIEWS.map(
  (v) =>
    `EXEC rdsadmin.rdsadmin_util.grant_sys_object(p_obj_name => '${v}', p_grantee => UPPER('${user}'), p_privilege => 'SELECT');`,
).join("\n")}`;

/** ADMIN on Autonomous Database grants through the public V$ synonyms. */
export const oracleAdbPrepareSql = (
  user = "{dbUser}",
) => `CREATE USER ${user} IDENTIFIED BY "${PASSWORD_PLACEHOLDER}";
GRANT CREATE SESSION TO ${user};
${ORACLE_ADB_VIEWS.map((v) => `GRANT SELECT ON ${synonym(v)} TO ${user};`).join("\n")}`;

/** Run as the monitoring user: prints the container it landed in and OK or FAIL per view the receiver reads. */
export function oracleCheckSql(views: string[], cdb: boolean): string {
  const containers = cdb
    ? `
  BEGIN
    EXECUTE IMMEDIATE 'SELECT COUNT(*) FROM V$CONTAINERS' INTO n;
    DBMS_OUTPUT.PUT_LINE(RPAD('PDBs visible', 32) || CASE WHEN n > 1 THEN 'OK: ' || n || ' containers' ELSE 'FAIL: run the ALTER USER ... CONTAINER_DATA=ALL line' END);
  EXCEPTION WHEN OTHERS THEN NULL;
  END;`
    : "";
  return `SET SERVEROUTPUT ON FEEDBACK OFF TAB OFF LINESIZE 200
DECLARE
  n NUMBER;
  PROCEDURE chk(v VARCHAR2) IS
  BEGIN
    EXECUTE IMMEDIATE 'SELECT COUNT(*) FROM ' || v || ' WHERE ROWNUM = 1' INTO n;
    DBMS_OUTPUT.PUT_LINE(RPAD(v, 32) || 'OK');
  EXCEPTION WHEN OTHERS THEN
    DBMS_OUTPUT.PUT_LINE(RPAD(v, 32) || 'FAIL: ' || SQLERRM);
  END;
BEGIN
  DBMS_OUTPUT.PUT_LINE(RPAD('Connected to', 32) || SYS_CONTEXT('USERENV', 'CON_NAME'));
${views.map((v) => `  chk('${synonym(v)}');`).join("\n")}${containers}
END;
/`;
}

/** Admin-side check for Autonomous Database, whose worksheet runs as ADMIN: one row per grant the user must hold. */
export const oracleAdbCheckSql = (
  user = "{dbUser}",
) => `SELECT RPAD(v.name, 32) || CASE WHEN p.privilege IS NULL THEN 'FAIL: run the grant step' ELSE 'OK' END AS result
FROM (
${ORACLE_ADB_VIEWS.map((v) => `  SELECT '${v}' AS name FROM dual`).join(" UNION ALL\n")}
) v
LEFT JOIN dba_tab_privs p
  ON p.grantee = UPPER('${user}') AND p.owner = 'SYS' AND p.table_name = v.name AND p.privilege = 'SELECT'
ORDER BY v.name;`;

export interface OracleConfigOptions {
  /** The card input naming the instance; also stamped as `server.address`. */
  hostId: string;
  portId: string;
  serviceId: string;
  /** Autonomous Database: the wallet directory input; switches to a TCPS datasource URL. */
  walletId?: string;
}

/** The whole collector config: the oracledb receiver with SGA metrics on and per-PDB rows where a CDB root has them. */
export function oracleCollectorConfig(o: OracleConfigOptions): string {
  const connection = o.walletId
    ? `    # TCPS, trusting the wallet's CA. URL-encode any special character in the password (@ becomes %40).
    datasource: "oracle://\${env:ORACLE_USER}:\${env:ORACLE_PASSWORD}@{${o.hostId}}:{${o.portId}}/{${o.serviceId}}?ssl=true&wallet={${o.walletId}}"`
    : `    endpoint: {${o.hostId}}:{${o.portId}}
    service: {${o.serviceId}}
    username: \${env:ORACLE_USER}
    password: \${env:ORACLE_PASSWORD}`;
  return `receivers:
  oracledb:
${connection}
    collection_interval: 30s
    metrics:
      oracledb.sga.usage:
        enabled: true
      oracledb.sga.limit:
        enabled: true
      # Without the PDB name a CDB root averages same-named tablespaces (SYSTEM, USERS) across PDBs.
      oracledb.tablespace_size.usage:
        attributes: [tablespace_name, oracle.db.pdb]
      oracledb.tablespace_size.limit:
        attributes: [tablespace_name, oracle.db.pdb]
      oracledb.sessions.usage:
        attributes: [session_type, session_status, oracle.db.pdb]

processors:
  memory_limiter:
    check_interval: 1s
    limit_mib: 256
  # The receiver's own instance id swaps a loopback host for the collector's hostname.
  resource/identity:
    attributes:
      - key: server.address
        value: "{${o.hostId}}"
        action: upsert
      - key: service.instance.id
        value: "{${o.hostId}}:{${o.portId}}/{${o.serviceId}}"
        action: upsert

exporters:
  otlphttp/openobserve:
    endpoint: {url}/api/{org}
    headers:
      Authorization: Basic {token}
      stream-name: default
    sending_queue:
      batch:
        flush_timeout: 10s

service:
  pipelines:
    metrics:
      receivers: [oracledb]
      processors: [memory_limiter, resource/identity]
      exporters: [otlphttp/openobserve]`;
}

/** sqlplus fed on stdin; a CONNECT line keeps the password out of the process list. */
export const sqlplusScript = (connect: string, sql: string, login?: string) =>
  `${connect} <<'SQL'
${login ? `${login}\n` : ""}${sql}
SQL`;

interface OracleShell {
  id: string;
  label: I18nText;
  icon: string;
  inputs?: RichCardInput[];
  /** The admin invocation for the grant step, with its login line when it is not OS-authenticated. */
  admin: { connect: string; login?: string };
  /** Logs in as the monitoring user through the listener, as the collector will. */
  check: { connect: string; login: string };
}

interface OracleHosting extends Omit<DbHosting<OracleHostingId>, "shell" | "logPath" | "auto"> {
  portId: string;
  portDefault: string;
  serviceId: string;
  serviceDefault: string;
  serviceHelpKey: I18nKey;
  /** The monitoring-user input this tab's commands read. */
  userInput: RichCardInput;
  /** Present where the admin picks between a CDB-root common user and a local user. */
  pdb?: { id: string; default: string };
  walletId?: string;
  /** Absent on Autonomous Database, whose SQL runs in the Database Actions worksheet. */
  shell?: OracleShell;
}

const ORACLE_SIGNALS: DbmSignal[] = [
  { id: "metrics", labelKey: "dbmSources.pgCoverageMetrics" },
  { id: "app-queries", labelKey: "dbmSources.oracle.coverageAppQueries" },
  { id: "activity", labelKey: "dbmSources.pgCoverageActivity" },
  { id: "top-queries", labelKey: "dbmSources.pgCoverageTopQueries" },
  { id: "blocked-queries", labelKey: "dbmSources.pgCoverageBlockedQueries" },
  { id: "deadlocks", labelKey: "dbmSources.pgCoverageDeadlocks" },
  { id: "table-health", labelKey: "dbmSources.pgCoverageTableHealth" },
];

// The same on every tab: the receiver reads the same views everywhere, and no Oracle server-side recipe exists yet.
const oracleCoverage = (): RichCardHostingCoverage[] =>
  coverageChips(ORACLE_SIGNALS, (signal) => {
    if (signal === "metrics") return { state: "yes" };
    if (signal === "app-queries")
      return { state: "yes", whyKey: "dbmSources.oracle.whyAppQueries" };
    return { state: "no", whyKey: "dbmSources.oracle.whyFollowUp" };
  });

const SELF_USER_INPUT: RichCardInput = {
  id: "user",
  labelKey: "dbmSources.oracle.userLabel",
  default: "C##OTEL",
  placeholder: raw("C##OTEL"),
  helpKey: "dbmSources.oracle.userHelp",
  width: "sm",
};

// Its own id: a managed database only ever gets a local user, which must not inherit the C## default.
const MANAGED_USER_INPUT: RichCardInput = {
  id: "dbUser",
  labelKey: "dbmSources.oracle.userLabel",
  default: "OTEL",
  placeholder: raw("OTEL"),
  helpKey: "dbmSources.oracle.managedUserHelp",
  width: "sm",
};

const ADMIN_USER_INPUT: RichCardInput = adminUserInput({
  default: "admin",
  labelKey: "dbmSources.pgAdminUserLabel",
  helpKey: "dbmSources.oracle.rdsAdminUserHelp",
});

const CONTAINER_INPUT: RichCardInput = {
  id: "oracleContainer",
  labelKey: "dbmSources.oracle.containerLabel",
  default: "oracle",
  placeholder: raw("oracle"),
  width: "sm",
};

const ADB_WALLET_INPUT: RichCardInput = {
  id: "adbWallet",
  labelKey: "dbmSources.oracle.walletLabel",
  default: "/opt/oracle/wallet",
  placeholder: raw("/opt/oracle/wallet"),
  helpKey: "dbmSources.oracle.walletHelp",
};

const monitorLogin = (svc: string) =>
  `CONNECT {user}/"${PASSWORD_PLACEHOLDER}"@//localhost:${DEFAULT_PORT}/{${svc}}`;

function hostings(): OracleHosting[] {
  const tool = sharedToolIcons();
  const k8sLogo = getImageURL("images/common/kubernetes.svg");
  const coverage = oracleCoverage();
  const sqlplus = raw("sqlplus");

  return [
    {
      id: "self-hosted",
      tab: {
        id: "self-hosted",
        labelKey: "dbmSources.hostingSelfHosted",
        icon: getImageURL("images/common/linux.svg"),
        descriptionKey: "dbmSources.oracle.hostingSelfHostedDesc",
        placementHintKey: "dbmSources.oracle.placementSelfHosted",
        coverage,
        machines: SELF_HOSTED_MACHINES,
      },
      hostId: "host",
      hostDefault: "localhost",
      hostLabelKey: "dbmSources.oracle.hostLabel",
      hostHelpKey: "dbmSources.oracle.hostIdentityHelp",
      portId: "port",
      portDefault: DEFAULT_PORT,
      serviceId: "service",
      serviceDefault: "ORCLCDB",
      serviceHelpKey: "dbmSources.oracle.serviceHelp",
      userInput: SELF_USER_INPUT,
      pdb: { id: "pdbName", default: "ORCLPDB1" },
      shell: {
        id: "sqlplus",
        label: sqlplus,
        icon: tool.terminal,
        admin: { connect: "sqlplus -s / as sysdba" },
        check: {
          connect: "sqlplus -s /nolog",
          login: `CONNECT {user}/"${PASSWORD_PLACEHOLDER}"@//{host}:{port}/{service}`,
        },
      },
    },
    {
      id: "docker",
      tab: {
        id: "docker",
        label: raw("Docker"),
        icon: tool.docker,
        descriptionKey: "dbmSources.oracle.hostingDockerDesc",
        placementHintKey: "dbmSources.oracle.placementDocker",
        coverage,
        machines: DOCKER_MACHINES,
        defaultMachine: "docker",
      },
      // Its own input: the Docker tab's collector usually runs in a container, where localhost is not the host.
      hostId: "dockerHost",
      hostDefault: "host.docker.internal",
      hostLabelKey: "dbmSources.oracle.hostLabel",
      hostHelpKey: "dbmSources.oracle.hostIdentityHelp",
      portId: "port",
      portDefault: DEFAULT_PORT,
      serviceId: "dockerService",
      serviceDefault: "FREE",
      serviceHelpKey: "dbmSources.oracle.serviceHelp",
      userInput: SELF_USER_INPUT,
      pdb: { id: "dockerPdbName", default: "FREEPDB1" },
      collectorFirst: "docker",
      shell: {
        id: "docker",
        label: raw("Docker"),
        icon: tool.docker,
        inputs: [CONTAINER_INPUT],
        admin: { connect: "docker exec -i {oracleContainer} sqlplus -s / as sysdba" },
        check: {
          connect: "docker exec -i {oracleContainer} sqlplus -s /nolog",
          login: monitorLogin("dockerService"),
        },
      },
    },
    {
      id: "kubernetes",
      tab: {
        id: "kubernetes",
        label: raw("Kubernetes"),
        icon: k8sLogo,
        descriptionKey: "dbmSources.oracle.hostingKubernetesDesc",
        placementHintKey: "dbmSources.oracle.placementKubernetes",
        coverage,
        machines: KUBERNETES_MACHINES,
        defaultMachine: "kubernetes",
      },
      hostId: "k8sOracleHost",
      hostDefault: "oracle.default.svc",
      hostLabelKey: "dbmSources.k8sHostLabel",
      hostHelpKey: "dbmSources.oracle.hostIdentityHelp",
      portId: "port",
      portDefault: DEFAULT_PORT,
      serviceId: "k8sService",
      serviceDefault: "ORCLCDB",
      serviceHelpKey: "dbmSources.oracle.serviceHelp",
      userInput: SELF_USER_INPUT,
      pdb: { id: "k8sPdbName", default: "ORCLPDB1" },
      collectorFirst: "kubernetes",
      shell: {
        id: "kubectl",
        label: raw("kubectl"),
        icon: k8sLogo,
        inputs: [
          {
            id: "oracleNamespace",
            labelKey: "dbmSources.k8sPgNamespaceLabel",
            default: "default",
            placeholder: raw("default"),
            width: "sm",
          },
          {
            id: "oraclePod",
            labelKey: "dbmSources.oracle.podLabel",
            default: "oracle-0",
            placeholder: raw("oracle-0"),
            helpKey: "dbmSources.oracle.podHelp",
          },
        ],
        admin: {
          connect: "kubectl -n {oracleNamespace} exec -i {oraclePod} -- sqlplus -s / as sysdba",
        },
        check: {
          connect: "kubectl -n {oracleNamespace} exec -i {oraclePod} -- sqlplus -s /nolog",
          login: monitorLogin("k8sService"),
        },
      },
    },
    {
      id: "rds",
      tab: {
        id: "rds",
        label: raw("Amazon RDS for Oracle"),
        icon: getImageURL("images/ingestion/aws.svg"),
        descriptionKey: "dbmSources.oracle.hostingRdsDesc",
        placementHintKey: "dbmSources.oracle.placementRds",
        coverage,
        machines: [...HOST_MACHINES, "docker", "kubernetes"],
      },
      hostId: "rdsHost",
      hostDefault: "mydb.abc123xyz.us-east-1.rds.amazonaws.com",
      hostLabelKey: "dbmSources.pgEndpointLabel",
      hostHelpKey: "dbmSources.oracle.hostIdentityHelp",
      portId: "port",
      portDefault: DEFAULT_PORT,
      serviceId: "rdsService",
      serviceDefault: "ORCL",
      serviceHelpKey: "dbmSources.oracle.rdsServiceHelp",
      userInput: MANAGED_USER_INPUT,
      shell: {
        id: "sqlplus",
        label: sqlplus,
        icon: tool.terminal,
        inputs: [ADMIN_USER_INPUT],
        admin: {
          connect: "sqlplus -s /nolog",
          login: `CONNECT {adminUser}/"${PASSWORD_PLACEHOLDER}"@//{rdsHost}:{port}/{rdsService}`,
        },
        check: {
          connect: "sqlplus -s /nolog",
          login: `CONNECT {dbUser}/"${PASSWORD_PLACEHOLDER}"@//{rdsHost}:{port}/{rdsService}`,
        },
      },
    },
    {
      id: "autonomous",
      tab: {
        id: "autonomous",
        label: raw("Autonomous Database"),
        icon: getImageURL("images/ingestion/oracle.svg"),
        descriptionKey: "dbmSources.oracle.hostingAutonomousDesc",
        placementHintKey: "dbmSources.oracle.placementAutonomous",
        coverage,
        machines: [...HOST_MACHINES, "docker", "kubernetes"],
      },
      hostId: "adbHost",
      hostDefault: "adb.us-ashburn-1.oraclecloud.com",
      hostLabelKey: "dbmSources.oracle.adbHostLabel",
      hostHelpKey: "dbmSources.oracle.adbHostHelp",
      portId: "adbPort",
      portDefault: ADB_PORT,
      serviceId: "adbService",
      serviceDefault: "abc123_mydb_low.adb.oraclecloud.com",
      serviceHelpKey: "dbmSources.oracle.adbServiceHelp",
      userInput: MANAGED_USER_INPUT,
      walletId: ADB_WALLET_INPUT.id,
    },
  ];
}

const collectorEnv = (h: OracleHosting): [string, string][] => [
  ["ORACLE_USER", `{${h.userInput.id}}`],
  ["ORACLE_PASSWORD", PASSWORD_PLACEHOLDER],
];

type RunCommands = ReturnType<typeof collectorRunCommands>;

/** Mounts the wallet directory at its own path, so the datasource URL in config.yaml resolves unchanged in a container. */
function withWalletMounts(cmds: RunCommands, walletId: string): RunCommands {
  const name = `{${COLLECTOR_NAME_INPUT_ID}}`;
  const wallet = `{${walletId}}`;
  const configMount = `-v "$PWD/config.yaml:/etc/otelcol-contrib/config.yaml:ro"`;
  return {
    ...cmds,
    docker: cmds.docker.replace(configMount, `${configMount} \\\n  -v "${wallet}:${wallet}:ro"`),
    kubernetes: cmds.kubernetes
      .replace(
        `kubectl -n ${K8S_NAMESPACE} create configmap`,
        `kubectl -n ${K8S_NAMESPACE} create secret generic ${name}-wallet --from-file=${wallet} \\
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n ${K8S_NAMESPACE} create configmap`,
      )
      .replace(
        "              mountPath: /etc/otelcol-contrib\n",
        `              mountPath: /etc/otelcol-contrib
            - name: wallet
              mountPath: ${wallet}
              readOnly: true\n`,
      )
      .replace(
        "      volumes:\n",
        `      volumes:
        - name: wallet
          secret:
            secretName: ${name}-wallet\n`,
      ),
  };
}

const runVariants = (h: OracleHosting): RichCardStepVariant[] => {
  const cmds = collectorRunCommands({
    collectorName: COLLECTOR_NAME,
    namespace: K8S_NAMESPACE,
    collectorNameInputId: COLLECTOR_NAME_INPUT_ID,
    env: collectorEnv(h),
    network: h.id === "self-hosted" ? "host" : h.id === "docker" ? "gateway" : "none",
  });
  return withCollectorNameInput(
    collectorRunVariants(h.walletId ? withWalletMounts(cmds, h.walletId) : cmds, collectorPlace(h)),
    COLLECTOR_NAME,
  );
};

// The SDK appends /v1/traces to the base endpoint; `%20` because the header list is URL-decoded.
const OTEL_TRACE_ENV = `export OTEL_EXPORTER_OTLP_ENDPOINT="{url}/api/{org}"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic%20{token},stream-name=default"
export OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf"
export OTEL_SERVICE_NAME="my-app"
export OTEL_METRICS_EXPORTER=none OTEL_LOGS_EXPORTER=none`;

// Java's agent traces JDBC and the Node.js bundle traces node-oracledb; Python has no Oracle auto-instrumentation.
const APP_TRACE_SNIPPETS: { id: string; label: string; icon: string; code: string }[] = [
  {
    id: "java",
    label: "Java (JDBC)",
    icon: "images/ingestion/java.svg",
    code: `curl -fsSLO https://github.com/open-telemetry/opentelemetry-java-instrumentation/releases/latest/download/opentelemetry-javaagent.jar
${OTEL_TRACE_ENV}
java -javaagent:./opentelemetry-javaagent.jar -jar app.jar`,
  },
  {
    id: "nodejs",
    label: "Node.js (node-oracledb)",
    icon: "images/ingestion/nodejs.svg",
    code: `npm install @opentelemetry/api @opentelemetry/sdk-node @opentelemetry/auto-instrumentations-node
cat > tracing.js <<'JS'
const { NodeSDK } = require("@opentelemetry/sdk-node");
const { getNodeAutoInstrumentations } = require("@opentelemetry/auto-instrumentations-node");
// dbStatementDump adds the SQL text (never bind values); without it a span names only the operation.
new NodeSDK({
  instrumentations: [
    getNodeAutoInstrumentations({ "@opentelemetry/instrumentation-oracledb": { dbStatementDump: true } }),
  ],
}).start();
JS
${OTEL_TRACE_ENV}
node --require ./tracing.js app.js`,
  },
];

const metricsLink: RichCardStepLink = { id: "metrics", label: raw("Metrics"), to: "/metrics" };

export default function oracleCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  const H = hostings();
  const oracleLogo = getImageURL("images/ingestion/oracle.svg");
  const stepId = (h: OracleHosting, base: string) => tabStepId(h.id, base);
  const only = (h: OracleHosting) => [h.id];
  const worksheet = raw("Database Actions (SQL)");

  const clientVariant = (sql: string, label?: I18nText): RichCardStepVariant => ({
    id: "sql-client",
    ...(label ? { label } : { labelKey: "ingestion.setupCard.sqlClientGuiVariant" as const }),
    icon: oracleLogo,
    code: { lang: "sql", raw: sql },
  });

  const shellVariants = (
    s: OracleShell,
    run: { connect: string; login?: string },
    shellSql: string,
    clientSql = shellSql,
  ): RichCardStepVariant[] => [
    {
      id: s.id,
      label: s.label,
      icon: s.icon,
      inputs: s.inputs,
      code: bash(sqlplusScript(run.connect, shellSql, run.login)),
    },
    clientVariant(clientSql),
  ];

  const pdbInput = (h: OracleHosting): RichCardInput => ({
    id: h.pdb!.id,
    labelKey: "dbmSources.oracle.pdbLabel",
    default: h.pdb!.default,
    placeholder: raw(h.pdb!.default),
    helpKey: "dbmSources.oracle.pdbHelp",
    width: "sm",
  });

  // The layout pick is shared with the check step, so both work on the same user.
  const layoutGroup = (h: OracleHosting) => `oracleLayout-${h.id}`;

  const prepareStep = (h: OracleHosting): RichCardStep => {
    const base: RichCardStep = {
      id: stepId(h, "prepare"),
      hostings: only(h),
      sectionKey: DBM_SECTION_PREPARE,
      titleKey: "dbmSources.oracle.prepareTitle",
      chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
      completeOn: "copy",
      inputs: [h.userInput],
    };
    if (!h.shell)
      return {
        ...base,
        descriptionKey: "dbmSources.oracle.prepareAdbDesc",
        variants: [clientVariant(oracleAdbPrepareSql(), worksheet)],
      };
    if (!h.pdb)
      return {
        ...base,
        descriptionKey: "dbmSources.oracle.prepareRdsDesc",
        variants: shellVariants(h.shell, h.shell.admin, oracleRdsPrepareSql()),
      };
    const layouts: RichCardStepVariantGroup[] = [
      {
        id: "cdb",
        labelKey: "dbmSources.oracle.layoutCdb",
        variants: shellVariants(h.shell, h.shell.admin, oracleCdbPrepareSql()),
      },
      {
        id: "local",
        labelKey: "dbmSources.oracle.layoutLocal",
        variants: shellVariants(
          h.shell,
          h.shell.admin,
          oracleLocalPrepareSql({ pdbId: h.pdb.id }),
          oracleLocalPrepareSql(),
        ).map((v) =>
          v.id === "sql-client"
            ? { ...v, note: t("dbmSources.oracle.localClientNote") }
            : { ...v, inputs: [...(v.inputs ?? []), pdbInput(h)] },
        ),
      },
    ];
    return {
      ...base,
      descriptionKey: "dbmSources.oracle.prepareDesc",
      variantGroup: layoutGroup(h),
      variants: layouts,
      note: t("dbmSources.oracle.prepareNote"),
    };
  };

  const checkStep = (h: OracleHosting): RichCardStep => {
    const base: RichCardStep = {
      id: stepId(h, "check"),
      hostings: only(h),
      sectionKey: DBM_SECTION_PREPARE,
      titleKey: "dbmSources.oracle.checkTitle",
      descriptionKey: "dbmSources.oracle.checkDesc",
      chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
      completeOn: "copy",
    };
    if (!h.shell)
      return {
        ...base,
        descriptionKey: "dbmSources.oracle.checkAdbDesc",
        variants: [clientVariant(oracleAdbCheckSql(), worksheet)],
      };
    const check = (views: string[], cdb: boolean) =>
      shellVariants(h.shell!, h.shell!.check, oracleCheckSql(views, cdb));
    if (!h.pdb) return { ...base, variants: check(ORACLE_RDS_VIEWS, false) };
    return {
      ...base,
      variantGroup: layoutGroup(h),
      variantToggle: false,
      variants: [
        {
          id: "cdb",
          labelKey: "dbmSources.oracle.layoutCdb",
          variants: check(ORACLE_CDB_VIEWS, true),
        },
        {
          id: "local",
          labelKey: "dbmSources.oracle.layoutLocal",
          variants: check(ORACLE_LOCAL_VIEWS, false),
        },
      ],
    };
  };

  const installStep = (h: OracleHosting): RichCardStep => ({
    ...collectorInstallStep(t, DBM_CONTRIB_VERSION, collectorPlace(h)),
    id: stepId(h, "install"),
    hostings: only(h),
    sectionKey: SECTION_COLLECTOR,
    descriptionKey: "dbmSources.pgCollectorInstallDesc",
  });

  const configureStep = (h: OracleHosting): RichCardStep => ({
    id: stepId(h, "configure"),
    hostings: only(h),
    sectionKey: SECTION_COLLECTOR,
    titleKey: "ingestion.setupCard.configureCollectorTitle",
    descriptionKey: h.walletId
      ? "dbmSources.oracle.configureAdbDesc"
      : "dbmSources.oracle.configureDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    required: true,
    completeOn: "copy",
    variantGroup: "os",
    variantToggle: false,
    inputs: [
      {
        id: h.hostId,
        labelKey: h.hostLabelKey,
        default: h.hostDefault,
        placeholder: raw(h.hostDefault),
        helpKey: h.hostHelpKey,
      },
      {
        id: h.portId,
        labelKey: "ingestion.setupCard.portLabel",
        default: h.portDefault,
        placeholder: raw(h.portDefault),
        width: "sm",
      },
      {
        id: h.serviceId,
        labelKey: "dbmSources.oracle.serviceLabel",
        default: h.serviceDefault,
        placeholder: raw(h.serviceDefault),
        helpKey: h.serviceHelpKey,
      },
      ...(h.walletId ? [ADB_WALLET_INPUT] : []),
    ],
    variants: writeConfigVariants(
      oracleCollectorConfig({
        hostId: h.hostId,
        portId: h.portId,
        serviceId: h.serviceId,
        walletId: h.walletId,
      }),
      subs,
      collectorPlace(h),
    ),
    note:
      h.id === "self-hosted"
        ? t("dbmSources.oracle.configureRacNote")
        : h.walletId
          ? t("dbmSources.oracle.configureAdbNote")
          : undefined,
  });

  const runStep = (h: OracleHosting): RichCardStep => ({
    id: stepId(h, "run"),
    hostings: only(h),
    sectionKey: SECTION_COLLECTOR,
    titleKey: "ingestion.setupCard.runCollectorTitle",
    descriptionKey: "dbmSources.oracle.runDesc",
    chip: { kind: "run", labelKey: "ingestion.setupCard.chipRun" },
    completeOn: "copy",
    variantGroup: "os",
    variantToggle: false,
    variants: runVariants(h),
  });

  // Linux only has a unit to show; other machines read the description and get no code block.
  const runServiceStep = (h: OracleHosting): RichCardStep => ({
    id: stepId(h, "run-service"),
    hostings: only(h),
    sectionKey: SECTION_COLLECTOR,
    titleKey: "dbmSources.pgRunServiceTitle",
    descriptionKey: "dbmSources.pgRunServiceDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    collapsed: true,
    variantGroup: "os",
    variantToggle: false,
    variants: systemdServiceVariants(
      systemdServiceScript({
        service: "otelcol-oracle",
        description: "OpenTelemetry Collector for Oracle monitoring",
        env: collectorEnv(h),
      }),
      collectorPlace(h),
    ),
  });

  return {
    provider: {
      id: "oracle",
      name: raw("Oracle"),
      tagline: t("dbmSources.oracle.tagline"),
      logo: oracleLogo,
      tone: "#F80000",
      metaBadges: [t("common.metrics"), t("common.traces")],
    },
    hostings: H.map((h) => h.tab),
    machines: collectorMachines(t),
    steps: [
      ...H.map(prepareStep),
      ...H.map(checkStep),
      ...H.map(installStep),
      ...H.map(configureStep),
      ...H.map(runStep),
      ...H.map(runServiceStep),
      {
        id: "verify",
        sectionKey: SECTION_COLLECTOR,
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "dbmSources.oracle.verifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipMetrics" },
        completeOn: "detect",
        detectionAnchor: true,
        // Plain-English summary, NOT the receiver metric names, so these are translated.
        pills: [
          t("ingestion.setupCard.pillSessions"),
          t("ingestion.setupCard.pillTablespaceUsage"),
          t("dbmSources.oracle.pillMemory"),
          t("dbmSources.oracle.pillExecutions"),
          t("ingestion.setupCard.pillResourceLimits"),
        ],
        links: [metricsLink],
        note: t("dbmSources.oracle.verifyNote"),
      },
      {
        id: "app-queries",
        sectionKey: DBM_SECTION_VERIFY,
        titleKey: "dbmSources.oracle.appQueriesTitle",
        descriptionKey: "dbmSources.oracle.appQueriesDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipTraces" },
        completeOn: "copy",
        collapsed: true,
        notProvenByDetect: true,
        variants: APP_TRACE_SNIPPETS.map((s) => ({
          id: s.id,
          label: raw(s.label),
          icon: getImageURL(s.icon),
          code: {
            lang: "bash",
            raw: applySubs(s.code, subs),
            masked: applySubsMasked(s.code, subs),
          },
          note: s.id === "nodejs" ? t("dbmSources.oracle.appQueriesNodeNote") : undefined,
        })),
        links: [
          { id: "databases", label: raw("Databases"), to: "/infra/databases" },
          { id: "traces", label: raw("Traces"), to: "/traces" },
        ],
      },
    ],
    detect: { streamType: "metrics", match: "keyword", streamName: "oracledb", filter: "" },
    docUrl: "https://openobserve.ai/docs/integration/database/oracle/",
  };
}
