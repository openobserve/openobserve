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

/**
 * Centralised route-name → tab-value allow-lists.
 *
 * Usage:
 *   import { resolveTab } from "@/utils/routeTabMaps";
 *   const activeTab = ref(resolveTab("databases", routeName, "sqlserver"));
 *
 * Adding a new child route?  Add its entry to the relevant map here — one
 * place to update instead of hunting across multiple component files.
 */

/** Map keyed by the parent component / section name. */
const ROUTE_TAB_MAPS: Record<string, Record<string, string>> = {
  databases: {
    sqlserver: "sqlserver",
    postgres: "postgres",
    mongodb: "mongodb",
    documentdb: "documentdb",
    clickhouse: "clickhouse",
    redis: "redis",
    mysql: "mysql",
    oracle: "oracle",
    snowflake: "snowflake",
    zookeeper: "zookeeper",
    cassandra: "cassandra",
    aerospike: "aerospike",
    dynamodb: "dynamodb",
    databricks: "databricks",
  },

  devops: {
    jenkins: "jenkins",
    ansible: "ansible",
    terraform: "terraform",
    "github-actions": "github-actions",
    gitlab: "gitlab",
    circleci: "circleci",
    buildkite: "buildkite",
    "azure-devops": "azure-devops",
    argocd: "argocd",
    "argo-rollouts": "argo-rollouts",
    "argo-workflows": "argo-workflows",
    fluxcd: "fluxcd",
    tekton: "tekton",
  },

  languages: {
    python: "python",
    dotnettracing: "dotnettracing",
    dotnetlogs: "dotnetlogs",
    nodejs: "nodejs",
    go: "go",
  },

  "message-queues": {
    rabbitmq: "rabbitmq",
    kafka: "kafka",
    nats: "nats",
  },

  networking: {
    netflow: "netflow",
    snmp: "snmp",
    gnmi: "gnmi",
    redfish: "redfish",
  },

  others: {
    airflow: "airflow",
    cribl: "cribl",
    vercel: "vercel",
    heroku: "heroku",
  },

  recommended: {
    ingestFromKubernetes: "ingestFromKubernetes",
    ingestFromWindows: "ingestFromWindows",
    ingestFromLinux: "ingestFromLinux",
    ingestFromMacOS: "ingestFromMacOS",
    ingestFromGpu: "ingestFromGpu",
    ingestFromVmware: "ingestFromVmware",
    AWSConfig: "AWSConfig",
    GCPConfig: "GCPConfig",
    AzureConfig: "AzureConfig",
    ingestFromTraces: "ingestFromTraces",
    frontendMonitoring: "frontendMonitoring",
    recommendedMcp: "recommendedMcp",
  },

  security: {
    falco: "falco",
    osquery: "osquery",
    okta: "okta",
    jumpcloud: "jumpcloud",
    openvpn: "openvpn",
    office365: "office365",
    "google-workspace": "google-workspace",
  },

  servers: {
    nginx: "nginx",
    iis: "iis",
  },

  /** ingestion/metrics/Index.vue */
  ingestMetrics: {
    prometheus: "prometheus",
    vmagent: "vmagent",
    nightingale: "nightingale",
    categraf: "categraf",
    otelCollector: "otelCollector",
    telegraf: "telegraf",
    cloudwatchMetrics: "cloudwatchMetrics",
    datadogAgentMetrics: "datadogAgentMetrics",
  },

  /** ingestion/logs/Index.vue */
  ingestLogs: {
    curl: "curl",
    filebeat: "filebeat",
    fluentbit: "fluentbit",
    fluentd: "fluentd",
    vector: "vector",
    kinesisfirehose: "kinesisfirehose",
    gcpLogs: "gcpLogs",
    ingestLogsFromOtel: "ingestLogsFromOtel",
    logstash: "logstash",
    syslogNg: "syslogNg",
    splunkHec: "splunkHec",
    datadogAgentLogs: "datadogAgentLogs",
    loongcollector: "loongcollector",
  },

  /** ingestion/profiles/Index.vue */
  ingestProfiles: {
    profilesOtelCollector: "profilesOtelCollector",
  },

  /** enterprise/components/billings/Billing.vue */
  billings: {
    usage: "usage",
    plans: "plans",
    invoice_history: "invoice_history",
    billing_group: "billing_group",
  },

  /** views/IdentityAccessManagement.vue */
  iam: {
    users: "users",
    serviceAccounts: "serviceAccounts",
    groups: "groups",
    editGroup: "groups",
    roles: "roles",
    editRole: "roles",
    quota: "quota",
    organizations: "organizations",
    invitations: "invitations",
  },
};

/**
 * Resolve the active tab for a given section and current route name.
 *
 * @param section    - Key in ROUTE_TAB_MAPS (matches the parent route name).
 * @param routeName  - The current `router.currentRoute.value.name` value.
 * @param fallback   - Default tab to use when the route is not in the map.
 */
export function resolveTab(
  section: keyof typeof ROUTE_TAB_MAPS,
  routeName: string | null | undefined,
  fallback: string,
): string {
  const map = ROUTE_TAB_MAPS[section];
  return map && routeName && map[routeName] ? map[routeName] : fallback;
}

/** Expose the raw maps for consumers that need to iterate over valid tab names. */
export { ROUTE_TAB_MAPS };
