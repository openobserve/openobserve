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
import { cicdTokenNote } from "./cicdShared";

const ENDPOINT = "{url}/api/{org}/v1/traces";

const EXPORTER_FIELDS = `Protocol: http
Endpoint: ${ENDPOINT}
Authorization: Basic {token}
stream-name: circleci`;

const API_CALL = `curl -sH "Circle-Token: <CircleCI personal API token>" -X POST -H "Content-Type: application/json" \\
  -d '{"org_id": "<CircleCI org ID>", "endpoint": "${ENDPOINT}", "protocol": "http", "headers": {"Authorization": "Basic {token}", "stream-name": "circleci"}}' \\
  'https://circleci.com/api/v2/otel/exporters'`;

const LIST_API_CALL = `curl -sH "Circle-Token: <CircleCI personal API token>" \\
  'https://circleci.com/api/v2/otel/exporters?org-id=<CircleCI org ID>'`;

export default function circleciCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  const codeFor = (template: string, lang: string) => ({
    lang,
    raw: applySubs(template, subs),
    masked: applySubsMasked(template, subs),
  });
  return {
    provider: {
      id: "circleci",
      name: raw("CircleCI"),
      tagline: t("cicdSources.circleci.tagline"),
      logo: getImageURL("images/ingestion/circleci.svg"),
      tone: "#343434",
      metaBadges: [t("common.traces")],
    },
    steps: [
      {
        id: "exporter",
        titleKey: "cicdSources.circleci.exporterTitle",
        descriptionKey: "cicdSources.circleci.exporterDesc",
        chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
        required: true,
        completeOn: "copy",
        code: codeFor(EXPORTER_FIELDS, "text"),
        note: cicdTokenNote(t, subs),
      },
      {
        id: "api",
        titleKey: "cicdSources.circleci.apiTitle",
        descriptionKey: "cicdSources.circleci.apiDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        completeOn: "copy",
        code: codeFor(API_CALL, "bash"),
      },
      {
        id: "verify",
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "cicdSources.circleci.verifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipTraces" },
        completeOn: "detect",
        detectionAnchor: true,
        pills: [raw("cicd.*"), raw("vcs.*"), raw("com.circleci.*")],
        note: t("cicdSources.circleci.verifyNote"),
      },
    ],
    detect: { streamType: "traces", streamName: "circleci", filter: "trace_id IS NOT NULL" },
    extras: {
      fixTitle: t("cicdSources.circleci.fixTitle"),
      fixBody: t("cicdSources.circleci.fixBody"),
      fixLang: "bash",
      fixSnippet: LIST_API_CALL,
      troubleshooting: [
        {
          q: t("cicdSources.circleci.troubleNoSpansQ"),
          a: t("cicdSources.circleci.troubleNoSpansA"),
        },
        {
          q: t("cicdSources.circleci.troubleEndpointQ"),
          a: t("cicdSources.circleci.troubleEndpointA"),
        },
        {
          q: t("cicdSources.circleci.troubleAuthQ"),
          a: t("cicdSources.circleci.troubleAuthA"),
        },
      ],
    },
    docUrl: "https://openobserve.ai/docs/integration/devops/circleci/",
  };
}
