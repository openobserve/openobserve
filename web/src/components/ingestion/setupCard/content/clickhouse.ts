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

// The ClickHouse card. contrib has no clickhouse receiver, so the collector
// scrapes ClickHouse's own Prometheus endpoint (or the ClickHouse Cloud
// Prometheus API) and apps send their ClickHouse spans as traces.

import { raw, type I18nKey, type TranslateFn } from "@/types/i18n";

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
  bash,
  collectorMachines,
  collectorPlace,
  COLLECTOR_NAME_INPUT_ID,
  collectorRunCommands,
  coverageChips,
  inlineSqlCommand,
  shellSqlVariants,
  systemdServiceScript,
  systemdServiceVariants,
  tabStepId,
  withCollectorNameInput,
} from "./dbmCard";

export type ClickHouseHostingId = "self-hosted" | "docker" | "kubernetes" | "cloud";

export const CLICKHOUSE_PROM_PORT = "9363";
export const CLICKHOUSE_IMAGE = "clickhouse/clickhouse-server:25.8";
export const CLICKHOUSE_CLOUD_API = "api.clickhouse.cloud";
const COLLECTOR_NAME = "o2-clickhouse-collector";
const K8S_NAMESPACE = "o2-collectors";
const SECRET_PLACEHOLDER = "change-me";
const SECTION_COLLECTOR = "dbmSources.clickhouse.sectionCollector" as const;

/** The server's own Prometheus endpoint; `port` is where ClickHouse listens, which in a container is always 9363. */
export const clickhousePrometheusXml = (port: string) => `<clickhouse>
    <prometheus>
        <endpoint>/metrics</endpoint>
        <port>${port}</port>
        <metrics>true</metrics>
        <events>true</events>
        <asynchronous_metrics>true</asynchronous_metrics>
    </prometheus>
</clickhouse>`;

/** The series the scrape keeps, per exporter family; everything else is dropped before it becomes a stream. */
export const CLICKHOUSE_KEEP: Record<"Metrics" | "ProfileEvents" | "AsyncMetrics", string[]> = {
  Metrics: [
    "Query",
    "TCPConnection",
    "HTTPConnection",
    "InterserverConnection",
    "MemoryTracking",
    "Merge",
    "PartMutation",
    "ReplicatedFetch",
    "ReplicatedSend",
    "BackgroundMergesAndMutationsPoolTask",
    "PartsActive",
    "PartsOutdated",
    "DelayedInserts",
    "ReadonlyReplica",
    "ZooKeeperSession",
    "GlobalThreadActive",
    "DistributedSend",
  ],
  ProfileEvents: [
    "Query",
    "SelectQuery",
    "InsertQuery",
    "FailedQuery",
    "FailedSelectQuery",
    "FailedInsertQuery",
    "QueryTimeMicroseconds",
    "SelectQueryTimeMicroseconds",
    "InsertQueryTimeMicroseconds",
    "InsertedRows",
    "InsertedBytes",
    "SelectedRows",
    "SelectedBytes",
    "MergedRows",
    "MergedUncompressedBytes",
    "DelayedInserts",
    "RejectedInserts",
    "MarkCacheHits",
    "MarkCacheMisses",
    "ReadCompressedBytes",
    "ZooKeeperTransactions",
    "ReplicatedPartFailedFetches",
    "DistributedConnectionFailTry",
  ],
  AsyncMetrics: [
    "Uptime",
    "MaxPartCountForPartition",
    "ReplicasMaxAbsoluteDelay",
    "ReplicasMaxQueueSize",
    "TotalRowsOfMergeTreeTables",
    "TotalBytesOfMergeTreeTables",
    "TotalPartsOfMergeTreeTables",
    "NumberOfDatabases",
    "NumberOfTables",
    "MemoryResident",
    "OSMemoryAvailable",
    "OSMemoryTotal",
    "LoadAverage1",
    "NumberOfDetachedParts",
  ],
};

export const clickhouseKeepRegex = () =>
  `ClickHouse(${Object.entries(CLICKHOUSE_KEEP)
    .map(([family, names]) => `${family}_(${names.join("|")})`)
    .join("|")})`;

/** What the self-check SQL reads: the gauges the Prometheus endpoint exports as `ClickHouseMetrics_*`. */
export const CLICKHOUSE_CHECK_SQL =
  "SELECT metric, value FROM system.metrics WHERE metric IN ('Query', 'TCPConnection', 'HTTPConnection', 'MemoryTracking', 'Merge', 'PartsActive') ORDER BY metric";

/** One scrape per target; the Cloud job reads the per-service endpoint, because the organization-wide one is deprecated. */
export function clickhouseCollectorConfig(o: {
  identityId?: string;
  target?: string;
  cloud?: { orgId: string; serviceId: string };
}): string {
  const job = o.cloud
    ? `        - job_name: clickhouse-cloud
          scrape_interval: 60s
          scheme: https
          metrics_path: /v1/organizations/{${o.cloud.orgId}}/services/{${o.cloud.serviceId}}/prometheus
          params:
            filtered_metrics: ["true"]
          # Keeps the clickhouse_service and hostname labels the API sets on every series.
          honor_labels: true
          basic_auth:
            username: \${env:CLICKHOUSE_CLOUD_KEY_ID}
            password: \${env:CLICKHOUSE_CLOUD_KEY_SECRET}
          static_configs:
            - targets: ["${CLICKHOUSE_CLOUD_API}"]`
    : `        - job_name: clickhouse
          scrape_interval: 30s
          static_configs:
            - targets: ["${o.target}"]
          # The endpoint exports about 1,800 names and each would become its own stream; these are the ones worth charting.
          metric_relabel_configs:
            - source_labels: [__name__]
              regex: "${clickhouseKeepRegex()}"
              action: keep`;
  // A server scrape already carries server.address and service.instance.id (host:port) from its target; every Cloud series would read api.clickhouse.cloud.
  const identity = o.cloud
    ? `  resource/identity:
    attributes:
      - key: server.address
        value: "{${o.identityId}}"
        action: upsert
      - key: service.instance.id
        value: "{${o.identityId}}:443"
        action: upsert
`
    : "";
  return `receivers:
  prometheus/clickhouse:
    config:
      scrape_configs:
${job}

processors:
  memory_limiter:
    check_interval: 1s
    limit_mib: 256
${identity}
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
      receivers: [prometheus/clickhouse]
      processors: [memory_limiter${o.cloud ? ", resource/identity" : ""}]
      exporters: [otlphttp/openobserve]`;
}

interface ClickHouseHosting extends DbHosting<ClickHouseHostingId> {
  /** The scrape target, with input placeholders; absent on Cloud, which is scraped through the API. */
  target?: string;
  enable: { descKey: I18nKey; variants?: RichCardStepVariant[]; code?: RichCardCode };
  checkDescKey: I18nKey;
  /** The curl that proves the collector's machine can read the endpoint. */
  reach: string;
}

const CH_SIGNALS: DbmSignal[] = [
  { id: "metrics", labelKey: "dbmSources.pgCoverageMetrics" },
  { id: "app-queries", labelKey: "dbmSources.clickhouse.coverageAppQueries" },
  { id: "query-log", labelKey: "dbmSources.clickhouse.coverageQueryLog" },
  { id: "activity", labelKey: "dbmSources.pgCoverageActivity" },
  { id: "blocked-queries", labelKey: "dbmSources.pgCoverageBlockedQueries" },
  { id: "table-health", labelKey: "dbmSources.pgCoverageTableHealth" },
];

const chCoverage = (id: ClickHouseHostingId): RichCardHostingCoverage[] =>
  coverageChips(CH_SIGNALS, (signal) => {
    switch (signal) {
      case "metrics":
        return {
          state: "yes",
          whyKey:
            id === "cloud"
              ? "dbmSources.clickhouse.whyMetricsCloud"
              : "dbmSources.clickhouse.whyMetrics",
        };
      case "app-queries":
        return { state: "yes", whyKey: "dbmSources.clickhouse.whyAppQueries" };
      case "query-log":
        return { state: "no", whyKey: "dbmSources.clickhouse.whyQueryLog" };
      default:
        return { state: "no", whyKey: "dbmSources.clickhouse.whyNotSupported" };
    }
  });

const PROM_PORT_INPUT: RichCardInput = {
  id: "chPromPort",
  labelKey: "dbmSources.clickhouse.promPortLabel",
  default: CLICKHOUSE_PROM_PORT,
  placeholder: raw(CLICKHOUSE_PROM_PORT),
  helpKey: "dbmSources.clickhouse.promPortHelp",
  width: "sm",
};

const CONTAINER_INPUT: RichCardInput = {
  id: "chContainer",
  labelKey: "dbmSources.clickhouse.containerLabel",
  default: "clickhouse",
  placeholder: raw("clickhouse"),
  width: "sm",
};

const DOCKER_NETWORK_INPUT: RichCardInput = {
  id: "dockerNetwork",
  labelKey: "dbmSources.clickhouse.dockerNetworkLabel",
  default: "bridge",
  placeholder: raw("bridge"),
  helpKey: "dbmSources.clickhouse.dockerNetworkHelp",
  width: "sm",
};

const NAMESPACE_INPUT: RichCardInput = {
  id: "chNamespace",
  labelKey: "dbmSources.clickhouse.namespaceLabel",
  default: "default",
  placeholder: raw("default"),
  width: "sm",
};

const POD_INPUT: RichCardInput = {
  id: "chPod",
  labelKey: "dbmSources.clickhouse.podLabel",
  default: "clickhouse-0",
  placeholder: raw("clickhouse-0"),
  width: "sm",
};

const CLOUD_ORG_INPUT: RichCardInput = {
  id: "chCloudOrg",
  labelKey: "dbmSources.clickhouse.cloudOrgLabel",
  default: "your-organization-id",
  placeholder: raw("your-organization-id"),
  helpKey: "dbmSources.clickhouse.cloudOrgHelp",
};

const CLOUD_SERVICE_INPUT: RichCardInput = {
  id: "chCloudService",
  labelKey: "dbmSources.clickhouse.cloudServiceLabel",
  default: "your-service-id",
  placeholder: raw("your-service-id"),
  helpKey: "dbmSources.clickhouse.cloudServiceHelp",
};

const CLOUD_KEY_INPUT: RichCardInput = {
  id: "chCloudKeyId",
  labelKey: "dbmSources.clickhouse.cloudKeyLabel",
  default: "your-key-id",
  placeholder: raw("your-key-id"),
  width: "sm",
};

const CLOUD_PROM_URL = `https://${CLICKHOUSE_CLOUD_API}/v1/organizations/{chCloudOrg}/services/{chCloudService}/prometheus?filtered_metrics=true`;

// grep -c reads to the end, so curl never sees a closed pipe and prints no write error.
const reachCheck = (fetch: string, where: string) =>
  `${fetch} | grep -c '^ClickHouseMetrics_Query ' >/dev/null \\
  && echo "OK    ClickHouse metrics answer on ${where}" \\
  || echo "FAIL  no ClickHouse metrics on ${where}: enable the endpoint (previous step) and open the port to this machine"`;

const K8S_STATEFULSET_EXCERPT = `# ClickHouse StatefulSet and Service: merge into yours, keep what they already have.
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: clickhouse
spec:
  template:
    spec:
      containers:
        - name: clickhouse
          ports:
            - name: prometheus
              containerPort: ${CLICKHOUSE_PROM_PORT}
          volumeMounts:
            - name: prometheus-config
              mountPath: /etc/clickhouse-server/config.d/prometheus.xml
              subPath: prometheus.xml
      volumes:
        - name: prometheus-config
          configMap:
            name: clickhouse-prometheus
---
apiVersion: v1
kind: Service
metadata:
  name: clickhouse
spec:
  ports:
    - name: prometheus
      port: ${CLICKHOUSE_PROM_PORT}
      targetPort: prometheus`;

function hostings(): ClickHouseHosting[] {
  const tool = sharedToolIcons();
  const k8sLogo = getImageURL("images/common/kubernetes.svg");
  const chLogo = getImageURL("images/ingestion/clickhouse.svg");
  const xml = (port: string) => clickhousePrometheusXml(port);

  return [
    {
      id: "self-hosted",
      tab: {
        id: "self-hosted",
        labelKey: "dbmSources.hostingSelfHosted",
        icon: getImageURL("images/common/linux.svg"),
        descriptionKey: "dbmSources.clickhouse.hostingSelfHostedDesc",
        placementHintKey: "dbmSources.clickhouse.placementSelfHosted",
        coverage: chCoverage("self-hosted"),
        machines: SELF_HOSTED_MACHINES,
      },
      hostId: "chHost",
      hostDefault: "localhost",
      hostLabelKey: "dbmSources.clickhouse.hostLabel",
      hostHelpKey: "dbmSources.clickhouse.hostIdentityHelp",
      target: "{chHost}:{chPromPort}",
      auto: false,
      shell: {
        id: "clickhouse-client",
        label: raw("clickhouse-client"),
        icon: tool.terminal,
        connect: "clickhouse-client --host {chHost}",
      },
      enable: {
        descKey: "dbmSources.clickhouse.enableDesc",
        code: bash(`sudo tee /etc/clickhouse-server/config.d/prometheus.xml >/dev/null <<'XML'
${xml("{chPromPort}")}
XML
sudo systemctl restart clickhouse-server`),
      },
      checkDescKey: "dbmSources.clickhouse.checkDesc",
      reach: reachCheck("curl -fsS http://{chHost}:{chPromPort}/metrics", "{chHost}:{chPromPort}"),
    },
    {
      id: "docker",
      tab: {
        id: "docker",
        label: raw("Docker"),
        icon: tool.docker,
        descriptionKey: "dbmSources.clickhouse.hostingDockerDesc",
        placementHintKey: "dbmSources.clickhouse.placementDocker",
        coverage: chCoverage("docker"),
        machines: DOCKER_MACHINES,
        defaultMachine: "docker",
      },
      // Its own input: the Docker tab's collector usually runs in a container, where localhost is not the host.
      hostId: "dockerChHost",
      hostDefault: "host.docker.internal",
      hostLabelKey: "dbmSources.clickhouse.hostLabel",
      hostHelpKey: "dbmSources.clickhouse.dockerHostHelp",
      target: "{dockerChHost}:{chPromPort}",
      auto: false,
      collectorFirst: "docker",
      shell: {
        id: "docker",
        label: raw("Docker"),
        icon: tool.docker,
        inputs: [CONTAINER_INPUT],
        connect: "docker exec -i {chContainer} clickhouse-client",
      },
      enable: {
        descKey: "dbmSources.clickhouse.enableDockerDesc",
        // The XML names the container's own port; -p publishes it on the host port the collector scrapes.
        code: bash(`cat > prometheus.xml <<'XML'
${xml(CLICKHOUSE_PROM_PORT)}
XML
docker run -d --name {chContainer} --restart unless-stopped \\
  -p 8123:8123 -p 9000:9000 -p {chPromPort}:${CLICKHOUSE_PROM_PORT} \\
  --ulimit nofile=262144:262144 \\
  -v clickhouse-data:/var/lib/clickhouse \\
  -v "$PWD/prometheus.xml:/etc/clickhouse-server/config.d/prometheus.xml:ro" \\
  ${CLICKHOUSE_IMAGE}`),
      },
      checkDescKey: "dbmSources.clickhouse.checkDesc",
      reach: reachCheck(
        "curl -fsS http://localhost:{chPromPort}/metrics",
        "localhost:{chPromPort}",
      ),
    },
    {
      id: "kubernetes",
      tab: {
        id: "kubernetes",
        label: raw("Kubernetes"),
        icon: k8sLogo,
        descriptionKey: "dbmSources.clickhouse.hostingKubernetesDesc",
        placementHintKey: "dbmSources.clickhouse.placementKubernetes",
        coverage: chCoverage("kubernetes"),
        machines: KUBERNETES_MACHINES,
        defaultMachine: "kubernetes",
      },
      hostId: "k8sChHost",
      hostDefault: "clickhouse.default.svc",
      hostLabelKey: "dbmSources.k8sHostLabel",
      hostHelpKey: "dbmSources.clickhouse.hostIdentityHelp",
      target: `{k8sChHost}:${CLICKHOUSE_PROM_PORT}`,
      auto: false,
      collectorFirst: "kubernetes",
      shell: {
        id: "kubectl",
        label: raw("kubectl"),
        icon: k8sLogo,
        inputs: [NAMESPACE_INPUT, POD_INPUT],
        connect: "kubectl -n {chNamespace} exec -i {chPod} -- clickhouse-client",
      },
      enable: {
        descKey: "dbmSources.clickhouse.enableK8sDesc",
        variants: [
          {
            id: "configmap",
            label: raw("ConfigMap"),
            icon: k8sLogo,
            inputs: [NAMESPACE_INPUT],
            code: bash(`cat > prometheus.xml <<'XML'
${xml(CLICKHOUSE_PROM_PORT)}
XML
kubectl -n {chNamespace} create configmap clickhouse-prometheus --from-file=prometheus.xml \\
  --dry-run=client -o yaml | kubectl apply -f -`),
          },
          {
            id: "statefulset",
            label: raw("StatefulSet"),
            icon: k8sLogo,
            code: { lang: "yaml", raw: K8S_STATEFULSET_EXCERPT, filename: "clickhouse.yaml" },
          },
        ],
      },
      checkDescKey: "dbmSources.clickhouse.checkK8sDesc",
      reach: reachCheck(
        `kubectl -n {chNamespace} run o2-clickhouse-check --rm -i --restart=Never --quiet \\
  --image=curlimages/curl -- -fsS http://{k8sChHost}:${CLICKHOUSE_PROM_PORT}/metrics`,
        `{k8sChHost}:${CLICKHOUSE_PROM_PORT}`,
      ),
    },
    {
      id: "cloud",
      tab: {
        id: "cloud",
        label: raw("ClickHouse Cloud"),
        icon: chLogo,
        descriptionKey: "dbmSources.clickhouse.hostingCloudDesc",
        placementHintKey: "dbmSources.clickhouse.placementCloud",
        coverage: chCoverage("cloud"),
        machines: [...HOST_MACHINES, "docker", "kubernetes"],
      },
      hostId: "chCloudHost",
      hostDefault: "abc123.us-east-1.aws.clickhouse.cloud",
      hostLabelKey: "dbmSources.clickhouse.cloudHostLabel",
      hostHelpKey: "dbmSources.clickhouse.cloudHostHelp",
      auto: false,
      shell: {
        id: "clickhouse-client",
        label: raw("clickhouse-client"),
        icon: tool.terminal,
        connect: "clickhouse-client --host {chCloudHost} --secure --user default --password",
      },
      enable: { descKey: "dbmSources.clickhouse.enableCloudDesc" },
      checkDescKey: "dbmSources.clickhouse.checkCloudDesc",
      reach: `curl -fsS --user '{chCloudKeyId}:${SECRET_PLACEHOLDER}' \\
  '${CLOUD_PROM_URL}' \\
  | grep '^ClickHouse_ServiceInfo'`,
    },
  ];
}

const collectorEnv = (h: ClickHouseHosting): [string, string][] =>
  h.id === "cloud"
    ? [
        ["CLICKHOUSE_CLOUD_KEY_ID", "{chCloudKeyId}"],
        ["CLICKHOUSE_CLOUD_KEY_SECRET", SECRET_PLACEHOLDER],
      ]
    : [];

// The shared commands always carry an env list; a scrape of an open endpoint has none, so the empty pieces go.
const dropEmptyEnv = (cmd: string) =>
  cmd
    .replace(/^ +\\\n/gm, "")
    .replace(/^ +(?=otelcol-contrib)/, "")
    .replace(/^\n/, "");

const runVariants = (h: ClickHouseHosting): RichCardStepVariant[] => {
  const base = collectorRunCommands({
    collectorName: COLLECTOR_NAME,
    namespace: K8S_NAMESPACE,
    collectorNameInputId: COLLECTOR_NAME_INPUT_ID,
    env: collectorEnv(h),
    network: h.id === "self-hosted" ? "host" : h.id === "docker" ? "gateway" : "none",
  });
  const cmds = {
    unix: dropEmptyEnv(base.unix),
    windows: dropEmptyEnv(base.windows),
    docker: dropEmptyEnv(base.docker),
    kubernetes: dropEmptyEnv(base.kubernetes),
  };
  const docker =
    h.id === "docker"
      ? cmds.docker.replace(
          "--add-host=host.docker.internal:host-gateway",
          "--add-host=host.docker.internal:host-gateway --network {dockerNetwork}",
        )
      : cmds.docker;
  return withCollectorNameInput(
    collectorRunVariants({ ...cmds, docker }, collectorPlace(h)).map((v) =>
      h.id === "docker" && v.id === "docker" ? { ...v, inputs: [DOCKER_NETWORK_INPUT] } : v,
    ),
    COLLECTOR_NAME,
  );
};

// The SDK appends /v1/traces to the base endpoint; `%20` because the header list is URL-decoded.
const JAVA_TRACES = `curl -fsSLO https://github.com/open-telemetry/opentelemetry-java-instrumentation/releases/latest/download/opentelemetry-javaagent.jar
export OTEL_EXPORTER_OTLP_ENDPOINT="{url}/api/{org}"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic%20{token},stream-name=default"
export OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf"
export OTEL_SERVICE_NAME="my-app"
export OTEL_METRICS_EXPORTER=none OTEL_LOGS_EXPORTER=none
java -javaagent:./opentelemetry-javaagent.jar -jar app.jar`;

export default function clickhouseCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  const H = hostings();
  const chLogo = getImageURL("images/ingestion/clickhouse.svg");
  const tool = sharedToolIcons();
  const stepId = (h: ClickHouseHosting, base: string) => tabStepId(h.id, base);
  const only = (h: ClickHouseHosting) => [h.id];
  const hostInput = (h: ClickHouseHosting): RichCardInput => ({
    id: h.hostId,
    labelKey: h.hostLabelKey,
    default: h.hostDefault,
    placeholder: raw(h.hostDefault),
    helpKey: h.hostHelpKey,
  });

  const enableStep = (h: ClickHouseHosting): RichCardStep => ({
    id: stepId(h, "enable"),
    hostings: only(h),
    sectionKey: DBM_SECTION_PREPARE,
    titleKey:
      h.id === "cloud"
        ? "dbmSources.clickhouse.enableCloudTitle"
        : "dbmSources.clickhouse.enableTitle",
    descriptionKey: h.enable.descKey,
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    inputs:
      h.id === "cloud"
        ? [CLOUD_ORG_INPUT, CLOUD_SERVICE_INPUT, CLOUD_KEY_INPUT]
        : h.id === "kubernetes"
          ? []
          : [PROM_PORT_INPUT],
    code: h.enable.code,
    variants: h.enable.variants,
    note:
      h.id === "self-hosted"
        ? t("dbmSources.clickhouse.enableListenNote")
        : h.id === "cloud"
          ? t("dbmSources.clickhouse.cloudIdleNote")
          : undefined,
  });

  const checkStep = (h: ClickHouseHosting): RichCardStep => ({
    id: stepId(h, "check"),
    hostings: only(h),
    sectionKey: DBM_SECTION_PREPARE,
    titleKey: "dbmSources.clickhouse.checkTitle",
    descriptionKey: h.checkDescKey,
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    inputs: h.id === "kubernetes" ? [hostInput(h), NAMESPACE_INPUT] : [hostInput(h)],
    variants: [
      { id: "curl", label: raw("curl"), icon: tool.terminal, code: bash(h.reach) },
      // The SQL reads the same gauges the endpoint exports, so a server that answers it is one worth scraping.
      ...shellSqlVariants(h.shell, chLogo, CLICKHOUSE_CHECK_SQL, (c, sql) =>
        inlineSqlCommand(c, sql, "--query"),
      ),
    ],
  });

  const installStep = (h: ClickHouseHosting): RichCardStep => ({
    ...collectorInstallStep(t, DBM_CONTRIB_VERSION, collectorPlace(h)),
    id: stepId(h, "install"),
    hostings: only(h),
    sectionKey: SECTION_COLLECTOR,
    descriptionKey: "dbmSources.pgCollectorInstallDesc",
  });

  const configureStep = (h: ClickHouseHosting): RichCardStep => ({
    id: stepId(h, "configure"),
    hostings: only(h),
    sectionKey: SECTION_COLLECTOR,
    titleKey: "ingestion.setupCard.configureCollectorTitle",
    descriptionKey:
      h.id === "cloud"
        ? "dbmSources.clickhouse.configureCloudDesc"
        : "dbmSources.clickhouse.configureDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    required: true,
    completeOn: "copy",
    variantGroup: "os",
    variantToggle: false,
    inputs:
      h.id === "cloud"
        ? [hostInput(h), CLOUD_ORG_INPUT, CLOUD_SERVICE_INPUT]
        : h.id === "kubernetes"
          ? [hostInput(h)]
          : [hostInput(h), PROM_PORT_INPUT],
    variants: writeConfigVariants(
      clickhouseCollectorConfig({
        identityId: h.hostId,
        target: h.target,
        cloud:
          h.id === "cloud"
            ? { orgId: CLOUD_ORG_INPUT.id, serviceId: CLOUD_SERVICE_INPUT.id }
            : undefined,
      }),
      subs,
      collectorPlace(h),
    ),
    note:
      h.id === "kubernetes"
        ? t("dbmSources.clickhouse.configureK8sNote")
        : h.id === "cloud"
          ? undefined
          : t("dbmSources.clickhouse.configureReplicasNote"),
  });

  const runStep = (h: ClickHouseHosting): RichCardStep => ({
    id: stepId(h, "run"),
    hostings: only(h),
    sectionKey: SECTION_COLLECTOR,
    titleKey: "ingestion.setupCard.runCollectorTitle",
    descriptionKey:
      h.id === "cloud" ? "dbmSources.clickhouse.runCloudDesc" : "dbmSources.clickhouse.runDesc",
    chip: { kind: "run", labelKey: "ingestion.setupCard.chipRun" },
    completeOn: "copy",
    variantGroup: "os",
    variantToggle: false,
    variants: runVariants(h),
  });

  const runServiceStep = (h: ClickHouseHosting): RichCardStep => ({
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
        service: "otelcol-clickhouse",
        description: "OpenTelemetry Collector for ClickHouse monitoring",
        env: collectorEnv(h),
      }),
      collectorPlace(h),
    ),
  });

  return {
    provider: {
      id: "clickHouse",
      name: raw("ClickHouse"),
      tagline: t("dbmSources.clickhouse.tagline"),
      logo: chLogo,
      tone: "#FAFF69",
      metaBadges: [t("common.metrics"), t("common.traces")],
    },
    hostings: H.map((h) => h.tab),
    machines: collectorMachines(t),
    steps: [
      ...H.map(enableStep),
      ...H.map(checkStep),
      ...H.map(installStep),
      ...H.map(configureStep),
      ...H.map(runStep),
      ...H.map(runServiceStep),
      {
        id: "verify",
        sectionKey: SECTION_COLLECTOR,
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "dbmSources.clickhouse.verifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipMetrics" },
        completeOn: "detect",
        detectionAnchor: true,
        pills: [
          t("dbmSources.clickhouse.pillQueries"),
          t("dbmSources.clickhouse.pillConnections"),
          t("dbmSources.clickhouse.pillMemory"),
          t("dbmSources.clickhouse.pillMerges"),
          t("dbmSources.clickhouse.pillInserts"),
        ],
        links: [{ id: "metrics", label: raw("Metrics"), to: "/metrics" }],
      },
      {
        id: "app-queries",
        sectionKey: DBM_SECTION_VERIFY,
        titleKey: "dbmSources.clickhouse.appQueriesTitle",
        descriptionKey: "dbmSources.clickhouse.appQueriesDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipTraces" },
        completeOn: "copy",
        collapsed: true,
        notProvenByDetect: true,
        variants: [
          {
            id: "java",
            label: raw("Java"),
            icon: getImageURL("images/ingestion/java.svg"),
            code: {
              lang: "bash",
              raw: applySubs(JAVA_TRACES, subs),
              masked: applySubsMasked(JAVA_TRACES, subs),
            },
          },
        ],
        note: t("dbmSources.clickhouse.appQueriesNote"),
        links: [
          { id: "databases", label: raw("Databases"), to: "/infra/databases" },
          { id: "traces", label: raw("Traces"), to: "/traces" },
        ],
      },
    ],
    detect: { streamType: "metrics", match: "keyword", streamName: "clickhouse", filter: "" },
    docUrl: "https://clickhouse.com/docs/integrations/prometheus",
  };
}
