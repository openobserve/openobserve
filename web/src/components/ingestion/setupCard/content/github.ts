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
import { b64DecodeStandard } from "@/utils/formatters";
import { getImageURL } from "@/utils/zincutils";
import type { CardSubstitutions, RichCardContent, RichCardStep } from "../types";
import { applySubs, shellQuote } from "../subs";
import { collectorInstallStep } from "./otelShared";
import {
  cicdCollectorExporter,
  cicdCollectorRunStep,
  cicdWriteConfigVariants,
  cicdTokenNote,
} from "./cicdShared";

const COLLECTOR_PORT = 19418;

const WEBHOOK_RECEIVER = `    webhook:
      endpoint: 0.0.0.0:${COLLECTOR_PORT}
      path: /events
      health_path: /health
      secret: <WEBHOOK_SECRET>`;

// The receiver refuses to start without a scraper entry, even when it only serves traces.
export const TRACES_CONFIG_YAML = `receivers:
  github:
${WEBHOOK_RECEIVER}
    scrapers:
      scraper:
        github_org: placeholder

exporters:
${cicdCollectorExporter("github")}

service:
  pipelines:
    traces:
      receivers: [github]
      exporters: [otlphttp/openobserve]`;

// The metrics exporter sends no stream-name, so each vcs.* metric lands in its own stream.
export const METRICS_CONFIG_YAML = `extensions:
  bearertokenauth/github:
    token: <GITHUB_PAT>

receivers:
  github:
    collection_interval: 300s
${WEBHOOK_RECEIVER}
    scrapers:
      scraper:
        github_org: <GITHUB_ORG>
        auth:
          authenticator: bearertokenauth/github

exporters:
${cicdCollectorExporter("github")}
${cicdCollectorExporter(undefined, "otlphttp/openobserve-metrics")}

service:
  extensions: [bearertokenauth/github]
  pipelines:
    traces:
      receivers: [github]
      exporters: [otlphttp/openobserve]
    metrics:
      receivers: [github]
      exporters: [otlphttp/openobserve-metrics]`;

// The Action sends its username and key as Basic auth, so they are the two halves of {token}.
function actionCredentials(token: string): { username: string; key: string } {
  const decoded = b64DecodeStandard(token) ?? "";
  const colon = decoded.indexOf(":");
  return colon > 0
    ? { username: decoded.slice(0, colon), key: decoded.slice(colon + 1) }
    : { username: "<EMAIL>", key: "<KEY>" };
}

function actionSecretsCommand(username: string, key: string): string {
  return [
    `gh secret set OPENOBSERVE_USERNAME --body ${shellQuote(username)}`,
    `gh secret set OPENOBSERVE_KEY --body ${shellQuote(key)}`,
  ].join("\n");
}

function actionWorkflow(subs: CardSubstitutions): string {
  return applySubs(
    `jobs:
  send_logs_to_openobserve:
    runs-on: ubuntu-latest
    needs: build-and-test
    if: \${{ always() }}
    permissions:
      actions: read
    steps:
      - uses: mdp/openobserve_github_action_logs@0e02401c5ba940e8a565fe5e4f3c59700f5a0b81
        with:
          openobserve_endpoint: {url}/api/{org}/githubactions/_json
          openobserve_username: \${{ secrets.OPENOBSERVE_USERNAME }}
          openobserve_key: \${{ secrets.OPENOBSERVE_KEY }}
          github_token: \${{ secrets.GITHUB_TOKEN }}`,
    subs,
  );
}

function configStep(
  subs: CardSubstitutions,
  id: string,
  yaml: string,
  keys: Pick<RichCardStep, "titleKey" | "descriptionKey" | "note">,
): RichCardStep {
  return {
    id,
    ...keys,
    chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
    completeOn: "copy",
    variantGroup: "os",
    variantToggle: false,
    variants: cicdWriteConfigVariants(yaml, subs),
    collapsed: id !== "configure",
    notProvenByDetect: id !== "configure",
  };
}

export default function githubCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  const { username, key } = actionCredentials(subs.token);
  return {
    provider: {
      id: "github",
      name: raw("GitHub"),
      tagline: t("cicdSources.github.tagline"),
      logo: getImageURL("images/ingestion/github.svg"),
      logoDark: getImageURL("images/ingestion/github-dark.svg"),
      tone: "#181717",
      metaBadges: [t("common.traces"), t("common.metrics"), t("common.logs")],
    },
    steps: [
      { ...collectorInstallStep(t), note: cicdTokenNote(t, subs) },
      configStep(subs, "configure", TRACES_CONFIG_YAML, {
        titleKey: "ingestion.setupCard.configureCollectorTitle",
        descriptionKey: "cicdSources.github.configureDesc",
        note: t("cicdSources.github.configureNote"),
      }),
      cicdCollectorRunStep(t, COLLECTOR_PORT),
      {
        id: "webhook",
        titleKey: "cicdSources.github.webhookTitle",
        descriptionKey: "cicdSources.github.webhookDesc",
        chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
        completeOn: "copy",
        code: { lang: "text", raw: "https://<COLLECTOR_HOST>/events" },
        note: t("cicdSources.github.webhookNote"),
      },
      configStep(subs, "metrics", METRICS_CONFIG_YAML, {
        titleKey: "cicdSources.github.metricsTitle",
        descriptionKey: "cicdSources.github.metricsDesc",
        note: t("cicdSources.github.metricsNote"),
      }),
      {
        id: "action-secrets",
        titleKey: "cicdSources.github.secretsTitle",
        descriptionKey: "cicdSources.github.secretsDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        completeOn: "copy",
        code: {
          lang: "bash",
          raw: actionSecretsCommand(username, key),
          masked: actionSecretsCommand(username, maskSecret(key)),
        },
        collapsed: true,
        notProvenByDetect: true,
      },
      {
        id: "action",
        titleKey: "cicdSources.github.actionTitle",
        descriptionKey: "cicdSources.github.actionDesc",
        chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
        completeOn: "copy",
        code: { lang: "yaml", raw: actionWorkflow(subs) },
        note: t("cicdSources.github.actionNote"),
        collapsed: true,
        notProvenByDetect: true,
      },
      {
        id: "verify",
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "cicdSources.github.verifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipTraces" },
        completeOn: "detect",
        detectionAnchor: true,
      },
    ],
    detect: { streamType: "traces", streamName: "github", filter: "trace_id IS NOT NULL" },
    extras: {
      troubleshooting: [
        {
          q: t("cicdSources.github.troubleTracesQ"),
          a: t("cicdSources.github.troubleTracesA"),
        },
        {
          q: t("cicdSources.github.troubleMetricsQ"),
          a: t("cicdSources.github.troubleMetricsA"),
        },
        {
          q: t("cicdSources.github.troubleLogsQ"),
          a: t("cicdSources.github.troubleLogsA"),
        },
      ],
    },
    docUrl: "https://openobserve.ai/docs/integration/devops/github-actions/",
  };
}
