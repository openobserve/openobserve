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
import { cicdCollectorExporter, cicdOtlpEnv, cicdTokenNote } from "./cicdShared";

const AGENT_ENV = cicdOtlpEnv({ traces: "buildkite", logs: "buildkite" });

const METRICS_RUN = `${cicdOtlpEnv({ metrics: true })
  .split("\n")
  .map((line) => `export ${line}`)
  .join("\n")}
buildkite-agent-metrics --backend opentelemetry --token "<BUILDKITE_AGENT_TOKEN>" --interval 30s`;

const COLLECTOR_CONFIG = `receivers:
  otlp:
    protocols:
      http:
        endpoint: 0.0.0.0:4318

exporters:
${cicdCollectorExporter("buildkite")}

service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [otlphttp/openobserve]
    logs:
      receivers: [otlp]
      exporters: [otlphttp/openobserve]`;

export default function buildkiteCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  const codeFor = (template: string, lang: string, filename?: string) => ({
    lang,
    raw: applySubs(template, subs),
    masked: applySubsMasked(template, subs),
    filename,
  });
  return {
    provider: {
      id: "buildkite",
      name: raw("Buildkite"),
      tagline: t("cicdSources.buildkite.tagline"),
      logo: getImageURL("images/ingestion/buildkite.svg"),
      tone: "#14CC80",
      metaBadges: [t("common.traces"), t("common.logs"), t("common.metrics")],
    },
    steps: [
      {
        id: "environment",
        titleKey: "cicdSources.buildkite.environmentTitle",
        descriptionKey: "cicdSources.buildkite.environmentDesc",
        chip: { kind: "editor", labelKey: "ingestion.setupCard.chipEditor" },
        required: true,
        completeOn: "copy",
        code: codeFor(AGENT_ENV, "bash"),
        note: cicdTokenNote(t, subs),
      },
      {
        id: "enable",
        titleKey: "cicdSources.buildkite.enableTitle",
        descriptionKey: "cicdSources.buildkite.enableDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        required: true,
        completeOn: "copy",
        variants: [
          {
            id: "v4",
            labelKey: "cicdSources.buildkite.agentV4Label",
            code: {
              lang: "bash",
              raw: "buildkite-agent start --opentelemetry-tracing --job-logs-otlp",
            },
            note: t("cicdSources.buildkite.enableV4Note"),
          },
          {
            id: "v3",
            labelKey: "cicdSources.buildkite.agentV3Label",
            code: {
              lang: "bash",
              raw: "buildkite-agent start --tracing-backend=opentelemetry --job-logs-otlp",
            },
            note: t("cicdSources.buildkite.enableV3Note"),
          },
        ],
        note: t("cicdSources.buildkite.enableNote"),
      },
      {
        id: "metrics",
        titleKey: "cicdSources.buildkite.metricsTitle",
        descriptionKey: "cicdSources.buildkite.metricsDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        completeOn: "copy",
        code: codeFor(METRICS_RUN, "bash"),
        note: t("cicdSources.buildkite.metricsNote"),
        collapsed: true,
      },
      {
        id: "verify",
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "cicdSources.buildkite.verifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipTraces" },
        completeOn: "detect",
        detectionAnchor: true,
        pills: [raw("checkout"), raw("command"), raw("artifacts"), raw("buildkite.job_id")],
        note: t("cicdSources.buildkite.verifyNote"),
      },
    ],
    detect: { streamType: "traces", streamName: "buildkite", filter: "trace_id IS NOT NULL" },
    extras: {
      advanced: {
        labelKey: "cicdSources.buildkite.collectorLabel",
        descriptionKey: "cicdSources.buildkite.collectorDesc",
        code: codeFor(COLLECTOR_CONFIG, "yaml", "config.yaml"),
      },
      fixTitle: t("cicdSources.buildkite.fixTitle"),
      fixBody: t("cicdSources.buildkite.fixBody"),
      fixLang: "bash",
      fixSnippet: `buildkite-agent --version
sudo journalctl -u buildkite-agent -n 50 --no-pager`,
      troubleshooting: [
        {
          q: t("cicdSources.buildkite.troubleNoSpansQ"),
          a: t("cicdSources.buildkite.troubleNoSpansA"),
        },
        {
          q: t("cicdSources.buildkite.troubleNoLogsQ"),
          a: t("cicdSources.buildkite.troubleNoLogsA"),
        },
        {
          q: t("cicdSources.buildkite.troubleAuthQ"),
          a: t("cicdSources.buildkite.troubleAuthA"),
        },
      ],
    },
    docUrl: "https://openobserve.ai/docs/integration/devops/buildkite/",
  };
}
