// ─────────────────────────────────────────────────────────────────────────────
// APPROVED SERVICE GLYPH REGISTRY
//
// The non-Unicode half of the icon picker: FULL-COLOUR product marks for the
// services OpenObserve integrates with, so a folder icon matches the logo shown
// on the Ingestion pages. Same contract as lib/core/Icon/OIcon.icons.ts — every
// glyph is listed explicitly and resolved at BUILD TIME, so nothing is
// fetched from outside the app and it stays usable in air-gapped environments.
//
// TWO SOURCES, one map:
//   • `@iconify-json/logos` — the canonical colour brand set, compiled by
//     unplugin-icons into inline SVG components.
//   • `@/assets/images/ingestion/*` — the repo's own logos, used for the
//     services `logos` has no entry for (Fluentd, Telegraf, Databricks, IIS…).
//     These are the exact files the Ingestion pages render, so the picker and
//     the integrations list can never drift apart. Vite fingerprints them and
//     they resolve to a URL, hence the `string` half of the value union.
//
// Deliberately NOT the monochrome `simple-icons` set — these are meant to read
// as the real product logos, in colour.
//
// The list IS the bundle cost: unplugin-icons only emits what is imported, so
// adding all ~2,100 upstream logos would ship all ~2,100. Keep it curated.
//
// To add a glyph:
//   1. Prefer ~icons/logos/{name}; fall back to an asset under
//      @/assets/images/ingestion if the collection has no entry. Import a
//      `logos` icon in glyphRegistry.lazy.ts and use it as lazyGlyph("Name")
//   2. Add a `<ourShortName>: Value` pair to GLYPH_REGISTRY
//   3. Give it keywords in emojiCatalog.ts (one owner per keyword)
//
// The stored icon value is the KEY prefixed with `o2:` (e.g. "o2:redis"), which
// is what distinguishes a service glyph from a Unicode emoji in the same field.
// ─────────────────────────────────────────────────────────────────────────────

import type { Component } from "vue";
import type { LazyGlyphKey } from "./glyphRegistry.lazy";
import { lazyIcons } from "./lazyIcons";
import Redis from "~icons/logos/redis";

// ── Repo assets: services `logos` has no entry for ───────────────────────────
// These are the same files the Ingestion pages render.
import oracleUrl from "@/assets/images/ingestion/oracle.svg?no-inline";
import sqlserverUrl from "@/assets/images/ingestion/sqlserver.png?no-inline";
import zookeeperUrl from "@/assets/images/ingestion/zookeeper.png?no-inline";
import databricksUrl from "@/assets/images/ingestion/databricks.svg?no-inline";
import clickhouseUrl from "@/assets/images/ingestion/clickhouse.svg?no-inline";
import documentdbUrl from "@/assets/images/ingestion/documentdb.svg?no-inline";
import iisUrl from "@/assets/images/ingestion/microsoft-iis.svg?no-inline";
import airbyteUrl from "@/assets/images/ingestion/airbyte.svg?no-inline";
import fluentdUrl from "@/assets/images/ingestion/fluentd_icon.svg?no-inline";
import fluentbitUrl from "@/assets/images/ingestion/fluentbit_icon.png?no-inline";
import telegrafUrl from "@/assets/images/ingestion/telegraf.png?no-inline";
import falcoUrl from "@/assets/images/ingestion/falco.png?no-inline";
import jumpcloudUrl from "@/assets/images/ingestion/jumpcloud.svg?no-inline";
import openvpnUrl from "@/assets/images/ingestion/openvpn.png?no-inline";
import office365Url from "@/assets/images/ingestion/office-365.png?no-inline";
import criblUrl from "@/assets/images/ingestion/cribl.webp?no-inline";
import splunkUrl from "@/assets/images/ingestion/splunk.webp?no-inline";
import syslogUrl from "@/assets/images/ingestion/syslog.svg?no-inline";
import netflowUrl from "@/assets/images/ingestion/netflow.svg?no-inline";
import snmpUrl from "@/assets/images/ingestion/snmp.svg?no-inline";
import gnmiUrl from "@/assets/images/ingestion/gnmi.svg?no-inline";
import redfishUrl from "@/assets/images/ingestion/redfish.svg?no-inline";
import kinesisUrl from "@/assets/images/ingestion/kinesis_firehose.svg?no-inline";
import cloudwatchUrl from "@/assets/images/ingestion/cloud_watch.svg?no-inline";
import filebeatUrl from "@/assets/images/ingestion/filebeat.png?no-inline";
import loongcollectorUrl from "@/assets/images/ingestion/loongcollector.svg?no-inline";
import categrafUrl from "@/assets/images/ingestion/categraf.png?no-inline";
import nightingaleUrl from "@/assets/images/ingestion/nightingale.svg?no-inline";
import vmagentUrl from "@/assets/images/ingestion/vmagent.svg?no-inline";
import nvidiaUrl from "@/assets/images/ingestion/nvidia.svg?no-inline";
import vmwareUrl from "@/assets/images/ingestion/vmware.svg?no-inline";
import circleciUrl from "@/assets/images/ingestion/circleci.svg?no-inline";
import buildkiteUrl from "@/assets/images/ingestion/buildkite.svg?no-inline";
import azureDevopsUrl from "@/assets/images/ingestion/azure-devops.svg?no-inline";
import fluxUrl from "@/assets/images/ingestion/flux.svg?no-inline";
import tektonUrl from "@/assets/images/ingestion/tekton.svg?no-inline";

const lazyGlyph = lazyIcons<LazyGlyphKey>(() =>
  import("./glyphRegistry.lazy").then((m) => m.lazyGlyphs),
);
const ArgoGlyph = lazyGlyph("Argo");

/** Prefix marking a stored icon value as a registry glyph rather than an emoji. */
export const GLYPH_TOKEN_PREFIX = "o2:";

/** An inline SVG component, or a URL to an image asset. */
export type GlyphValue = Component | string;

export const GLYPH_REGISTRY = {
  // Databases & storage
  postgresql: lazyGlyph("Postgresql"),
  mysql: lazyGlyph("Mysql"),
  mariadb: lazyGlyph("MariaDb"),
  mongodb: lazyGlyph("Mongodb"),
  redis: Redis,
  oracle: oracleUrl,
  snowflake: lazyGlyph("Snowflake"),
  cassandra: lazyGlyph("Cassandra"),
  dynamodb: lazyGlyph("DynamoDb"),
  aerospike: lazyGlyph("Aerospike"),
  couchdb: lazyGlyph("CouchDb"),
  sqlite: lazyGlyph("Sqlite"),
  saphana: lazyGlyph("Sap"),
  sqlserver: sqlserverUrl,
  zookeeper: zookeeperUrl,
  databricks: databricksUrl,
  clickhouse: clickhouseUrl,
  documentdb: documentdbUrl,

  // Message queues & streaming
  kafka: lazyGlyph("Kafka"),
  rabbitmq: lazyGlyph("RabbitMq"),
  nats: lazyGlyph("Nats"),
  spark: lazyGlyph("Spark"),

  // Servers & networking
  nginx: lazyGlyph("Nginx"),
  apache: lazyGlyph("ApacheHttp"),
  cloudflare: lazyGlyph("Cloudflare"),
  iis: iisUrl,
  splunk: splunkUrl,
  syslog: syslogUrl,
  netflow: netflowUrl,
  snmp: snmpUrl,
  gnmi: gnmiUrl,
  redfish: redfishUrl,
  openvpn: openvpnUrl,

  // Orchestration & DevOps
  kubernetes: lazyGlyph("Kubernetes"),
  docker: lazyGlyph("Docker"),
  helm: lazyGlyph("Helm"),
  argo: ArgoGlyph,
  terraform: lazyGlyph("Terraform"),
  ansible: lazyGlyph("Ansible"),
  jenkins: lazyGlyph("Jenkins"),
  githubactions: lazyGlyph("GitHubActions"),
  circleci: circleciUrl,
  buildkite: buildkiteUrl,
  azuredevops: azureDevopsUrl,
  argocd: ArgoGlyph,
  argorollouts: ArgoGlyph,
  argoworkflows: ArgoGlyph,
  fluxcd: fluxUrl,
  tekton: tektonUrl,
  vercel: lazyGlyph("Vercel"),
  heroku: lazyGlyph("Heroku"),
  airflow: lazyGlyph("Airflow"),
  airbyte: airbyteUrl,
  vault: lazyGlyph("Vault"),
  consul: lazyGlyph("Consul"),
  linux: lazyGlyph("Linux"),

  // Cloud providers
  aws: lazyGlyph("Aws"),
  azure: lazyGlyph("Azure"),
  gcp: lazyGlyph("Gcp"),
  cloudwatch: cloudwatchUrl,
  kinesis: kinesisUrl,

  // Observability
  prometheus: lazyGlyph("Prometheus"),
  grafana: lazyGlyph("Grafana"),
  opentelemetry: lazyGlyph("OpenTelemetry"),
  elasticsearch: lazyGlyph("Elasticsearch"),
  logstash: lazyGlyph("Logstash"),
  kibana: lazyGlyph("Kibana"),
  opensearch: lazyGlyph("OpenSearch"),
  influxdb: lazyGlyph("InfluxDb"),
  vector: lazyGlyph("VectorDev"),
  datadog: lazyGlyph("Datadog"),
  sentry: lazyGlyph("Sentry"),
  fluentd: fluentdUrl,
  fluentbit: fluentbitUrl,
  telegraf: telegrafUrl,
  cribl: criblUrl,
  filebeat: filebeatUrl,
  loongcollector: loongcollectorUrl,
  categraf: categrafUrl,
  nightingale: nightingaleUrl,
  vmagent: vmagentUrl,
  nvidia: nvidiaUrl,
  vmware: vmwareUrl,

  // Languages & frameworks
  java: lazyGlyph("Java"),
  python: lazyGlyph("Python"),
  rust: lazyGlyph("Rust"),
  go: lazyGlyph("Go"),
  nodejs: lazyGlyph("NodeJs"),
  dotnet: lazyGlyph("DotNet"),
  fastapi: lazyGlyph("FastApi"),
  typescript: lazyGlyph("TypeScript"),
  react: lazyGlyph("React"),
  vue: lazyGlyph("VueJs"),
  graphql: lazyGlyph("GraphQl"),

  // Delivery, identity & process
  github: lazyGlyph("GitHub"),
  gitlab: lazyGlyph("GitLab"),
  jira: lazyGlyph("Jira"),
  slack: lazyGlyph("Slack"),
  pagerduty: lazyGlyph("PagerDuty"),
  opsgenie: lazyGlyph("Opsgenie"),
  okta: lazyGlyph("Okta"),
  osquery: lazyGlyph("OsQuery"),
  falco: falcoUrl,
  jumpcloud: jumpcloudUrl,
  googleworkspace: lazyGlyph("GoogleWorkspace"),
  office365: office365Url,

  // Operating systems & transports (linux sits under Orchestration above)
  macos: lazyGlyph("MacOs"),
  windows: lazyGlyph("Windows"),
  curl: lazyGlyph("Curl"),
} as const satisfies Record<string, GlyphValue>;

// ─────────────────────────────────────────────────────────────────────────────
// AI INTEGRATION LOGOS — from the AI Integrations pages' own assets
// (generated/<slug>/logo.*, synced from o2-datasource), so no extra bundle cost.
// Kept out of GLYPH_REGISTRY because that sync regenerates the slugs (named
// imports would break on a rename) and "databricks" exists in both spaces.
// ─────────────────────────────────────────────────────────────────────────────

/** Prefix distinguishing an AI-integration logo from a curated service glyph. */
export const AI_GLYPH_PREFIX = "o2:ai-";

// Only `logo.*` — the `logo_dark` variants are handled by --color-glyph-plate.
const aiLogoModules = import.meta.glob(
  "@/assets/ai-datasource-content/generated/*/logo.{svg,png,webp,jpg,jpeg}",
  { query: "?url", import: "default", eager: true },
) as Record<string, string>;

const AI_LOGO_URLS: Record<string, string> = {};
for (const [path, url] of Object.entries(aiLogoModules)) {
  // .../generated/<slug>/logo.svg -> the second-to-last segment is the slug.
  const slug = path.split("/").at(-2);
  if (slug) AI_LOGO_URLS[slug] = url;
}

/**
 * One entry per BRAND, not per SDK (anthropic-jsts folds into `anthropic`).
 * Measure new logos by hand — OGlyph.spec's wordmark guard reads a viewBox, so
 * it can't see these <img> glyphs; `restate` (3.25:1) was cut for smearing.
 */
export const AI_GLYPH_SLUGS = [
  "agno",
  "amazon-bedrock",
  "anannas",
  "anthropic",
  "autogen",
  "beeai",
  "byteplus",
  "cerebras",
  "claude-code",
  "codename-goose",
  "codex",
  "cognee",
  "cohere",
  "cometapi",
  "crewai",
  "cursor",
  "deepagents",
  "deepseek",
  "dspy",
  "exa",
  "firecrawl",
  "fireworks",
  "flowise",
  "gemini",
  "github-copilot",
  "google-adk",
  "gradio",
  "groq",
  "haystack",
  "huggingface",
  "instructor",
  "kong-gateway",
  "koog",
  "langchain",
  "langflow",
  "langgraph",
  "langserve",
  "librechat",
  "litellm",
  "livekit",
  "llamaindex",
  "lobechat",
  "mastra",
  "mcp-use",
  "microsoft-agent-framework",
  "milvus",
  "mirascope",
  "mistral",
  "mixpanel",
  "n8n",
  "novita",
  "ollama",
  "openai",
  "opencode",
  "openrouter",
  "openwebui",
  "parallel",
  "pipecat",
  "portkey",
  "posthog",
  "promptfoo",
  "pydantic-ai",
  "quarkus-langchain4j",
  "ragas",
  "semantic-kernel",
  "smolagents",
  "spring-ai",
  "strands-agents",
  "swiftide",
  "temporal",
  "together-ai",
  "trubrics",
  "vapi",
  "vercel-ai-sdk",
  "vllm",
  "voltagent",
  "xai-grok",
  "zapier",
] as const;

/** Build the stored token for an AI logo, e.g. "o2:ai-anthropic". */
export function aiGlyphToken(slug: (typeof AI_GLYPH_SLUGS)[number]): string {
  return `${AI_GLYPH_PREFIX}${slug}`;
}

/** True when the token names an AI-integration logo. */
export function isAiGlyphToken(token: string | null | undefined): boolean {
  return !!token?.startsWith(AI_GLYPH_PREFIX);
}

/** Closed union of registered glyph names — an unknown name is a type error. */
export type GlyphName = keyof typeof GLYPH_REGISTRY;

/** Build the stored token for a glyph, e.g. `glyphToken("redis") === "o2:redis"`. */
export function glyphToken(name: GlyphName): string {
  return `${GLYPH_TOKEN_PREFIX}${name}`;
}

/** The glyph for an icon token, or null when it isn't a known glyph. */
export function resolveGlyph(token: string | null | undefined): GlyphValue | null {
  // Checked before the curated set: "o2:ai-anthropic" also starts with "o2:",
  // and the two namespaces share slugs (databricks).
  if (isAiGlyphToken(token)) {
    return AI_LOGO_URLS[token!.slice(AI_GLYPH_PREFIX.length)] ?? null;
  }
  if (!token?.startsWith(GLYPH_TOKEN_PREFIX)) return null;
  const name = token.slice(GLYPH_TOKEN_PREFIX.length);
  return (GLYPH_REGISTRY as Record<string, GlyphValue>)[name] ?? null;
}

/** True when the token names a registry glyph (known or not) rather than an emoji. */
export function isGlyphToken(token: string | null | undefined): boolean {
  return !!token?.startsWith(GLYPH_TOKEN_PREFIX);
}

/** True when a resolved glyph is an image URL rather than an inline component. */
export function isImageGlyph(glyph: GlyphValue | null): glyph is string {
  return typeof glyph === "string";
}
