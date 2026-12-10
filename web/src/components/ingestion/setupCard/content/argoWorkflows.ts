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
import { shellQuote } from "../subs";
import { cicdPodAnnotationStep } from "./cicdShared";

const METRICS_CONFIG = "enabled: true\nport: 9090\nsecure: false\n";

const KUBECTL_PATCH = `kubectl -n argo patch configmap workflow-controller-configmap --type merge -p ${shellQuote(
  JSON.stringify({ data: { metricsConfig: METRICS_CONFIG } }),
)}`;

const HELM_VALUES = `controller:
  podAnnotations:
    prometheus.io/scrape: "true"
    prometheus.io/port: "9090"
  metricsConfig:
    enabled: true
    port: 9090
    secure: false`;

export default function argoWorkflowsCard(
  _subs: CardSubstitutions,
  t: TranslateFn,
): RichCardContent {
  return {
    provider: {
      id: "argo-workflows",
      name: raw("Argo Workflows"),
      tagline: t("cicdSources.argoWorkflows.tagline"),
      logo: getImageURL("images/ingestion/argo.svg"),
      tone: "#EF7B4D",
      metaBadges: [t("common.metrics")],
    },
    steps: [
      {
        id: "metrics-config",
        titleKey: "cicdSources.argoWorkflows.metricsTitle",
        descriptionKey: "cicdSources.argoWorkflows.metricsDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        completeOn: "copy",
        variants: [
          {
            id: "kubectl",
            labelKey: "cicdSources.argoWorkflows.kubectlLabel",
            code: { lang: "bash", raw: KUBECTL_PATCH },
          },
          {
            id: "helm",
            labelKey: "cicdSources.argoWorkflows.helmLabel",
            code: { lang: "yaml", raw: HELM_VALUES },
            note: t("cicdSources.argoWorkflows.helmNote"),
          },
        ],
      },
      cicdPodAnnotationStep(t, {
        namespace: "argo",
        workloads: [{ kind: "deployment", name: "workflow-controller", port: 9090 }],
      }),
      {
        id: "verify",
        titleKey: "cicdSources.argoWorkflows.verifyTitle",
        descriptionKey: "cicdSources.argoWorkflows.verifyDesc",
        note: t("cicdSources.argoWorkflows.verifyNote"),
        completeOn: "detect",
        detectionAnchor: true,
      },
    ],
    detect: { streamType: "metrics", match: "keyword", streamName: "argo_workflows_", filter: "" },
    docUrl: "https://openobserve.ai/docs/integration/devops/argo-workflows/",
  };
}
