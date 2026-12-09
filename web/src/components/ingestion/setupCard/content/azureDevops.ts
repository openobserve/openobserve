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
import { applySubs, applySubsMasked } from "../subs";
import { cicdTokenNote, cicdWebhookTarget } from "./cicdShared";

const STREAM = "azure_devops_events";

const EVENTS = [
  { name: "Build completed", publisher: "tfs", id: "build.complete" },
  {
    name: "Run state changed",
    publisher: "pipelines",
    id: "ms.vss-pipelines.run-state-changed-event",
  },
  {
    name: "Run stage state changed",
    publisher: "pipelines",
    id: "ms.vss-pipelines.stage-state-changed-event",
  },
  {
    name: "Run job state changed",
    publisher: "pipelines",
    id: "ms.vss-pipelines.job-state-changed-event",
  },
  {
    name: "Run stage waiting for approval",
    publisher: "pipelines",
    id: "ms.vss-pipelinechecks-events.approval-pending",
  },
  {
    name: "Run stage approval completed",
    publisher: "pipelines",
    id: "ms.vss-pipelinechecks-events.approval-completed",
  },
  {
    name: "Release deployment completed",
    publisher: "rm",
    id: "ms.azure-devops-release.deployment-completed-event",
  },
];

const EVENT_LIST = EVENTS.map((e) => `${e.name.padEnd(32)}${e.id}`).join("\n");

const SCRIPT = `ORG="<organization>"
PROJECT_ID="<project-id>"
PAT="<personal-access-token>"

create() {
  curl -sS --fail-with-body -u ":$PAT" -H "Content-Type: application/json" \\
    -X POST "https://dev.azure.com/$ORG/_apis/hooks/subscriptions?api-version=7.1" -d @- <<JSON
{
  "publisherId": "$1",
  "eventType": "$2",
  "consumerId": "webHooks",
  "consumerActionId": "httpRequest",
  "publisherInputs": { "projectId": "$PROJECT_ID" },
  "consumerInputs": {
    "url": "{url}/api/{org}/${STREAM}/_json",
    "httpHeaders": "Authorization: Basic {token}",
    "resourceDetailsToSend": ""
  }
}
JSON
}

for event in \\
${EVENTS.map((e) => `  ${e.publisher}:${e.id}`).join(" \\\n")}; do
  create "\${event%%:*}" "\${event#*:}" || { echo "failed: $event" >&2; break; }
done`;

export default function azureDevopsCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  const target = cicdWebhookTarget(subs, STREAM);
  return {
    provider: {
      id: "azure-devops",
      name: raw("Azure DevOps"),
      tagline: t("cicdSources.azureDevops.tagline"),
      logo: getImageURL("images/ingestion/azure-devops.svg"),
      tone: "#0078D4",
      metaBadges: [t("common.logs")],
    },
    steps: [
      {
        id: "subscription",
        titleKey: "cicdSources.azureDevops.subscriptionTitle",
        descriptionKey: "cicdSources.azureDevops.subscriptionDesc",
        chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
        required: true,
        completeOn: "copy",
        code: {
          lang: "text",
          raw: `${target.url}\n${target.header}`,
          masked: `${target.url}\n${target.headerMasked}`,
        },
        note: cicdTokenNote(t, subs),
      },
      {
        id: "events",
        titleKey: "cicdSources.azureDevops.eventsTitle",
        descriptionKey: "cicdSources.azureDevops.eventsDesc",
        chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
        completeOn: "copy",
        code: { lang: "text", raw: EVENT_LIST },
        note: t("cicdSources.azureDevops.eventsNote"),
      },
      {
        id: "script",
        titleKey: "cicdSources.azureDevops.scriptTitle",
        descriptionKey: "cicdSources.azureDevops.scriptDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        completeOn: "copy",
        collapsed: true,
        code: {
          lang: "bash",
          raw: applySubs(SCRIPT, subs),
          masked: applySubsMasked(SCRIPT, subs),
        },
        note: t("cicdSources.azureDevops.scriptNote"),
      },
      {
        id: "verify",
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "cicdSources.azureDevops.verifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipLogs" },
        completeOn: "detect",
        detectionAnchor: true,
        pills: [raw(STREAM)],
        note: t("cicdSources.azureDevops.verifyNote"),
      },
    ],
    detect: {
      streamType: "logs",
      streamName: STREAM,
      filter: "_timestamp IS NOT NULL",
    },
    extras: {
      troubleshooting: [
        {
          q: t("cicdSources.azureDevops.troubleHistoryQ"),
          a: t("cicdSources.azureDevops.troubleHistoryA"),
        },
        {
          q: t("cicdSources.azureDevops.troubleProbationQ"),
          a: t("cicdSources.azureDevops.troubleProbationA"),
        },
        {
          q: t("cicdSources.azureDevops.troubleReachQ"),
          a: t("cicdSources.azureDevops.troubleReachA"),
        },
      ],
    },
    docUrl: "https://openobserve.ai/docs/integration/devops/azure-devops/",
  };
}
