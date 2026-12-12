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

import { getImageURL } from "@/utils/zincutils";
import type { CardSubstitutions, RichCardContent } from "../types";
import { collectorInstallStep } from "./otelShared";
import {
  cicdCollectorExporter,
  cicdCollectorRunStep,
  cicdWriteConfigVariants,
  cicdTokenNote,
  cicdWebhookTarget,
} from "./cicdShared";

const COLLECTOR_PORT = 19418;

export const CONFIG_YAML = `receivers:
  gitlab:
    webhook:
      endpoint: 0.0.0.0:${COLLECTOR_PORT}
      path: /events
      health_path: /health
      secret: <WEBHOOK_SECRET>

exporters:
${cicdCollectorExporter("gitlab")}

service:
  pipelines:
    traces:
      receivers: [gitlab]
      exporters: [otlphttp/openobserve]`;

export default function gitlabCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  const events = cicdWebhookTarget(subs, "gitlab_events");
  return {
    provider: {
      id: "gitlab",
      name: raw("GitLab CI"),
      tagline: t("cicdSources.gitlab.tagline"),
      logo: getImageURL("images/ingestion/gitlab.svg"),
      tone: "#FC6D26",
      metaBadges: [t("common.logs"), t("common.traces")],
    },
    steps: [
      {
        id: "webhook",
        titleKey: "cicdSources.gitlab.webhookTitle",
        descriptionKey: "cicdSources.gitlab.webhookDesc",
        chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
        required: true,
        completeOn: "copy",
        code: {
          lang: "text",
          raw: `${events.url}\n${events.header}`,
          masked: `${events.url}\n${events.headerMasked}`,
        },
        note: cicdTokenNote(t, subs),
      },
      {
        ...collectorInstallStep(t),
        titleKey: "cicdSources.gitlab.installTitle",
        descriptionKey: "cicdSources.gitlab.installDesc",
        collapsed: true,
        notProvenByDetect: true,
      },
      {
        id: "configure",
        titleKey: "ingestion.setupCard.configureCollectorTitle",
        descriptionKey: "cicdSources.gitlab.configureDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        completeOn: "copy",
        variantGroup: "os",
        variantToggle: false,
        variants: cicdWriteConfigVariants(CONFIG_YAML, subs),
        note: t("cicdSources.gitlab.configureNote"),
        collapsed: true,
        notProvenByDetect: true,
      },
      { ...cicdCollectorRunStep(t, COLLECTOR_PORT), collapsed: true, notProvenByDetect: true },
      {
        id: "pipelines",
        titleKey: "cicdSources.gitlab.pipelineTitle",
        descriptionKey: "cicdSources.gitlab.pipelineDesc",
        chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
        completeOn: "copy",
        code: { lang: "text", raw: "https://<COLLECTOR_HOST>/events" },
        note: t("cicdSources.gitlab.pipelineNote"),
        collapsed: true,
        notProvenByDetect: true,
      },
      {
        id: "verify",
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "cicdSources.gitlab.verifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipLogs" },
        completeOn: "detect",
        detectionAnchor: true,
      },
    ],
    detect: { streamType: "logs", streamName: "gitlab_events", filter: "_timestamp IS NOT NULL" },
    extras: {
      troubleshooting: [
        {
          q: t("cicdSources.gitlab.troubleEventsQ"),
          a: t("cicdSources.gitlab.troubleEventsA"),
        },
        {
          q: t("cicdSources.gitlab.troubleTracesQ"),
          a: t("cicdSources.gitlab.troubleTracesA"),
        },
      ],
    },
    docUrl: "https://openobserve.ai/docs/integration/devops/gitlab/",
  };
}
