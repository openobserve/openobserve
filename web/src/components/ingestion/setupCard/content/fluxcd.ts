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
import { cicdPodAnnotationStep, cicdTokenNote } from "./cicdShared";

const NAMESPACE = "flux-system";

const FLUX_KINDS = [
  "GitRepository",
  "OCIRepository",
  "HelmRepository",
  "HelmChart",
  "Bucket",
  "ExternalArtifact",
  "ArtifactGenerator",
  "Kustomization",
  "HelmRelease",
  "ImageRepository",
  "ImagePolicy",
  "ImageUpdateAutomation",
];

const SECRET_YAML = `apiVersion: v1
kind: Secret
metadata:
  name: openobserve
  namespace: ${NAMESPACE}
stringData:
  address: {url}/api/{org}/flux_events/_json
  headers: |
    Authorization: Basic {token}`;

const PROVIDER_ALERT_YAML = `apiVersion: notification.toolkit.fluxcd.io/v1
kind: Provider
metadata:
  name: openobserve
  namespace: ${NAMESPACE}
spec:
  type: generic
  secretRef:
    name: openobserve
---
apiVersion: notification.toolkit.fluxcd.io/v1
kind: Alert
metadata:
  name: openobserve
  namespace: ${NAMESPACE}
spec:
  providerRef:
    name: openobserve
  eventSeverity: info
  eventSources:
${FLUX_KINDS.map((kind) => `    - kind: ${kind}\n      name: '*'`).join("\n")}`;

const applyManifest = (yaml: string) => `kubectl apply -f - <<'EOF'\n${yaml}\nEOF`;

export default function fluxcdCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  return {
    provider: {
      id: "fluxcd",
      name: raw("Flux CD"),
      tagline: t("cicdSources.fluxcd.tagline"),
      logo: getImageURL("images/ingestion/flux.svg"),
      tone: "#5468FF",
      metaBadges: [t("common.logs"), t("common.metrics")],
    },
    steps: [
      {
        id: "secret",
        titleKey: "cicdSources.fluxcd.secretTitle",
        descriptionKey: "cicdSources.fluxcd.secretDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        required: true,
        completeOn: "copy",
        code: {
          lang: "bash",
          raw: applyManifest(applySubs(SECRET_YAML, subs)),
          masked: applyManifest(applySubsMasked(SECRET_YAML, subs)),
        },
        note: cicdTokenNote(t, subs),
      },
      {
        id: "provider",
        titleKey: "cicdSources.fluxcd.providerTitle",
        descriptionKey: "cicdSources.fluxcd.providerDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        required: true,
        completeOn: "copy",
        code: { lang: "bash", raw: applyManifest(PROVIDER_ALERT_YAML) },
        note: t("cicdSources.fluxcd.providerNote"),
      },
      cicdPodAnnotationStep(t, {
        namespace: NAMESPACE,
        workloads: [
          "source-controller",
          "kustomize-controller",
          "helm-controller",
          "notification-controller",
        ].map((name) => ({ kind: "deployment", name, port: 8080 })),
        checkOnly: true,
      }),
      {
        id: "verify",
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "cicdSources.fluxcd.verifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipLogs" },
        completeOn: "detect",
        detectionAnchor: true,
        pills: [raw("flux_events")],
        note: t("cicdSources.fluxcd.verifyNote"),
      },
    ],
    detect: { streamType: "logs", streamName: "flux_events", filter: "_timestamp IS NOT NULL" },
    extras: {
      fixTitle: t("cicdSources.fluxcd.fixTitle"),
      fixBody: t("cicdSources.fluxcd.fixBody"),
      fixLang: "bash",
      fixSnippet: `kubectl -n ${NAMESPACE} get provider,alert
kubectl -n ${NAMESPACE} logs deploy/notification-controller --tail=50`,
      troubleshooting: [
        {
          q: t("cicdSources.fluxcd.troubleNoEventsQ"),
          a: t("cicdSources.fluxcd.troubleNoEventsA"),
        },
        {
          q: t("cicdSources.fluxcd.troubleApiQ"),
          a: t("cicdSources.fluxcd.troubleApiA"),
        },
        {
          q: t("cicdSources.fluxcd.troubleKindQ"),
          a: t("cicdSources.fluxcd.troubleKindA"),
        },
        {
          q: t("cicdSources.fluxcd.troubleAuthQ"),
          a: t("cicdSources.fluxcd.troubleAuthA"),
        },
      ],
    },
    docUrl: "https://openobserve.ai/docs/integration/devops/fluxcd/",
    docLinks: [
      {
        label: t("cicdSources.fluxcd.monitoringGuideLink"),
        url: "https://fluxcd.io/flux/monitoring/metrics/",
      },
    ],
  };
}
