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

import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";
import type { IntegrationPage } from "./palettePages";

type Category = "logs" | "metrics" | "traces" | "profiles";

const CATEGORY_KEYS: Record<Category, I18nKey> = {
  logs: "ingestion.logsLabel",
  metrics: "ingestion.metricsLabel",
  traces: "ingestion.tracesLabel",
  profiles: "ingestion.profilesLabel",
};

interface Entry {
  name: string;
  /** The i18n key of the label where the ingestion tab translates it. */
  label?: I18nKey;
  /** The brand name as the tab spells it, where the tab does not translate it. */
  brand?: string;
  keywords?: string[];
  /** Custom-ingestion tabs of the same name in several signals carry the signal in their label. */
  category?: Category;
  /** Names another page's label too, so the group that holds the page follows it. */
  suffix?: I18nKey;
  /** The signal tab that holds the page, which makes it match a typed `logs` or `metrics`. */
  tabOf?: Category;
}

/** Ingestion pages the search index leaves out; the route table spec keeps this list whole. */
const EXTRA_PAGES: Entry[] = [
  {
    name: "ingestLogs",
    suffix: "ingestion.customLabel",
    label: "ingestion.logsLabel",
    keywords: ["custom"],
  },
  {
    name: "ingestMetrics",
    suffix: "ingestion.customLabel",
    label: "ingestion.metricsLabel",
    keywords: ["custom"],
  },
  {
    name: "ingestTraces",
    suffix: "ingestion.customLabel",
    label: "ingestion.tracesLabel",
    keywords: ["custom"],
  },
  {
    name: "ingestProfiles",
    suffix: "ingestion.customLabel",
    label: "ingestion.profilesLabel",
    keywords: ["custom"],
  },
  { name: "curl", label: "ingestion.curl", keywords: ["http", "api"], tabOf: "logs" },
  { name: "filebeat", label: "ingestion.filebeat", tabOf: "logs" },
  { name: "fluentbit", label: "ingestion.fluentbit", tabOf: "logs" },
  { name: "fluentd", label: "ingestion.fluentd", tabOf: "logs" },
  { name: "vector", label: "ingestion.vector", tabOf: "logs" },
  { name: "kinesisfirehose", label: "ingestion.kinesisFirehose", keywords: ["aws"], tabOf: "logs" },
  { name: "gcpLogs", label: "ingestion.gcpLogs", keywords: ["pubsub", "google"], tabOf: "logs" },
  { name: "logstash", label: "ingestion.logstash", tabOf: "logs" },
  { name: "syslogNg", label: "ingestion.syslogNg", keywords: ["syslog"], tabOf: "logs" },
  { name: "splunkHec", label: "ingestion.splunkHecTab", keywords: ["splunk"], tabOf: "logs" },
  { name: "loongcollector", label: "ingestion.loongCollector", tabOf: "logs" },
  {
    name: "ingestLogsFromOtel",
    label: "ingestion.otelCollector",
    category: "logs",
    keywords: ["otel", "otlp", "opentelemetry"],
  },
  {
    name: "datadogAgentLogs",
    label: "ingestion.datadogAgentTab",
    category: "logs",
    keywords: ["datadog"],
  },
  { name: "prometheus", label: "ingestion.metrics.prometheus", tabOf: "metrics" },
  {
    name: "vmagent",
    label: "ingestion.metrics.vmagent",
    keywords: ["victoriametrics"],
    tabOf: "metrics",
  },
  { name: "nightingale", label: "ingestion.metrics.nightingale", tabOf: "metrics" },
  { name: "categraf", label: "ingestion.metrics.categraf", tabOf: "metrics" },
  { name: "telegraf", label: "ingestion.metrics.telegraf", tabOf: "metrics" },
  {
    name: "cloudwatchMetrics",
    label: "ingestion.metrics.awsCloudwatchMetrics",
    keywords: ["aws"],
    tabOf: "metrics",
  },
  {
    name: "otelCollector",
    label: "ingestion.metrics.otelCollector",
    category: "metrics",
    keywords: ["otel", "otlp", "opentelemetry"],
  },
  {
    name: "datadogAgentMetrics",
    label: "ingestion.datadogAgentTab",
    category: "metrics",
    keywords: ["datadog"],
  },
  {
    name: "tracesOTLP",
    label: "ingestion.openTelemetryTabLabel",
    keywords: ["otel", "otlp"],
    tabOf: "traces",
  },
  {
    name: "ingestTracesFromOtel",
    label: "ingestion.otelCollectorTabLabel",
    category: "traces",
    keywords: ["otel", "otlp", "opentelemetry"],
  },
  {
    name: "datadogAgentTraces",
    label: "ingestion.datadogAgentTab",
    category: "traces",
    keywords: ["datadog"],
  },
  {
    name: "profilesOtelCollector",
    label: "ingestion.otelCollectorTabLabel",
    category: "profiles",
    keywords: ["otel", "opentelemetry"],
  },
  { name: "recommendedMcp", label: "ingestion.mcp.shortName", keywords: ["mcp", "assistant"] },
  { name: "mariadb", label: "ingestion.mariadb", keywords: ["mysql"] },
  { name: "oracle", brand: "Oracle" },
  { name: "snowflake", brand: "Snowflake" },
  { name: "zookeeper", brand: "Zookeeper" },
  { name: "cassandra", brand: "Cassandra" },
  { name: "aerospike", brand: "Aerospike" },
  { name: "dynamodb", brand: "DynamoDB", keywords: ["aws"] },
  { name: "databricks", brand: "Databricks", suffix: "ingestion.databaseLabel" },
  { name: "falco", brand: "Falco" },
  { name: "osquery", brand: "Osquery" },
  { name: "jumpcloud", brand: "Jumpcloud" },
  { name: "google-workspace", brand: "Google Workspace", keywords: ["google"] },
  { name: "openvpn", label: "ingestion.openvpn", keywords: ["vpn"] },
  { name: "office365", brand: "Office365", keywords: ["microsoft"] },
  { name: "netflow", brand: "Netflow" },
  { name: "snmp", brand: "SNMP" },
  { name: "gnmi", brand: "gNMI" },
  { name: "redfish", brand: "Redfish" },
  { name: "nats", brand: "NATS" },
  { name: "dotnetlogs", label: "ingestion.dotnetlogs", keywords: ["dotnet", ".net"] },
  { name: "dotnettracing", label: "ingestion.dotnettracing", keywords: ["dotnet", ".net"] },
  { name: "airflow", brand: "Airflow" },
  { name: "cribl", brand: "Cribl" },
  { name: "vercel", brand: "Vercel" },
  { name: "heroku", brand: "Heroku" },
];

/** Routes that exist under /ingestion but that no tab links to, so the palette must not offer them. */
export const UNLINKED_INGESTION_ROUTES = ["apache", "couchdb", "airbyte", "saphana", "fastapi"];

export const EXTRA_INGESTION_NAMES = EXTRA_PAGES.map((entry) => entry.name);

function labelOf(entry: Entry, t: TranslateFn): I18nText {
  const text = entry.label ? t(entry.label) : raw(entry.brand ?? entry.name);
  const group = entry.suffix ?? (entry.category && CATEGORY_KEYS[entry.category]);
  return group ? raw(`${text} (${t(group)})`) : text;
}

export function extraIngestionPages(t: TranslateFn): IntegrationPage[] {
  return EXTRA_PAGES.map((entry) => {
    const signal = entry.category ?? entry.tabOf;
    return {
      name: entry.name,
      label: labelOf(entry, t),
      keywords: [...(entry.keywords ?? []), ...(signal ? [signal] : [])],
    };
  });
}
