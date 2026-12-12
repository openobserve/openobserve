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

// The MongoDB card: one hosting tab per place a MongoDB server lives, over the
// shared Auto / Manual path and "where the collector runs" choice. The backend
// has no MongoDB recipe for Activity, Blocked queries or Table health, so the
// card collects metrics and slow operations, and points apps at traces.

import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";

import { getImageURL } from "@/utils/zincutils";
import type {
  CardSubstitutions,
  RichCardCode,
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
import { DB_SETUP_MODES, dbQuickInstallStep, dbUninstallExtra, manualOnly } from "./dbInstaller";
import { DBM_CONTRIB_VERSION } from "./dbmShared";
import {
  DBM_SECTION_PREPARE,
  DBM_SECTION_VERIFY,
  DOCKER_MACHINES,
  HOST_MACHINES,
  KUBERNETES_MACHINES,
  SELF_HOSTED_MACHINES,
  type DbHosting,
  type DbShell,
  type DbmSignal,
  adminUserInput,
  bash,
  collectorMachines,
  collectorPlace,
  COLLECTOR_NAME_INPUT_ID,
  collectorRunCommands,
  withCollectorNameInput,
  coverageChips,
  endpointInputs,
  systemdServiceScript,
  systemdServiceVariants,
  tabStepId,
  withLogPathInputs,
} from "./dbmCard";
import {
  MONGO_DOCKER_LOG_PATH,
  MONGO_LOG_PATH,
  MONGO_PREPARE_JS,
  MONGO_SLOWMS,
  MONGO_SLOWMS_CONF,
  MONGO_SLOWMS_JS,
  MONGO_SLOW_OPS_STREAM,
  MONGO_WIN_LOG_PATH,
  type MongoTopology,
  mongoCheckJs,
  mongoCollectorConfig,
  mongoTopologyJs,
  mongoshEval,
} from "./mongoShared";

export type MongoHostingId = "self-hosted" | "docker" | "kubernetes" | "atlas";

const DEFAULT_PORT = "27017";
const PASSWORD_PLACEHOLDER = "change-me";
const COLLECTOR_NAME = "o2-mongodb-collector";
const K8S_NAMESPACE = "o2-collectors";
const SECTION_COLLECTOR = "dbmSources.mongodb.sectionCollector" as const;

/** The monitoring user's name, typed once on the user step and carried into every later command. */
export const MONGO_USER_INPUT: RichCardInput = {
  id: "user",
  labelKey: "dbmSources.mongodb.userLabel",
  default: "otel",
  placeholder: raw("otel"),
  helpKey: "dbmSources.mongodb.userHelp",
  width: "sm",
};

const ADMIN_USER_INPUT: RichCardInput = adminUserInput({
  default: "admin",
  labelKey: "dbmSources.mongodb.adminUserLabel",
  helpKey: "dbmSources.mongodb.adminUserHelp",
});

const CONTAINER_INPUT: RichCardInput = {
  id: "mongoContainer",
  labelKey: "dbmSources.mongodb.containerLabel",
  default: "mongodb",
  placeholder: raw("mongodb"),
  width: "sm",
};

const DOCKER_NETWORK_INPUT: RichCardInput = {
  id: "dockerNetwork",
  labelKey: "dbmSources.mongodb.dockerNetworkLabel",
  default: "bridge",
  placeholder: raw("bridge"),
  helpKey: "dbmSources.mongodb.dockerNetworkHelp",
  width: "sm",
};

const ATLAS_PROJECT_INPUT: RichCardInput = {
  id: "atlasProject",
  labelKey: "dbmSources.mongodb.atlasProjectLabel",
  default: "Project 0",
  placeholder: raw("Project 0"),
  helpKey: "dbmSources.mongodb.atlasProjectHelp",
  width: "sm",
};

const TOPOLOGIES: { id: MongoTopology; labelKey: I18nKey }[] = [
  { id: "standalone", labelKey: "dbmSources.mongodb.topologyStandalone" },
  { id: "replica-set", labelKey: "dbmSources.mongodb.topologyReplicaSet" },
  { id: "sharded", labelKey: "dbmSources.mongodb.topologySharded" },
];

interface MongoHosting extends DbHosting<MongoHostingId> {
  /** The seed-list input the topology step fills; absent on Atlas, where the SRV name lists the nodes. */
  members?: { id: string; default: string };
  prepareDescKey: I18nKey;
  /** Absent on Atlas, which manages the slow-operation threshold itself. */
  slowms?: {
    description: I18nText;
    code?: RichCardCode;
    variants?: RichCardStepVariant[];
  };
}

const MONGO_SIGNALS: DbmSignal[] = [
  { id: "metrics", labelKey: "dbmSources.pgCoverageMetrics" },
  { id: "slow-operations", labelKey: "dbmSources.mongodb.coverageSlowOps" },
  { id: "app-queries", labelKey: "dbmSources.mongodb.coverageAppQueries" },
  { id: "activity", labelKey: "dbmSources.pgCoverageActivity" },
  { id: "blocked-queries", labelKey: "dbmSources.pgCoverageBlockedQueries" },
  { id: "table-health", labelKey: "dbmSources.pgCoverageTableHealth" },
];

const mongoCoverage = (id: MongoHostingId, slowOps: boolean): RichCardHostingCoverage[] =>
  coverageChips(MONGO_SIGNALS, (signal) => {
    switch (signal) {
      case "metrics":
        return { state: "yes" };
      case "slow-operations":
        if (slowOps) return { state: "yes", whyKey: "dbmSources.mongodb.whySlowOps" };
        return {
          state: "no",
          whyKey:
            id === "kubernetes"
              ? "dbmSources.mongodb.whySlowOpsK8s"
              : "dbmSources.mongodb.whySlowOpsAtlas",
        };
      case "app-queries":
        return { state: "yes", whyKey: "dbmSources.mongodb.whyAppQueries" };
      default:
        return { state: "no", whyKey: "dbmSources.mongodb.whyNotSupported" };
    }
  });

/** The script alone, for any MongoDB GUI shell (Compass, Studio 3T). */
const guiShellVariant = (icon: string, js: string): RichCardStepVariant => ({
  id: "gui",
  label: raw("Compass / GUI shell"),
  icon,
  code: { lang: "javascript", raw: js },
});

const shellVariants = (shell: DbShell, mongoLogo: string, js: string): RichCardStepVariant[] => [
  {
    id: shell.id,
    label: shell.label,
    icon: shell.icon,
    inputs: shell.inputs,
    code: bash(mongoshEval(shell.connect, js)),
    note: shell.note,
  },
  guiShellVariant(mongoLogo, js),
];

const SELF_CONNECT =
  "mongosh --host {host} --port {port} -u {adminUser} -p --authenticationDatabase admin";
const DOCKER_CONNECT = `docker exec -i {mongoContainer} mongosh -u {adminUser} -p '${PASSWORD_PLACEHOLDER}' --authenticationDatabase admin`;
const K8S_CONNECT = `kubectl -n {mongoNamespace} exec -i {mongoPod} -- mongosh -u {adminUser} -p '${PASSWORD_PLACEHOLDER}' --authenticationDatabase admin`;

function hostings(t: TranslateFn): MongoHosting[] {
  const tool = sharedToolIcons();
  const k8sLogo = getImageURL("images/common/kubernetes.svg");
  const mongoLogo = getImageURL("images/ingestion/mongodb.svg");

  // The host value doubles as the instance name every metric carries.
  const selfConn = {
    hostId: "host",
    hostDefault: "localhost",
    hostLabelKey: "ingestion.setupCard.mongodbHostLabel" as const,
    hostHelpKey: "dbmSources.mongodb.hostIdentityHelp" as const,
  };

  return [
    {
      id: "self-hosted",
      tab: {
        id: "self-hosted",
        labelKey: "dbmSources.hostingSelfHosted",
        icon: getImageURL("images/common/linux.svg"),
        descriptionKey: "dbmSources.mongodb.hostingSelfHostedDesc",
        placementHintKey: "dbmSources.mongodb.placementSelfHosted",
        coverage: mongoCoverage("self-hosted", true),
        machines: SELF_HOSTED_MACHINES,
      },
      ...selfConn,
      members: { id: "members", default: `localhost:${DEFAULT_PORT}` },
      logPath: {
        id: "mongoLogpath",
        default: MONGO_LOG_PATH,
        helpKey: "dbmSources.mongodb.logPathHelp",
      },
      auto: true,
      shell: {
        id: "mongosh",
        label: raw("mongosh"),
        icon: tool.terminal,
        inputs: [...endpointInputs(selfConn, DEFAULT_PORT), ADMIN_USER_INPUT],
        connect: SELF_CONNECT,
      },
      prepareDescKey: "dbmSources.mongodb.prepareDesc",
      slowms: {
        description: t("dbmSources.mongodb.slowmsDesc"),
        variants: [
          {
            id: "runtime",
            label: raw("mongosh"),
            icon: tool.terminal,
            code: bash(mongoshEval(SELF_CONNECT, MONGO_SLOWMS_JS)),
          },
          {
            id: "conf",
            label: raw("mongod.conf"),
            icon: mongoLogo,
            code: { lang: "yaml", raw: MONGO_SLOWMS_CONF, filename: "mongod.conf" },
          },
        ],
      },
    },
    {
      id: "docker",
      tab: {
        id: "docker",
        label: raw("Docker"),
        icon: tool.docker,
        descriptionKey: "dbmSources.mongodb.hostingDockerDesc",
        placementHintKey: "dbmSources.mongodb.placementDocker",
        coverage: mongoCoverage("docker", true),
        machines: DOCKER_MACHINES,
        defaultMachine: "docker",
      },
      // Its own input: the Docker tab's collector usually runs in a container, where localhost is not the host.
      hostId: "dockerHost",
      hostDefault: "host.docker.internal",
      hostLabelKey: "ingestion.setupCard.mongodbHostLabel",
      hostHelpKey: "dbmSources.mongodb.hostIdentityHelp",
      members: { id: "dockerMembers", default: `host.docker.internal:${DEFAULT_PORT}` },
      logPath: {
        id: "dockerMongoLogpath",
        default: MONGO_DOCKER_LOG_PATH,
        helpKey: "dbmSources.mongodb.dockerLogPathHelp",
      },
      auto: true,
      collectorFirst: "docker",
      shell: {
        id: "docker",
        label: raw("Docker"),
        icon: tool.docker,
        inputs: [CONTAINER_INPUT, ADMIN_USER_INPUT],
        connect: DOCKER_CONNECT,
      },
      prepareDescKey: "dbmSources.mongodb.prepareDesc",
      slowms: {
        description: t("dbmSources.mongodb.slowmsDockerDesc"),
        // The file name inside the container follows the host path, so the collector's glob matches what mongod writes.
        code: bash(`LOG_DIR="$(dirname '{dockerMongoLogpath}')" && sudo install -d -m 755 -o 999 -g 999 "$LOG_DIR"
docker run -d --name {mongoContainer} --restart unless-stopped -p ${DEFAULT_PORT}:27017 \\
  -e MONGO_INITDB_ROOT_USERNAME={adminUser} -e MONGO_INITDB_ROOT_PASSWORD='${PASSWORD_PLACEHOLDER}' \\
  -v mongodata:/data/db -v "$LOG_DIR:/var/log/mongodb" \\
  mongo:7 --slowms ${MONGO_SLOWMS} --logappend \\
  --logpath "/var/log/mongodb/$(basename '{dockerMongoLogpath}')"`),
      },
    },
    {
      id: "kubernetes",
      tab: {
        id: "kubernetes",
        label: raw("Kubernetes"),
        icon: k8sLogo,
        descriptionKey: "dbmSources.mongodb.hostingKubernetesDesc",
        placementHintKey: "dbmSources.mongodb.placementKubernetes",
        coverage: mongoCoverage("kubernetes", false),
        machines: KUBERNETES_MACHINES,
        defaultMachine: "kubernetes",
      },
      hostId: "k8sMongoHost",
      hostDefault: "mongodb.default.svc",
      hostLabelKey: "dbmSources.k8sHostLabel",
      hostHelpKey: "dbmSources.mongodb.hostIdentityHelp",
      members: {
        id: "k8sMembers",
        default: `mongodb-0.mongodb.default.svc.cluster.local:${DEFAULT_PORT}`,
      },
      auto: false,
      collectorFirst: "kubernetes",
      shell: {
        id: "kubectl",
        label: raw("kubectl"),
        icon: k8sLogo,
        inputs: [
          {
            id: "mongoNamespace",
            labelKey: "dbmSources.mongodb.namespaceLabel",
            default: "default",
            placeholder: raw("default"),
            width: "sm",
          },
          {
            id: "mongoPod",
            labelKey: "dbmSources.mongodb.podLabel",
            default: "mongodb-0",
            placeholder: raw("mongodb-0"),
            helpKey: "dbmSources.mongodb.podHelp",
          },
          ADMIN_USER_INPUT,
        ],
        connect: K8S_CONNECT,
      },
      prepareDescKey: "dbmSources.mongodb.prepareDesc",
      slowms: {
        description: t("dbmSources.mongodb.slowmsK8sDesc", { slowms: raw(String(MONGO_SLOWMS)) }),
        variants: [
          {
            id: "runtime",
            label: raw("kubectl"),
            icon: k8sLogo,
            code: bash(mongoshEval(K8S_CONNECT, MONGO_SLOWMS_JS)),
          },
          {
            id: "args",
            label: raw("Container args"),
            icon: k8sLogo,
            code: {
              lang: "yaml",
              raw: `# mongod container in your StatefulSet; keep any args it already has.
args: ["--slowms=${MONGO_SLOWMS}"]`,
              filename: "statefulset.yaml",
            },
          },
        ],
      },
    },
    {
      id: "atlas",
      tab: {
        id: "atlas",
        label: raw("MongoDB Atlas"),
        icon: mongoLogo,
        descriptionKey: "dbmSources.mongodb.hostingAtlasDesc",
        placementHintKey: "dbmSources.mongodb.placementAtlas",
        coverage: mongoCoverage("atlas", false),
        machines: [...HOST_MACHINES, "docker", "kubernetes"],
      },
      hostId: "atlasHost",
      hostDefault: "cluster0.abcde.mongodb.net",
      hostLabelKey: "dbmSources.mongodb.atlasHostLabel",
      hostHelpKey: "dbmSources.mongodb.atlasHostHelp",
      // install.sh builds a host:port URI; Atlas needs mongodb+srv, so the manual path is the only one.
      auto: false,
      shell: {
        id: "mongosh",
        label: raw("mongosh"),
        icon: tool.terminal,
        inputs: [
          {
            id: "atlasHost",
            labelKey: "dbmSources.mongodb.atlasHostLabel",
            default: "cluster0.abcde.mongodb.net",
            placeholder: raw("cluster0.abcde.mongodb.net"),
            helpKey: "dbmSources.mongodb.atlasHostHelp",
          },
          ADMIN_USER_INPUT,
        ],
        connect: `mongosh "mongodb+srv://{atlasHost}/admin" -u {adminUser} -p`,
      },
      prepareDescKey: "dbmSources.mongodb.prepareAtlasDesc",
    },
  ];
}

const collectorEnv = (h: MongoHosting): [string, string][] => [
  ["MONGODB_USER", "{user}"],
  ["MONGODB_PASSWORD", PASSWORD_PLACEHOLDER],
  ...(h.id === "atlas"
    ? ([
        ["MONGODB_ATLAS_PUBLIC_KEY", "your-public-key"],
        ["MONGODB_ATLAS_PRIVATE_KEY", "your-private-key"],
      ] as [string, string][])
    : []),
];

// Members in other containers are reached by container name, which only their own user-defined network resolves.
const runVariants = (h: MongoHosting): RichCardStepVariant[] => {
  const cmds = collectorRunCommands({
    collectorName: COLLECTOR_NAME,
    namespace: K8S_NAMESPACE,
    collectorNameInputId: COLLECTOR_NAME_INPUT_ID,
    env: collectorEnv(h),
    network: h.id === "self-hosted" ? "host" : h.id === "docker" ? "gateway" : "none",
    logPathId: h.logPath?.id,
  });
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
const OTEL_TRACE_ENV = `export OTEL_EXPORTER_OTLP_ENDPOINT="{url}/api/{org}"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic%20{token},stream-name=default"
export OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf"
export OTEL_SERVICE_NAME="my-app"
export OTEL_METRICS_EXPORTER=none OTEL_LOGS_EXPORTER=none`;

export const APP_TRACE_SNIPPETS: { id: string; label: string; icon: string; code: string }[] = [
  {
    id: "nodejs",
    label: "Node.js",
    icon: "images/ingestion/nodejs.svg",
    code: `npm install @opentelemetry/api @opentelemetry/auto-instrumentations-node
${OTEL_TRACE_ENV}
node --require @opentelemetry/auto-instrumentations-node/register app.js`,
  },
  {
    id: "python",
    label: "Python",
    icon: "images/ingestion/python.svg",
    code: `pip install opentelemetry-distro opentelemetry-exporter-otlp
opentelemetry-bootstrap -a install
${OTEL_TRACE_ENV}
opentelemetry-instrument python app.py`,
  },
  {
    id: "java",
    label: "Java",
    icon: "images/ingestion/java.svg",
    code: `curl -fsSLO https://github.com/open-telemetry/opentelemetry-java-instrumentation/releases/latest/download/opentelemetry-javaagent.jar
${OTEL_TRACE_ENV}
java -javaagent:./opentelemetry-javaagent.jar -jar app.jar`,
  },
];

const metricsLink: RichCardStepLink = { id: "metrics", label: raw("Metrics"), to: "/metrics" };

export default function mongodbCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  const H = hostings(t);
  const mongoLogo = getImageURL("images/ingestion/mongodb.svg");
  const stepId = (h: MongoHosting, base: string) => tabStepId(h.id, base);
  const only = (h: MongoHosting) => [h.id];
  const stream = raw(MONGO_SLOW_OPS_STREAM);
  const membersInput = (h: MongoHosting): RichCardInput => ({
    id: h.members!.id,
    labelKey: "dbmSources.mongodb.membersLabel",
    default: h.members!.default,
    placeholder: raw(h.members!.default),
    helpKey: "dbmSources.mongodb.membersHelp",
  });

  const topologyStep = (h: MongoHosting): RichCardStep => ({
    id: stepId(h, "topology"),
    hostings: only(h),
    sectionKey: DBM_SECTION_PREPARE,
    titleKey: "dbmSources.mongodb.topologyTitle",
    descriptionKey: "dbmSources.mongodb.topologyDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    inputs: [membersInput(h)],
    variants: TOPOLOGIES.map((topo): RichCardStepVariantGroup => ({
      id: topo.id,
      labelKey: topo.labelKey,
      variants: shellVariants(h.shell, mongoLogo, mongoTopologyJs(topo.id)),
    })),
  });

  const prepareStep = (h: MongoHosting): RichCardStep => ({
    id: stepId(h, "prepare"),
    hostings: only(h),
    sectionKey: DBM_SECTION_PREPARE,
    titleKey: "dbmSources.mongodb.prepareTitle",
    descriptionKey: h.prepareDescKey,
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    inputs: [MONGO_USER_INPUT],
    // Atlas refuses createUser from a shell, so its only scriptable route is the Atlas CLI.
    variants: h.members
      ? shellVariants(h.shell, mongoLogo, MONGO_PREPARE_JS)
      : [
          {
            id: "atlas-cli",
            label: raw("Atlas CLI"),
            icon: mongoLogo,
            code: bash(
              `atlas dbusers create --username {user} --password '${PASSWORD_PLACEHOLDER}' --role clusterMonitor@admin
atlas projects apiKeys create --desc "OpenObserve collector" --role GROUP_READ_ONLY`,
            ),
          },
        ],
    note: h.members
      ? t("dbmSources.mongodb.prepareNote")
      : t("dbmSources.mongodb.prepareAtlasNote"),
  });

  const slowmsStep = (h: MongoHosting): RichCardStep => ({
    id: stepId(h, "slowms"),
    hostings: only(h),
    sectionKey: DBM_SECTION_PREPARE,
    titleKey: "dbmSources.mongodb.slowmsTitle",
    description: h.slowms?.description,
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    code: h.slowms?.code,
    variants: h.slowms?.variants,
  });

  const checkStep = (h: MongoHosting): RichCardStep => ({
    id: stepId(h, "check"),
    hostings: only(h),
    sectionKey: DBM_SECTION_PREPARE,
    titleKey: "dbmSources.mongodb.checkTitle",
    descriptionKey: h.logPath
      ? "dbmSources.mongodb.checkLogsDesc"
      : h.members
        ? "dbmSources.mongodb.checkDesc"
        : "dbmSources.mongodb.checkAtlasDesc",
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    variants: shellVariants(
      h.shell,
      mongoLogo,
      mongoCheckJs({ logRows: !!h.logPath, slowmsRow: !!h.slowms, membersId: h.members?.id }),
    ),
  });

  const quickInstallStep = (h: MongoHosting): RichCardStep => ({
    ...dbQuickInstallStep(t, subs, {
      db: "mongodb",
      hostInputId: h.hostId,
      hostDefault: h.hostDefault,
      hostLabelKey: h.hostLabelKey,
      defaultPort: DEFAULT_PORT,
      defaultUser: MONGO_USER_INPUT.default,
    }),
    id: stepId(h, "quick-install"),
    hostings: only(h),
    sectionKey: SECTION_COLLECTOR,
    descriptionKey: "dbmSources.mongodb.quickInstallDesc",
  });

  const installStep = (h: MongoHosting): RichCardStep =>
    manualOnly({
      ...collectorInstallStep(t, DBM_CONTRIB_VERSION, collectorPlace(h)),
      id: stepId(h, "install"),
      hostings: only(h),
      sectionKey: SECTION_COLLECTOR,
      descriptionKey: "dbmSources.pgCollectorInstallDesc",
    });

  const configureStep = (h: MongoHosting): RichCardStep => {
    const atlas = !h.members;
    const hostInput: RichCardInput = {
      id: h.hostId,
      labelKey: h.hostLabelKey,
      default: h.hostDefault,
      placeholder: raw(h.hostDefault),
      helpKey: h.hostHelpKey,
    };
    return {
      id: stepId(h, "configure"),
      hostings: only(h),
      sectionKey: SECTION_COLLECTOR,
      mode: "manual",
      titleKey: "ingestion.setupCard.configureCollectorTitle",
      description: atlas
        ? t("dbmSources.mongodb.configureAtlasDesc")
        : h.logPath
          ? t("dbmSources.mongodb.configureLogDesc", { stream })
          : t("dbmSources.mongodb.configureDesc"),
      chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
      required: true,
      completeOn: "copy",
      variantGroup: "os",
      variantToggle: false,
      inputs: atlas ? [hostInput, ATLAS_PROJECT_INPUT] : [hostInput],
      variants: withLogPathInputs(
        writeConfigVariants(
          mongoCollectorConfig({
            hostId: h.hostId,
            membersId: h.members?.id,
            atlasProjectId: atlas ? ATLAS_PROJECT_INPUT.id : undefined,
            logPathId: h.logPath?.id,
          }),
          subs,
          collectorPlace(h),
        ),
        {
          logPath: h.logPath,
          labelKey: "dbmSources.mongodb.logPathLabel",
          windows:
            h.id === "self-hosted"
              ? {
                  id: "winMongoLogpath",
                  default: MONGO_WIN_LOG_PATH,
                  helpKey: "dbmSources.mongodb.winLogPathHelp",
                }
              : undefined,
        },
      ),
      note: atlas
        ? t("dbmSources.mongodb.configureAtlasNote")
        : t("dbmSources.mongodb.configureMembersNote"),
    };
  };

  const runStep = (h: MongoHosting): RichCardStep => ({
    id: stepId(h, "run"),
    hostings: only(h),
    sectionKey: SECTION_COLLECTOR,
    mode: "manual",
    titleKey: "ingestion.setupCard.runCollectorTitle",
    descriptionKey: h.members ? "dbmSources.mongodb.runDesc" : "dbmSources.mongodb.runAtlasDesc",
    chip: { kind: "run", labelKey: "ingestion.setupCard.chipRun" },
    completeOn: "copy",
    variantGroup: "os",
    variantToggle: false,
    variants: runVariants(h),
  });

  // Linux only has a unit to show; other machines read the description and get no code block.
  const runServiceStep = (h: MongoHosting): RichCardStep => ({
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
    variants: systemdServiceVariants(
      systemdServiceScript({
        service: "otelcol-mongodb",
        description: "OpenTelemetry Collector for MongoDB monitoring",
        env: collectorEnv(h),
      }),
      collectorPlace(h),
    ),
  });

  const logTabs = H.filter((h) => h.logPath).map((h) => h.id);

  return {
    provider: {
      id: "mongoDB",
      name: raw("MongoDB"),
      tagline: t("dbmSources.mongodb.tagline"),
      logo: mongoLogo,
      tone: "#00ED64",
      metaBadges: [t("common.metrics"), t("common.logs"), t("common.traces")],
    },
    hostings: H.map((h) => h.tab),
    machines: collectorMachines(t),
    setupModes: DB_SETUP_MODES,
    steps: [
      ...H.map(prepareStep),
      ...H.filter((h) => h.members).map(topologyStep),
      ...H.filter((h) => h.slowms).map(slowmsStep),
      ...H.map(checkStep),
      ...H.filter((h) => h.auto).map(quickInstallStep),
      ...H.map(installStep),
      ...H.map(configureStep),
      ...H.map(runStep),
      ...H.map(runServiceStep),
      {
        id: "verify",
        sectionKey: SECTION_COLLECTOR,
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "ingestion.setupCard.verifyMongodbMetricsDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipMetrics" },
        completeOn: "detect",
        detectionAnchor: true,
        // Plain-English summary, NOT the receiver metric names, so these are translated.
        pills: [
          t("ingestion.setupCard.pillConnections"),
          t("ingestion.setupCard.pillOperations"),
          t("ingestion.setupCard.pillCacheHits"),
          t("ingestion.setupCard.pillCursors"),
          t("ingestion.setupCard.pillDocuments"),
        ],
        links: [metricsLink],
      },
      {
        id: "verify-slow-ops",
        hostings: logTabs,
        sectionKey: DBM_SECTION_VERIFY,
        titleKey: "dbmSources.mongodb.verifySlowOpsTitle",
        description: t("dbmSources.mongodb.verifySlowOpsDesc", { stream }),
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipLogs" },
        completeOn: "copy",
        notProvenByDetect: true,
        links: [{ id: "logs", label: raw("Logs"), to: "/logs" }],
      },
      {
        id: "app-queries",
        sectionKey: DBM_SECTION_VERIFY,
        titleKey: "dbmSources.mongodb.appQueriesTitle",
        descriptionKey: "dbmSources.mongodb.appQueriesDesc",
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
          note: s.id === "nodejs" ? t("dbmSources.mongodb.appQueriesNodeNote") : undefined,
        })),
        links: [
          { id: "databases", label: raw("Databases"), to: "/infra/databases" },
          { id: "traces", label: raw("Traces"), to: "/traces" },
        ],
      },
    ],
    detect: { streamType: "metrics", match: "keyword", streamName: "mongodb", filter: "" },
    extras: { uninstall: dbUninstallExtra() },
    docUrl: "https://openobserve.ai/blog/monitor-mongodb-metrics-otel",
  };
}
