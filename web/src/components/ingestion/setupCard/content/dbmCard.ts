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

// Engine-agnostic building blocks of a hosting-aware Database Monitoring card:
// the hosting descriptor, the collector machines, coverage chips, sections,
// the SQL runner variants, collector run commands and the verify links.

import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";

import type {
  RichCardCode,
  RichCardHosting,
  RichCardHostingCoverage,
  RichCardInput,
  RichCardMachine,
  RichCardStepLink,
  RichCardStepVariant,
} from "../types";
import {
  type CollectorPlace,
  type CollectorVariantOptions,
  collectorInstallStep,
  collectorRunVariants,
  contribImage,
} from "./otelShared";
import { DBM_CONTRIB_VERSION } from "./dbmShared";

/** A bash code block. */
export const bash = (lines: string): RichCardCode => ({ lang: "bash", raw: lines });

/** The shell a hosting reaches its database client through; the role step and the self-check both run in it. */
export interface DbShell {
  id: string;
  label: I18nText;
  icon: string;
  /** The client invocation up to (not including) the statement, with `{input}` placeholders. */
  connect: string;
  inputs?: RichCardInput[];
  note?: I18nText;
}

/** Where a hosting's endpoint is typed: one card input per tab, so each keeps its own value and example. */
export interface DbEndpoint {
  hostId: string;
  hostDefault: string;
  hostLabelKey: I18nKey;
  hostHelpKey?: I18nKey;
}

/** The engine-agnostic half of one hosting tab; an engine card extends it with its own SQL and parameters. */
export interface DbHosting<Id extends string = string> extends DbEndpoint {
  id: Id;
  tab: RichCardHosting;
  /** Present only where a collector can read the server log; its id is per tab for the same reason as hostId. */
  logPath?: { id: string; default: string; helpKey: I18nKey };
  /** The one-command installer runs on a host; a cluster has none to run it on. */
  auto: boolean;
  collectorFirst?: CollectorPlace;
  shell: DbShell;
}

/** Host and port inputs for a hosting's endpoint, in that order. */
export const endpointInputs = (conn: DbEndpoint, defaultPort: string): RichCardInput[] => [
  {
    id: conn.hostId,
    labelKey: conn.hostLabelKey,
    default: conn.hostDefault,
    placeholder: raw(conn.hostDefault),
    helpKey: conn.hostHelpKey,
  },
  {
    id: "port",
    labelKey: "ingestion.setupCard.portLabel",
    default: defaultPort,
    placeholder: raw(defaultPort),
    width: "sm",
  },
];

/** The admin login a managed tab connects as, once, to create the monitoring user. */
export const adminUserInput = (opts: {
  default: string;
  labelKey: I18nKey;
  helpKey?: I18nKey;
}): RichCardInput => ({
  id: "adminUser",
  labelKey: opts.labelKey,
  default: opts.default,
  placeholder: raw(opts.default),
  helpKey: opts.helpKey,
  width: "sm",
});

/** The "SQL client (GUI)" variant: the statement alone, for any client the user already has open. */
export const sqlClientVariant = (icon: string, sql: string, lang = "sql"): RichCardStepVariant => ({
  id: "sql-client",
  labelKey: "ingestion.setupCard.sqlClientGuiVariant",
  icon,
  code: { lang, raw: sql },
});

/** One statement passed on the command line, e.g. `psql … -c "…"`. */
export const inlineSqlCommand = (connect: string, sql: string, flag = "-c") =>
  `${connect} ${flag} "${sql}"`;

// Clients that show only the last result of an inline batch print every result set from stdin.
/** Several statements streamed on stdin through a quoted heredoc. */
export const heredocSqlScript = (connect: string, sql: string, marker = "SQL") =>
  `${connect} <<'${marker}'
${sql}
${marker}`;

/** The two ways in on every step that runs SQL: the hosting's shell, or any SQL client. */
export const shellSqlVariants = (
  shell: DbShell,
  clientIcon: string,
  code: string,
  render: (connect: string, sql: string) => string,
  clientLang = "sql",
): RichCardStepVariant[] => [
  {
    id: shell.id,
    label: shell.label,
    icon: shell.icon,
    inputs: shell.inputs,
    code: bash(render(shell.connect, code)),
    note: shell.note,
  },
  sqlClientVariant(clientIcon, code, clientLang),
];

/** Step ids stay bare on the first tab, which is what existing specs and deep links name. */
export const tabStepId = (tabId: string, base: string, firstTabId = "self-hosted") =>
  tabId === firstTabId ? base : `${base}-${tabId}`;

/** The collector-place options every DBM step passes to the shared collector variants. */
export const collectorPlace = (h: Pick<DbHosting, "collectorFirst">): CollectorVariantOptions => ({
  containers: true,
  first: h.collectorFirst,
});

// install.sh is a systemd/launchd script, so the one-command path exists only on Linux and macOS.
export const MANUAL_ONLY_MACHINES: ReadonlySet<string> = new Set([
  "windows-amd64",
  "docker",
  "kubernetes",
]);
export const HOST_MACHINES = [
  "linux-amd64",
  "linux-arm64",
  "darwin-arm64",
  "darwin-amd64",
  "windows-amd64",
];
// A database outside a cluster is not watched from one; a cluster is watched from inside it or a VM.
export const SELF_HOSTED_MACHINES = [...HOST_MACHINES, "docker"];
export const DOCKER_MACHINES = ["docker", ...HOST_MACHINES];
export const KUBERNETES_MACHINES = ["kubernetes", "linux-amd64", "linux-arm64"];

/** The picker's ids ARE the "os" variant ids, taken from the install step so the two can never drift. */
export const collectorMachines = (t: TranslateFn): RichCardMachine[] =>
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

// Section labels: the collector and any provider-side pipeline are different mechanisms and must read as such.
export const DBM_SECTION_PREPARE = "dbmSources.pgSectionPrepare" as const;
export const DBM_SECTION_COLLECTOR = "dbmSources.pgSectionCollector" as const;
export const DBM_SECTION_VERIFY = "dbmSources.pgSectionVerify" as const;

/** One signal a coverage chip reports on. */
export interface DbmSignal {
  id: string;
  labelKey: I18nKey;
}

/** Signals in the order the pages appear: the network ones first, then the three that need the server log. */
export const DBM_COVERAGE_SIGNALS: DbmSignal[] = [
  { id: "metrics", labelKey: "dbmSources.pgCoverageMetrics" },
  { id: "activity", labelKey: "dbmSources.pgCoverageActivity" },
  { id: "top-queries", labelKey: "dbmSources.pgCoverageTopQueries" },
  { id: "blocked-queries", labelKey: "dbmSources.pgCoverageBlockedQueries" },
  { id: "table-health", labelKey: "dbmSources.pgCoverageTableHealth" },
  { id: "deadlocks", labelKey: "dbmSources.pgCoverageDeadlocks" },
  { id: "slow-statements", labelKey: "dbmSources.pgCoverageSlowStatements" },
  { id: "executed-plans", labelKey: "dbmSources.pgCoverageExecutedPlans" },
];
export const DBM_LOG_SIGNALS: ReadonlySet<string> = new Set([
  "deadlocks",
  "slow-statements",
  "executed-plans",
]);

/** A coverage chip row from a signal list and a per-signal state. */
export const coverageChips = (
  signals: DbmSignal[],
  stateOf: (id: string) => Omit<RichCardHostingCoverage, "id" | "labelKey" | "label">,
): RichCardHostingCoverage[] =>
  signals.map(({ id, labelKey }) => ({ id, labelKey, ...stateOf(id) }));

/** Where the log-fed signals come from on a hosting: its log file, nowhere, or an opt-in pipeline. */
export type DbmCoverageKind = "log" | "k8s" | "managed" | "azure";

/** The standard DBM coverage row: only the log-fed signals differ by hosting, and only their reason does. */
export const dbmCoverage = (
  t: TranslateFn,
  kind: DbmCoverageKind,
  provider?: I18nText,
): RichCardHostingCoverage[] =>
  coverageChips(DBM_COVERAGE_SIGNALS, (id) => {
    if (!DBM_LOG_SIGNALS.has(id) || kind === "log") return { state: "yes" };
    if (kind === "k8s") return { state: "no", whyKey: "dbmSources.pgCoverageWhyK8s" };
    if (kind === "azure") return { state: "optional", whyKey: "dbmSources.pgCoverageWhyAzure" };
    return {
      state: "no",
      why: t(
        id === "executed-plans"
          ? "dbmSources.pgCoverageWhyManagedPlans"
          : "dbmSources.pgCoverageWhyManaged",
        { provider },
      ),
    };
  });

type CoverageState = Omit<RichCardHostingCoverage, "id" | "labelKey" | "label">;

/** What a card without hosting tabs collects for an engine that has no `_o2_dbm_server` recipe. */
export interface DbCardCoverage {
  engine: I18nText;
  metrics: CoverageState;
  /** Only for a card that ships a log pipeline. */
  logs?: CoverageState & { labelKey: I18nKey };
  /** Whether the backend has a client-span query dialect for this engine. */
  appQueries: boolean;
}

const DB_SERVER_SIGNALS: DbmSignal[] = [
  { id: "activity", labelKey: "dbmSources.pgCoverageActivity" },
  { id: "top-queries", labelKey: "dbmSources.pgCoverageTopQueries" },
  { id: "blocked-queries", labelKey: "dbmSources.pgCoverageBlockedQueries" },
  { id: "deadlocks", labelKey: "dbmSources.pgCoverageDeadlocks" },
  { id: "table-health", labelKey: "dbmSources.pgCoverageTableHealth" },
];

/** The card-level row: metrics, an optional logs chip, app queries, then every server-side signal as not collected. */
export const dbCardCoverage = (t: TranslateFn, c: DbCardCoverage): RichCardHostingCoverage[] => {
  const { engine } = c;
  return [
    { id: "metrics", labelKey: "dbmSources.pgCoverageMetrics", ...c.metrics },
    ...(c.logs ? [{ id: "logs", ...c.logs }] : []),
    {
      id: "app-queries",
      labelKey: "dbmSources.dbCoverage.appQueries",
      ...(c.appQueries
        ? { state: "yes" as const, why: t("dbmSources.dbCoverage.whyAppQueries", { engine }) }
        : { state: "no" as const, why: t("dbmSources.dbCoverage.whyNoAppQueries", { engine }) }),
    },
    ...coverageChips(DB_SERVER_SIGNALS, () => ({
      state: "no",
      why: t("dbmSources.dbCoverage.whyNoServer", { engine }),
    })),
  ];
};

/** How a collector in Docker reaches the database: host networking for a loopback DB, the gateway alias for a published port. */
export type CollectorNetwork = "host" | "gateway" | "none";

/** Run commands per collector place, with the credentials passed as env vars and the log directory mounted where needed. */
export function collectorRunCommands(opts: {
  collectorName: string;
  namespace: string;
  /** Env var name → value, e.g. [["PGUSER", "{user}"]]; values are single-quoted. */
  env: [string, string][];
  network: CollectorNetwork;
  /** The log-path input id whose directory the Docker collector must read. */
  logPathId?: string;
  /** Input id of a user-defined Docker network to join, replacing `network`: a collector reaches other containers by name only on their network. */
  dockerNetworkInputId?: string;
  /** Input id whose value names the Docker container and the Kubernetes resources instead of `collectorName`. */
  collectorNameInputId?: string;
}): { unix: string; windows: string; docker: string; kubernetes: string } {
  const { namespace: ns, env } = opts;
  const name = opts.collectorNameInputId ? `{${opts.collectorNameInputId}}` : opts.collectorName;
  const image = contribImage(DBM_CONTRIB_VERSION);
  // The log directory is mounted at its own path so the glob in config.yaml resolves unchanged inside the container.
  const logMount = opts.logPathId
    ? ` \\\n  -v "$(dirname '{${opts.logPathId}}'):$(dirname '{${opts.logPathId}}'):ro"`
    : "";
  // A database on the host's loopback needs host networking (Linux only); a published container port is
  // reachable everywhere through host.docker.internal once the gateway alias exists.
  const network = opts.dockerNetworkInputId
    ? ` \\\n  --network {${opts.dockerNetworkInputId}}`
    : opts.network === "host"
      ? " \\\n  --network host"
      : opts.network === "gateway"
        ? " \\\n  --add-host=host.docker.internal:host-gateway"
        : "";
  const unixEnv = env.map(([k, v]) => `${k}='${v}'`).join(" ");
  const winEnv = env.map(([k, v]) => `$env:${k}='${v}'`).join("; ");
  const dockerEnv = env.map(([k, v]) => `-e ${k}='${v}'`).join(" ");
  const k8sEnv = env.map(([k, v]) => `--from-literal=${k}='${v}'`).join(" ");
  // Recreate: the closing rollout restart under RollingUpdate briefly runs two collectors and doubles DB connections.
  return {
    unix: `${unixEnv} otelcol-contrib --config ./config.yaml`,
    windows: `${winEnv}
.\\otelcol-contrib.exe --config .\\config.yaml`,
    docker: `docker run -d --name ${name} --restart unless-stopped${network} \\
  ${dockerEnv} \\
  -v "$PWD/config.yaml:/etc/otelcol-contrib/config.yaml:ro"${logMount} \\
  ${image}`,
    kubernetes: `kubectl -n ${ns} create secret generic ${name} \\
  ${k8sEnv} \\
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n ${ns} create configmap ${name} --from-file=config.yaml \\
  --dry-run=client -o yaml | kubectl apply -f -
kubectl -n ${ns} apply -f - <<'EOF'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: ${name}
spec:
  replicas: 1
  strategy:
    type: Recreate
  selector:
    matchLabels:
      app: ${name}
  template:
    metadata:
      labels:
        app: ${name}
    spec:
      containers:
        - name: otelcol
          image: ${image}
          args: ["--config=/etc/otelcol-contrib/config.yaml"]
          envFrom:
            - secretRef:
                name: ${name}
          volumeMounts:
            - name: config
              mountPath: /etc/otelcol-contrib
          resources:
            limits:
              memory: 1Gi
      volumes:
        - name: config
          configMap:
            name: ${name}
EOF
kubectl -n ${ns} rollout restart deployment/${name}`,
  };
}

export const COLLECTOR_NAME_INPUT_ID = "collectorName";

// A second collector on one Docker host or namespace fails with "name already in use" unless it gets its own name.
/** The editable container / Kubernetes resource name, defaulting to the card's fixed collector name. */
export const collectorNameInput = (defaultName: string): RichCardInput => ({
  id: COLLECTOR_NAME_INPUT_ID,
  labelKey: "dbmSources.collectorNameLabel",
  default: defaultName,
  placeholder: raw(defaultName),
  helpKey: "dbmSources.collectorNameHelp",
  sanitize: "slug",
});

/** Shows the collector-name input on the Docker and Kubernetes run variants, the only ones that render it. */
export const withCollectorNameInput = (
  variants: RichCardStepVariant[],
  defaultName: string,
): RichCardStepVariant[] =>
  variants.map((v) =>
    v.id === "docker" || v.id === "kubernetes"
      ? { ...v, inputs: [...(v.inputs ?? []), collectorNameInput(defaultName)] }
      : v,
  );

// The env file keeps the password out of the unit, which `systemctl cat` prints to anyone who can read units.
/** Install the collector as a systemd service that reads its credentials from a 600-mode env file. */
export const systemdServiceScript = (opts: {
  service: string;
  description: string;
  env: [string, string][];
}) => `sudo install -d -m 755 /etc/${opts.service} && sudo cp config.yaml /etc/${opts.service}/config.yaml
sudo install -m 600 /dev/stdin /etc/${opts.service}.env <<'ENV'
${opts.env.map(([k, v]) => `${k}=${v}`).join("\n")}
ENV
sudo tee /etc/systemd/system/${opts.service}.service >/dev/null <<'UNIT'
[Unit]
Description=${opts.description}
After=network-online.target

[Service]
EnvironmentFile=/etc/${opts.service}.env
ExecStart=/usr/local/bin/otelcol-contrib --config /etc/${opts.service}/config.yaml
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload && sudo systemctl enable --now ${opts.service}
systemctl status ${opts.service} --no-pager`;

/** Linux-only variants of the service script; other machines get no code block. */
export const systemdServiceVariants = (
  script: string,
  place: CollectorVariantOptions,
): RichCardStepVariant[] =>
  collectorRunVariants({ unix: script, windows: "", docker: "", kubernetes: "" }, place).filter(
    (v) => v.id.startsWith("linux-"),
  );

// The log path lives on the variant, because a Windows collector reads a Windows path and must not see the Linux field.
/** Puts the log-path input on each collector variant; with `windows`, the Windows variant reads its own path. */
export function withLogPathInputs(
  variants: RichCardStepVariant[],
  opts: {
    logPath?: DbHosting["logPath"];
    labelKey: I18nKey;
    windows?: { id: string; default: string; helpKey: I18nKey };
  },
): RichCardStepVariant[] {
  const { logPath, windows } = opts;
  if (!logPath) return variants;
  const logInput: RichCardInput = {
    id: logPath.id,
    labelKey: opts.labelKey,
    default: logPath.default,
    placeholder: raw(logPath.default),
    helpKey: logPath.helpKey,
  };
  const toWin = (text?: string) => text?.replaceAll(`{${logPath.id}}`, `{${windows?.id}}`);
  return variants.map((v) =>
    v.id === "windows-amd64" && windows
      ? {
          ...v,
          inputs: [
            {
              id: windows.id,
              labelKey: opts.labelKey,
              default: windows.default,
              placeholder: raw(windows.default),
              helpKey: windows.helpKey,
            },
          ],
          code: { ...v.code, raw: toWin(v.code.raw)!, masked: toWin(v.code.masked) },
        }
      : { ...v, inputs: [logInput] },
  );
}

/** Links to the Database Monitoring pages; Deadlocks only where a log can reach the backend. */
export const dbmPageLinks = (deadlocks: boolean): RichCardStepLink[] => [
  { id: "activity", label: raw("Activity"), to: "/infra/databases/activity" },
  { id: "queries", label: raw("Queries"), to: "/infra/databases/queries" },
  { id: "blocking", label: raw("Blocked queries"), to: "/infra/databases/blocking" },
  ...(deadlocks
    ? [{ id: "deadlocks", label: raw("Deadlocks"), to: "/infra/databases/deadlocks" }]
    : []),
  { id: "table-health", label: raw("Table health"), to: "/infra/databases/table-health" },
];
