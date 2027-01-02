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

import type { I18nKey, TranslateFn } from "@/types/i18n";
import type { CreationActionId } from "./creationActions";
import type { PalettePage } from "./palettePages";

/** Words people type for a page that its label does not carry, kept apart from the rows' own data. */
export interface Intent {
  keywords?: string[];
  /** A query that equals one of these lists the row with every other row of the topic. */
  topics?: string[];
  /** Title of the page the row belongs to, shown beside it when it is found through a topic. */
  via?: I18nKey;
}

const MCP: Intent = { topics: ["mcp"], via: "iam.mcpServerLabel" };

/** Intent per palette page id: a table row, a rail row or an ingestion row. */
export const PAGE_INTENT: Record<string, Intent> = {
  "mcpServer:": {
    topics: ["mcp"],
    keywords: ["model context protocol", "ai agent", "coding agent"],
  },
  "mcpServer:connected": MCP,
  "mcpServer:policy": MCP,
  "recommendedMcp:": { topics: ["mcp"] },
  "aiToolsets:": { keywords: ["mcp", "tools", "skills", "agent tools"] },
  "aiLLMInsights:": { keywords: ["llm", "llm insights"], topics: ["llm"] },
  "aiBudgets:": { keywords: ["budget", "budgets", "spend"], topics: ["cost"] },
  "aiUsers:": { topics: ["cost"] },
  "securityOverview:": { keywords: ["siem", "soc", "posture"] },
  "securityEvents:": { keywords: ["ocsf", "hunt", "threat hunting"] },
  "securityDetections:": { keywords: ["sigma", "detection rules"] },
  "securityAlerts:": { keywords: ["findings"] },
  "securityCases:": { keywords: ["investigation", "triage"] },
  "securityEntities:": { keywords: ["ip addresses"] },
  "securityVulnerabilities:": {
    keywords: ["vulnerabilities", "cve", "trivy", "container images", "image scan"],
  },
  "securityIntel:": { keywords: ["ioc", "indicators of compromise", "threat feeds"] },
  "securityUEBA:": { keywords: ["user behavior", "anomaly", "insider"] },
  "securityMitre:": { keywords: ["attack", "tactics", "techniques", "att&ck"] },
  "securityContent:": { keywords: ["sigma rules", "rule library", "log sources"] },
  "securitySources:": { keywords: ["data sources", "ingest", "log sources"] },
  "serviceAccounts:": {
    keywords: ["api key", "api keys", "token", "tokens", "credentials", "bot"],
  },
  "ingestionTokens:": {
    keywords: [
      "api key",
      "api keys",
      "token",
      "passcode",
      "credentials",
      "ingest key",
      "send data",
    ],
  },
  "invitations:": {
    keywords: ["invite", "invites", "teammate", "teammates", "colleague", "member", "add user"],
  },
  "iam:": { keywords: ["user", "users", "people", "members", "accounts"] },
  "roles:": { keywords: ["rbac", "permission", "permissions", "access control", "privilege"] },
  "groups:": { keywords: ["team", "teams"] },
  "quota:": { keywords: ["rate limit", "ratelimit", "limit", "limits", "throttle"] },
  "organizations:": { keywords: ["tenant", "tenants", "workspace", "org"] },
  "domainManagement:": {
    keywords: ["saml", "oidc", "single sign on", "sign in", "login", "identity provider", "idp"],
  },
  "orgDomainMapping:": { keywords: ["email domain", "sso"] },
  "passwordPolicy:": { keywords: ["password", "complexity", "expiry"] },
  "cipherKeys:": { keywords: ["encryption", "kms", "crypto"] },
  "secrets:": { keywords: ["vault", "secret", "external vault"] },
  "regexPatterns:": {
    keywords: ["pii", "redact", "redaction", "mask", "sensitive", "anonymize", "gdpr", "scrub"],
  },
  "announcementBanners:": { keywords: ["banner", "notice", "maintenance notice"] },
  "license:": { keywords: ["subscription", "entitlement"] },
  "storageSettings:": { keywords: ["bucket", "s3", "object storage", "byob", "blob"] },
  "query_management:": { keywords: ["running queries", "cancel query", "kill query"] },
  "nodes:": { keywords: ["cluster", "querier", "ingester", "compactor", "router"] },
  "slack:": { keywords: ["slack app", "chat", "bot"] },
  "telephonySettings:": { keywords: ["twilio", "sms", "phone"] },
  "general:": {
    keywords: [
      "scrape interval",
      "metrics collection",
      "max series",
      "query defaults",
      "accent color",
      "theme",
      "dark mode",
      "light mode",
    ],
  },
  "organizationSettings:": {
    keywords: ["trace id", "span id", "usage stream", "data handling"],
  },
  "pipelineDestinations:": { keywords: ["remote destination", "sink", "output format"] },
  "supportSessions:": {
    keywords: ["root access", "troubleshooting", "support request", "request support"],
  },
  "correlationSettings:": {
    keywords: ["service identity", "service discovery", "workload", "service names"],
  },
  "syntheticsLocations:": {
    keywords: ["probe location", "public location", "import locations", "export locations"],
  },
  "aiMemory:": { keywords: ["org memory", "memories", "pending changes", "notes"] },
  "userManagement:": { keywords: ["sso blocklist", "block state", "unblock"] },
  "orgnizationManagement:": {
    keywords: ["extend trial", "contract", "usage limits", "ai credits", "enable storage"],
  },
  "syntheticsTokens:": {
    keywords: ["private agent", "o2syn", "agent token", "install command", "rotate default"],
  },
  "enterpriseFeatures:": { keywords: ["paid features", "locked features", "premium", "unlock"] },
  "searchHistory:": {
    keywords: ["query history", "past queries", "recent searches", "searches"],
  },
  "logstreams:": {
    keywords: ["retention", "ttl", "schema", "fields", "partition", "data retention", "fts"],
  },
  "alertList:": { keywords: ["alarm", "alarms", "monitor", "monitors", "rule", "rules"] },
  "alertDestinations:": { keywords: ["webhook", "channels", "notify", "receivers"] },
  "alertTemplates:": { keywords: ["message format", "notification template", "payload"] },
  "sloList:": { keywords: ["error budget", "sli", "objective", "burn rate"] },
  "incidentList:": { keywords: ["outage", "incidents", "postmortem"] },
  "downtimes:": { keywords: ["mute", "silence", "maintenance", "maintenance window", "snooze"] },
  "onCallPolicies:": { keywords: ["escalation", "oncall", "on call", "pager", "rotation"] },
  "onCallResponses:": { keywords: ["oncall", "on call", "pager", "escalation"] },
  "synthetics:": { keywords: ["uptime", "ping", "probe", "availability", "http check"] },
  "traces:": { keywords: ["latency", "apm", "tracing", "distributed tracing"] },
  "metrics:": { keywords: ["promql", "prometheus", "time series", "timeseries"] },
  "logs:": { keywords: ["search", "query", "explore", "log search"] },
  "pipelines:": { keywords: ["etl", "transform", "routing", "enrichment"] },
  "functionList:": { keywords: ["vrl", "transform", "javascript", "script"] },
  "dashboards:": { keywords: ["charts", "graphs", "panels", "visualize"] },
  "reports:": { keywords: ["pdf", "scheduled report", "email report"] },
  "frontendMonitoring:": { keywords: ["frontend", "browser", "web vitals", "session replay"] },
  "billings:": { keywords: ["invoice", "invoices", "payment", "pricing", "plan", "cost"] },
  "plans:": { keywords: ["upgrade", "pricing", "subscription"] },
  "invoice_history:": { topics: ["invoices"] },
  "ingestion:": { keywords: ["send data", "onboard", "onboarding", "integrate", "collector"] },
  "fleet:": { keywords: ["agents", "collectors", "install agent"] },
  "infraKubernetes:": {
    topics: ["kubernetes", "k8s"],
    keywords: ["k8s", "kube", "cluster", "containers"],
  },
  "infraHosts:": { keywords: ["servers", "vm", "machines", "cpu"] },
  "about:": { keywords: ["version", "build", "release", "info"] },
};

/** Intent per create action, so `new` and its synonyms reach the noun people type. */
export const CREATE_INTENT: Partial<Record<CreationActionId, string[]>> = {
  dashboard: ["chart", "charts", "graph", "panel"],
  alert: ["alarm", "monitor", "rule", "notify"],
  "alert:scheduled": ["alarm", "monitor", "rule"],
  "alert:realtime": ["alarm", "monitor", "rule"],
  "alert:anomaly": ["ml", "baseline"],
  "alert:destination": ["slack", "pagerduty", "webhook", "notify", "channel"],
  "alert:template": ["message format", "payload"],
  function: ["vrl", "transform", "script"],
  pipeline: ["etl", "route", "transform", "enrichment"],
  downtime: ["mute", "silence", "maintenance", "snooze"],
  slo: ["sli", "error budget", "objective"],
  report: ["pdf", "email report", "schedule"],
  enrichment: ["lookup", "csv", "reference data"],
  "cipher-key": ["encryption", "kms"],
  "oncall-team": ["pager", "oncall", "rotation", "escalation"],
  "llm-provider": ["openai", "anthropic", "model", "ollama"],
  "pipeline:destination": ["sink", "export", "forward", "remote"],
  role: ["permission", "rbac", "access control"],
  banner: ["announcement", "notice"],
  "ai-toolset": ["mcp", "skill", "tool", "integration", "model context protocol"],
  "alert:composite": ["correlate", "combine", "multi condition"],
  stream: ["index", "schema", "dataset"],
  user: ["invite", "member", "teammate"],
  "service-account": ["bot", "api key", "machine"],
  group: ["team", "members"],
  "ingestion-token": ["api key", "passcode", "credential", "ingest"],
  "folder:dashboards": ["directory"],
  "folder:alerts": ["directory"],
  "folder:slo": ["directory", "service level objective"],
  "folder:reports": ["directory"],
  "folder:synthetics": ["directory"],
  "folder:downtimes": ["directory"],
  "folder:prompts": ["directory"],
  secret: ["credential", "api key", "vault", "env var"],
  "secret-backend": ["vault", "aws secrets manager", "gcp", "azure key vault", "kms"],
  "synthetics-token": ["agent token", "private agent"],
  "synthetics-location": ["probe", "region", "public location"],
  "synthetics-location:import": ["probe", "region"],
  "regex-pattern:import": ["redact", "pii", "pattern"],
  "domain:link": ["verify domain", "dns"],
  "domain:mapping": ["email domain", "role claim"],
  "domain:block-users": ["blocklist", "block email", "deny"],
  "slack-workspace": ["chat", "bot", "slack app"],
  "alert:destination:import": ["destination json", "restore"],
  "alert:template:import": ["template json"],
  experiment: ["ab test", "compare", "evaluation run"],
  "remote-task": ["agent task"],
  prompt: ["system prompt", "llm prompt"],
  "model-pricing": ["price", "cost per token", "llm cost"],
  "model-pricing:import": ["price", "cost per token"],
  funnel: ["conversion", "drop off"],
  "named-event": ["custom event", "track event"],
  "source-maps": ["sourcemap", "stack trace", "minified"],
  "autoresolve-saved": ["saved view", "saved autoresolve"],
  "fleet-config": ["agent config", "collector config", "yaml"],
  "synthetics-status-page": ["public page", "uptime page", "incident page"],
  "synthetics-variable": ["secret", "credential"],
  dataset: ["csv", "test set", "golden set"],
  "dataset:import": ["csv", "upload", "test set"],
  "annotation-queue": ["human review"],
  "cost-alert": ["budget", "spend", "llm cost"],
  fleet: ["agents", "collectors"],
  "fleet-token": ["enroll", "install key", "agent token"],
  "fleet-collector": ["install agent", "enroll", "install command"],
  "fleet-config:import": ["upload yaml", "collector config", "agent config"],
  detection: ["sigma", "siem", "threat"],
  allowlist: ["allow list", "whitelist", "tuning", "exclude", "false positive"],
  intel: ["ioc", "indicator", "threat feed", "blocklist"],
  "intel:import": ["ioc", "csv", "indicator", "upload"],
  "intel:import-feed": ["ioc", "indicator", "threat feed"],
  "semantic-groups:import": ["field aliases", "alias json", "correlation"],
  "regex-pattern": ["redact", "mask", "pii", "sensitive"],
  "oncall-routing-rule": ["route", "assign", "signal"],
  "alert-source": ["webhook", "integration", "inbound"],
  organization: ["tenant", "workspace"],
};

/** Adds the curated words, topics and topic sub text to the rows that have them. */
export function applyIntent(pages: Map<string, PalettePage>, t: TranslateFn) {
  for (const [id, intent] of Object.entries(PAGE_INTENT)) {
    const page = pages.get(id);
    if (!page) continue;
    page.keywords = [...(page.keywords ?? []), ...(intent.keywords ?? [])];
    page.topics = [...(page.topics ?? []), ...(intent.topics ?? [])];
    if (intent.via) page.topicSub = String(t(intent.via));
  }
}
