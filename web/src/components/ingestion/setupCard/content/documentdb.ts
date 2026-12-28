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

// The Amazon DocumentDB card: the mongodb receiver over TLS against an
// instance-based cluster, from a collector inside the cluster's VPC. The tabs
// are where that collector runs; the database is always the managed service.

import { raw, type TranslateFn } from "@/types/i18n";

import { getImageURL } from "@/utils/zincutils";
import type {
  CardSubstitutions,
  RichCardContent,
  RichCardHosting,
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
  type DbmSignal,
  adminUserInput,
  bash,
  collectorMachines,
  COLLECTOR_NAME_INPUT_ID,
  collectorRunCommands,
  coverageChips,
  systemdServiceScript,
  systemdServiceVariants,
  tabStepId,
  withCollectorNameInput,
} from "./dbmCard";
import { mongoshEval } from "./mongoShared";
import { APP_TRACE_SNIPPETS } from "./mongodb";

export type DocumentDbHostingId = "ec2" | "docker" | "kubernetes";

export const DOCDB_CA_URL = "https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem";
/** Where every collector place reads the CA: a file on EC2, a bind mount in Docker, a ConfigMap key on Kubernetes. */
export const DOCDB_CA_PATH = "/etc/otelcol-contrib/global-bundle.pem";
export const DOCDB_ROLES = ["clusterMonitor@admin", "read@admin", "read@local"] as const;
const DEFAULT_PORT = "27017";
const PASSWORD_PLACEHOLDER = "change-me";
const COLLECTOR_NAME = "o2-documentdb-collector";
const K8S_NAMESPACE = "o2-collectors";
const SECTION_COLLECTOR = "dbmSources.documentdb.sectionCollector" as const;

/** The admin shell: the cluster endpoint always routes to the primary, so a direct connection reaches it without member discovery. */
export const DOCDB_CONNECT = `mongosh "mongodb://{docdbCluster}:{port}/admin?tls=true&tlsCAFile=global-bundle.pem&directConnection=true&retryWrites=false" -u {adminUser} -p`;

export const DOCDB_PREPARE_JS = `db.getSiblingDB("admin").createUser({ user: "{user}", pwd: "${PASSWORD_PLACEHOLDER}", roles: [${DOCDB_ROLES.map(
  (r) => `{ role: "${r.split("@")[0]}", db: "${r.split("@")[1]}" }`,
).join(", ")}] })`;

/** Role rows, the cluster type (Elastic clusters have no replica set), and a TLS ping of each instance endpoint. */
export const DOCDB_CHECK_JS = `const u = db.getSiblingDB("admin").getUser("{user}");
const have = u ? u.roles.map((r) => \`\${r.role}@\${r.db}\`) : [];
for (const r of [${DOCDB_ROLES.map((r) => `"${r}"`).join(", ")}]) print(have.includes(r) ? \`OK    {user} has \${r}\` : \`FAIL  {user} lacks \${r}: run the user step\`);
const h = db.adminCommand({ isMaster: 1 });
print(h.setName ? \`OK    instance-based cluster \${h.setName}; instance endpoints: \${h.hosts.join(", ")}\` : "FAIL  no replica set: Elastic clusters are not supported");
for (const m of ["{docdbPrimary}", "{docdbReplica}"]) {
  try {
    const r = new Mongo(\`mongodb://\${m}:{port}/?tls=true&tlsCAFile=global-bundle.pem&directConnection=true&serverSelectionTimeoutMS=3000\`).getDB("admin").runCommand({ isMaster: 1 });
    print(\`OK    \${m} answers as \${r.ismaster ? "primary" : "replica"}\`);
  } catch (e) {
    print(\`FAIL  \${m} is unreachable over TLS: \${e.message}\`);
  }
}`;

const instanceReceiver = (name: string, inputId: string) => `  mongodb/${name}:
    hosts:
      - endpoint: {${inputId}}:{port}
    direct_connection: true
    username: \${env:DOCDB_USER}
    password: \${env:DOCDB_PASSWORD}
    collection_interval: 60s
    initial_delay: 1s
    tls:
      ca_file: ${DOCDB_CA_PATH}`;

const identity = (name: string, inputId: string) => `  resource/${name}:
    attributes:
      - key: server.address
        value: "{${inputId}}"
        action: upsert
      - key: service.instance.id
        value: "{${inputId}}"
        action: upsert`;

const pipeline = (name: string) => `    metrics/${name}:
      receivers: [mongodb/${name}]
      processors: [memory_limiter, resource/${name}]
      exporters: [otlphttp/openobserve]`;

/** One receiver, identity and pipeline per instance endpoint; add a block per extra replica. */
export const DOCDB_INSTANCES: [string, string][] = [
  ["primary", "docdbPrimary"],
  ["replica", "docdbReplica"],
];

export const documentdbCollectorConfig = () => `receivers:
  # One receiver per instance endpoint, never the cluster endpoint, which follows the primary across failovers.
${DOCDB_INSTANCES.map(([n, id]) => instanceReceiver(n, id)).join("\n")}

processors:
  memory_limiter:
    check_interval: 1s
    limit_mib: 256
${DOCDB_INSTANCES.map(([n, id]) => identity(n, id)).join("\n")}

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
${DOCDB_INSTANCES.map(([n]) => pipeline(n)).join("\n")}`;

const DOCDB_SIGNALS: DbmSignal[] = [
  { id: "metrics", labelKey: "dbmSources.pgCoverageMetrics" },
  { id: "app-queries", labelKey: "dbmSources.documentdb.coverageAppQueries" },
  { id: "slow-operations", labelKey: "dbmSources.documentdb.coverageSlowOps" },
  { id: "activity", labelKey: "dbmSources.pgCoverageActivity" },
  { id: "blocked-queries", labelKey: "dbmSources.pgCoverageBlockedQueries" },
  { id: "table-health", labelKey: "dbmSources.pgCoverageTableHealth" },
];

const docdbCoverage = (): RichCardHostingCoverage[] =>
  coverageChips(DOCDB_SIGNALS, (signal) => {
    switch (signal) {
      case "metrics":
        return { state: "yes", whyKey: "dbmSources.documentdb.whyMetrics" };
      case "app-queries":
        return { state: "yes", whyKey: "dbmSources.documentdb.whyAppQueries" };
      case "slow-operations":
        return { state: "no", whyKey: "dbmSources.documentdb.whySlowOps" };
      default:
        return { state: "no", whyKey: "dbmSources.documentdb.whyNotSupported" };
    }
  });

const USER_INPUT: RichCardInput = {
  id: "user",
  labelKey: "dbmSources.documentdb.userLabel",
  default: "otel",
  placeholder: raw("otel"),
  helpKey: "dbmSources.documentdb.userHelp",
  width: "sm",
};

const ADMIN_USER_INPUT: RichCardInput = adminUserInput({
  default: "docdbadmin",
  labelKey: "dbmSources.documentdb.adminUserLabel",
  helpKey: "dbmSources.documentdb.adminUserHelp",
});

const endpointInput = (
  id: string,
  example: string,
  labelKey: "clusterLabel" | "primaryLabel" | "replicaLabel",
): RichCardInput => ({
  id,
  labelKey: `dbmSources.documentdb.${labelKey}`,
  default: example,
  placeholder: raw(example),
  helpKey:
    labelKey === "clusterLabel"
      ? "dbmSources.documentdb.clusterHelp"
      : "dbmSources.documentdb.instanceHelp",
});

const CLUSTER_INPUT = endpointInput(
  "docdbCluster",
  "docdb-cluster.cluster-abc123.us-east-1.docdb.amazonaws.com",
  "clusterLabel",
);
const PRIMARY_INPUT = endpointInput(
  "docdbPrimary",
  "docdb-1.abc123.us-east-1.docdb.amazonaws.com",
  "primaryLabel",
);
const REPLICA_INPUT = endpointInput(
  "docdbReplica",
  "docdb-2.abc123.us-east-1.docdb.amazonaws.com",
  "replicaLabel",
);
const PORT_INPUT: RichCardInput = {
  id: "port",
  labelKey: "ingestion.setupCard.portLabel",
  default: DEFAULT_PORT,
  placeholder: raw(DEFAULT_PORT),
  width: "sm",
};

const DOCKER_NETWORK_INPUT: RichCardInput = {
  id: "dockerNetwork",
  labelKey: "dbmSources.documentdb.dockerNetworkLabel",
  default: "bridge",
  placeholder: raw("bridge"),
  helpKey: "dbmSources.documentdb.dockerNetworkHelp",
  width: "sm",
};

interface DocdbHosting {
  id: DocumentDbHostingId;
  tab: RichCardHosting;
  first?: "docker" | "kubernetes";
}

function hostings(): DocdbHosting[] {
  const tool = sharedToolIcons();
  const coverage = docdbCoverage();
  return [
    {
      id: "ec2",
      tab: {
        id: "ec2",
        label: raw("EC2 (Linux)"),
        icon: getImageURL("images/common/linux.svg"),
        descriptionKey: "dbmSources.documentdb.hostingEc2Desc",
        placementHintKey: "dbmSources.documentdb.placementEc2",
        coverage,
        machines: ["linux-amd64", "linux-arm64"],
      },
    },
    {
      id: "docker",
      tab: {
        id: "docker",
        label: raw("Docker (ECS / EC2)"),
        icon: tool.docker,
        descriptionKey: "dbmSources.documentdb.hostingDockerDesc",
        placementHintKey: "dbmSources.documentdb.placementDocker",
        coverage,
        machines: ["docker"],
        defaultMachine: "docker",
      },
      first: "docker",
    },
    {
      id: "kubernetes",
      tab: {
        id: "kubernetes",
        label: raw("Kubernetes (EKS)"),
        icon: getImageURL("images/common/kubernetes.svg"),
        descriptionKey: "dbmSources.documentdb.hostingKubernetesDesc",
        placementHintKey: "dbmSources.documentdb.placementKubernetes",
        coverage,
        machines: ["kubernetes"],
        defaultMachine: "kubernetes",
      },
      first: "kubernetes",
    },
  ];
}

const COLLECTOR_ENV: [string, string][] = [
  ["DOCDB_USER", "{user}"],
  ["DOCDB_PASSWORD", PASSWORD_PLACEHOLDER],
];

const runVariants = (h: DocdbHosting): RichCardStepVariant[] => {
  const cmds = collectorRunCommands({
    collectorName: COLLECTOR_NAME,
    namespace: K8S_NAMESPACE,
    collectorNameInputId: COLLECTOR_NAME_INPUT_ID,
    env: COLLECTOR_ENV,
    network: "none",
    dockerNetworkInputId: DOCKER_NETWORK_INPUT.id,
  });
  // The CA travels with the config: a second bind mount in Docker, a second key of the same ConfigMap on Kubernetes.
  const docker = cmds.docker.replace(
    `-v "$PWD/config.yaml:/etc/otelcol-contrib/config.yaml:ro"`,
    `-v "$PWD/config.yaml:/etc/otelcol-contrib/config.yaml:ro" \\
  -v "$PWD/global-bundle.pem:${DOCDB_CA_PATH}:ro"`,
  );
  const kubernetes = cmds.kubernetes.replace(
    "--from-file=config.yaml",
    "--from-file=config.yaml --from-file=global-bundle.pem",
  );
  return withCollectorNameInput(
    collectorRunVariants({ ...cmds, docker, kubernetes }, { containers: true, first: h.first }).map(
      (v) => (v.id === "docker" ? { ...v, inputs: [DOCKER_NETWORK_INPUT] } : v),
    ),
    COLLECTOR_NAME,
  );
};

export default function documentdbCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  const H = hostings();
  const logo = getImageURL("images/ingestion/documentdb.svg");
  const tool = sharedToolIcons();
  const stepId = (h: DocdbHosting, base: string) => tabStepId(h.id, base, "ec2");
  const only = (h: DocdbHosting) => [h.id];
  const place = (h: DocdbHosting) => ({ containers: true, first: h.first });

  const shellVariants = (js: string): RichCardStepVariant[] => [
    {
      id: "mongosh",
      label: raw("mongosh"),
      icon: tool.terminal,
      inputs: [CLUSTER_INPUT, PORT_INPUT, ADMIN_USER_INPUT],
      code: bash(mongoshEval(DOCDB_CONNECT, js)),
    },
    {
      id: "gui",
      label: raw("Compass / GUI shell"),
      icon: logo,
      code: { lang: "javascript", raw: js },
    },
  ];

  const caStep = (h: DocdbHosting): RichCardStep => ({
    id: stepId(h, "ca"),
    hostings: only(h),
    sectionKey: DBM_SECTION_PREPARE,
    titleKey: "dbmSources.documentdb.caTitle",
    descriptionKey:
      h.id === "ec2" ? "dbmSources.documentdb.caEc2Desc" : "dbmSources.documentdb.caContainerDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    code: bash(
      h.id === "ec2"
        ? `curl -fsSLO ${DOCDB_CA_URL}
sudo install -D -m 644 global-bundle.pem ${DOCDB_CA_PATH}`
        : `curl -fsSLO ${DOCDB_CA_URL}`,
    ),
  });

  const installStep = (h: DocdbHosting): RichCardStep => ({
    ...collectorInstallStep(t, DBM_CONTRIB_VERSION, place(h)),
    id: stepId(h, "install"),
    hostings: only(h),
    sectionKey: SECTION_COLLECTOR,
    descriptionKey: "dbmSources.pgCollectorInstallDesc",
  });

  const configureStep = (h: DocdbHosting): RichCardStep => ({
    id: stepId(h, "configure"),
    hostings: only(h),
    sectionKey: SECTION_COLLECTOR,
    titleKey: "ingestion.setupCard.configureCollectorTitle",
    descriptionKey: "dbmSources.documentdb.configureDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    required: true,
    completeOn: "copy",
    variantGroup: "os",
    variantToggle: false,
    inputs: [PRIMARY_INPUT, REPLICA_INPUT, PORT_INPUT],
    variants: writeConfigVariants(documentdbCollectorConfig(), subs, place(h)),
    note: t("dbmSources.documentdb.configureInstancesNote"),
  });

  const runStep = (h: DocdbHosting): RichCardStep => ({
    id: stepId(h, "run"),
    hostings: only(h),
    sectionKey: SECTION_COLLECTOR,
    titleKey: "ingestion.setupCard.runCollectorTitle",
    descriptionKey: "dbmSources.documentdb.runDesc",
    chip: { kind: "run", labelKey: "ingestion.setupCard.chipRun" },
    completeOn: "copy",
    variantGroup: "os",
    variantToggle: false,
    variants: runVariants(h),
  });

  const ec2 = H[0];

  return {
    provider: {
      id: "documentDB",
      name: raw("Amazon DocumentDB"),
      tagline: t("dbmSources.documentdb.tagline"),
      logo,
      tone: "#C925D1",
      metaBadges: [t("common.metrics"), t("common.traces")],
    },
    hostings: H.map((h) => h.tab),
    machines: collectorMachines(t),
    steps: [
      ...H.map(caStep),
      {
        id: "prepare",
        sectionKey: DBM_SECTION_PREPARE,
        titleKey: "dbmSources.documentdb.prepareTitle",
        descriptionKey: "dbmSources.documentdb.prepareDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        completeOn: "copy",
        inputs: [USER_INPUT],
        variants: shellVariants(DOCDB_PREPARE_JS),
        note: t("dbmSources.documentdb.prepareNote"),
      },
      {
        id: "check",
        sectionKey: DBM_SECTION_PREPARE,
        titleKey: "dbmSources.documentdb.checkTitle",
        descriptionKey: "dbmSources.documentdb.checkDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        completeOn: "copy",
        inputs: [PRIMARY_INPUT, REPLICA_INPUT],
        variants: shellVariants(DOCDB_CHECK_JS),
      },
      ...H.map(installStep),
      ...H.map(configureStep),
      ...H.map(runStep),
      {
        id: "run-service",
        hostings: [ec2.id],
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
            service: "otelcol-documentdb",
            description: "OpenTelemetry Collector for Amazon DocumentDB monitoring",
            env: COLLECTOR_ENV,
          }),
          place(ec2),
        ),
      },
      {
        id: "verify",
        sectionKey: SECTION_COLLECTOR,
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "dbmSources.documentdb.verifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipMetrics" },
        completeOn: "detect",
        detectionAnchor: true,
        pills: [
          t("ingestion.setupCard.pillConnections"),
          t("ingestion.setupCard.pillOperations"),
          t("ingestion.setupCard.pillCursors"),
          t("ingestion.setupCard.pillDocuments"),
        ],
        links: [{ id: "metrics", label: raw("Metrics"), to: "/metrics" }],
      },
      {
        id: "app-queries",
        sectionKey: DBM_SECTION_VERIFY,
        titleKey: "dbmSources.documentdb.appQueriesTitle",
        descriptionKey: "dbmSources.documentdb.appQueriesDesc",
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
        })),
        links: [
          { id: "databases", label: raw("Databases"), to: "/infra/databases" },
          { id: "traces", label: raw("Traces"), to: "/traces" },
        ],
      },
    ],
    detect: { streamType: "metrics", match: "keyword", streamName: "mongodb", filter: "" },
    docUrl:
      "https://docs.aws.amazon.com/documentdb/latest/developerguide/connect_programmatically.html",
  };
}
