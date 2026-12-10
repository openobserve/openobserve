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

import { raw, type TranslateFn } from "@/types/i18n";

import { maskSecret } from "@/composables/useCredentialSnippet";
import { getImageURL } from "@/utils/zincutils";
import type { CardSubstitutions, RichCardContent } from "../types";
import { applySubs, MASKED_TOKEN } from "../subs";
import { cicdTokenNote } from "./cicdShared";

const MASK_EDGE = 4;

const PIPELINE_LOGS_PROPERTIES = "otel.logs.exporter=otlp\notel.logs.mirror_to_disk=true";

// The Java SDK URL-decodes header values, so the whole value is percent-encoded.
function encodedBasic(token: string, masked: boolean): string {
  if (!masked) return encodeURIComponent(`Basic ${token}`);
  if (!token) return `Basic%20${MASKED_TOKEN}`;
  const m = maskSecret(token);
  if (token.length <= MASK_EDGE * 2) return `Basic%20${m}`;
  const head = encodeURIComponent(token.slice(0, MASK_EDGE));
  const tail = encodeURIComponent(token.slice(-MASK_EDGE));
  return `Basic%20${head}${m.slice(MASK_EDGE, m.length - MASK_EDGE)}${tail}`;
}

// Logs headers are always set: the SDK's logs exporter defaults to otlp, so Jenkins' own logs reach /v1/logs.
function configurationProperties(auth: string): string {
  return [
    "otel.exporter.otlp.protocol=http/protobuf",
    `otel.exporter.otlp.traces.headers=Authorization=${auth},stream-name=jenkins`,
    `otel.exporter.otlp.logs.headers=Authorization=${auth},stream-name=jenkins`,
    `otel.exporter.otlp.metrics.headers=Authorization=${auth}`,
    "otel.instrumentation.jenkins.web.enabled=false",
  ].join("\n");
}

function uiFields(auth: string): string {
  return `OTLP Endpoint: {url}/api/{org}
Authentication: No Authentication

Advanced > Service name: jenkins
Advanced > Configuration properties:
${configurationProperties(auth)}`;
}

function jcasc(auth: string): string {
  return `unclassified:
  openTelemetry:
    endpoint: "{url}/api/{org}"
    authentication: "noAuthentication"
    serviceName: "jenkins"
    configurationProperties: |-
      ${configurationProperties(auth).replaceAll("\n", "\n      ")}`;
}

export default function jenkinsCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  const code = (template: (auth: string) => string, lang: string) => ({
    lang,
    raw: applySubs(template(encodedBasic(subs.token, false)), subs),
    masked: applySubs(template(encodedBasic(subs.token, true)), subs),
  });
  return {
    provider: {
      id: "jenkins",
      name: raw("Jenkins"),
      tagline: t("cicdSources.jenkins.tagline"),
      logo: getImageURL("images/ingestion/jenkins.svg"),
      tone: "#D24939",
      metaBadges: [t("common.traces"), t("common.metrics"), t("common.logs")],
    },
    steps: [
      {
        id: "install",
        titleKey: "cicdSources.jenkins.installTitle",
        descriptionKey: "cicdSources.jenkins.installDesc",
        chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
        required: true,
        completeOn: "copy",
        code: { lang: "text", raw: "OpenTelemetry" },
        note: cicdTokenNote(t, subs),
      },
      {
        id: "configure",
        titleKey: "cicdSources.jenkins.configureTitle",
        descriptionKey: "cicdSources.jenkins.configureDesc",
        chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
        required: true,
        completeOn: "copy",
        variants: [
          { id: "ui", label: raw("Jenkins UI"), code: code(uiFields, "text") },
          { id: "jcasc", label: raw("Configuration as Code"), code: code(jcasc, "yaml") },
        ],
        note: t("cicdSources.jenkins.configureNote"),
      },
      {
        id: "logs",
        titleKey: "cicdSources.jenkins.logsTitle",
        descriptionKey: "cicdSources.jenkins.logsDesc",
        chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
        completeOn: "copy",
        code: { lang: "text", raw: PIPELINE_LOGS_PROPERTIES },
        note: t("cicdSources.jenkins.logsNote"),
        collapsed: true,
        notProvenByDetect: true,
      },
      {
        id: "verify",
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "cicdSources.jenkins.verifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipTraces" },
        completeOn: "detect",
        detectionAnchor: true,
      },
    ],
    detect: { streamType: "traces", streamName: "jenkins", filter: "trace_id IS NOT NULL" },
    extras: {
      troubleshooting: [
        {
          q: t("cicdSources.jenkins.troubleTracesQ"),
          a: t("cicdSources.jenkins.troubleTracesA"),
        },
        {
          q: t("cicdSources.jenkins.troubleAuthQ"),
          a: t("cicdSources.jenkins.troubleAuthA"),
        },
        {
          q: t("cicdSources.jenkins.troubleConsoleQ"),
          a: t("cicdSources.jenkins.troubleConsoleA"),
        },
      ],
    },
    docUrl: "https://openobserve.ai/docs/integration/devops/jenkins/",
  };
}
