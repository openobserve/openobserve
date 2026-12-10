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
import type { CardSubstitutions, RichCardCode, RichCardContent } from "../types";
import { applySubs, applySubsMasked } from "../subs";
import { cicdPodAnnotationStep, cicdTokenNote } from "./cicdShared";

const NAMESPACE = "argo-rollouts";

// A merge patch touches only the keys it names, so entries the cluster already has survive.
const patch = (resource: string, body: string) =>
  `kubectl -n ${NAMESPACE} patch ${resource} --type merge --patch-file /dev/stdin <<'EOF'\n${body}\nEOF`;

// install.yaml ships an empty secret, but the Helm chart does not create one by default.
const ENSURE_SECRET = `kubectl -n ${NAMESPACE} get secret argo-rollouts-notification-secret >/dev/null 2>&1 \\
  || kubectl -n ${NAMESPACE} create secret generic argo-rollouts-notification-secret`;

const SECRET_PATCH = `${ENSURE_SECRET}\n${patch(
  "secret argo-rollouts-notification-secret",
  `stringData:
  openobserve-token: "{token}"`,
)}`;

// The install manifest ships the secret but not this ConfigMap.
const ENSURE_CONFIGMAP = `kubectl -n ${NAMESPACE} get configmap argo-rollouts-notification-configmap >/dev/null 2>&1 \\
  || kubectl -n ${NAMESPACE} create configmap argo-rollouts-notification-configmap`;

const SERVICE_PATCH = `${ENSURE_CONFIGMAP}\n${patch(
  "configmap argo-rollouts-notification-configmap",
  `data:
  service.webhook.openobserve: |
    url: {url}/api/{org}/argo_rollouts_events/_json
    headers:
    - name: Content-Type
      value: application/json
    - name: Authorization
      value: Basic $openobserve-token`,
)}`;

const BUILT_IN_TEMPLATES = [
  { name: "rollout-completed", message: " has been completed.", color: "#18be52" },
  { name: "rollout-aborted", message: " has been aborted.", color: "#E01E5A" },
  { name: "rollout-paused", message: " has been paused.", color: "#18be52" },
  { name: "analysis-run-failed", message: "'s analysis run failed.", color: "#E01E5A" },
];

// Triggers and templates match notifications-install.yaml except for the webhook section, so
// existing subscribers see no change. install.yaml ships neither, hence restated.
const templateYaml = (tpl: (typeof BUILT_IN_TEMPLATES)[number]) => `  trigger.on-${tpl.name}: |
    - send: [${tpl.name}]
  template.${tpl.name}: |
    message: Rollout {{.rollout.metadata.name}}${tpl.message}
    email:
      subject: Rollout {{.rollout.metadata.name}}${tpl.message}
    slack:
      attachments: |
          [{
            "title": "{{ .rollout.metadata.name}}",
            "color": "${tpl.color}",
            "fields": [
            {
              "title": "Strategy",
              "value": "{{if .rollout.spec.strategy.blueGreen}}BlueGreen{{end}}{{if .rollout.spec.strategy.canary}}Canary{{end}}",
              "short": true
            }
            {{range $index, $c := .rollout.spec.template.spec.containers}}
              {{if not $index}},{{end}}
              {{if $index}},{{end}}
              {
                "title": "{{$c.name}}",
                "value": "{{$c.image}}",
                "short": true
              }
            {{end}}
            ]
          }]
    webhook:
      openobserve:
        method: POST
        body: |
          {
            "event": "${tpl.name}",
            "rollout": "{{.rollout.metadata.name}}",
            "namespace": "{{.rollout.metadata.namespace}}",
            "strategy": "{{if .rollout.spec.strategy.blueGreen}}blueGreen{{end}}{{if .rollout.spec.strategy.canary}}canary{{end}}",
            "phase": "{{.rollout.status.phase}}"
          }`;

const TEMPLATES_PATCH = patch(
  "configmap argo-rollouts-notification-configmap",
  `data:\n${BUILT_IN_TEMPLATES.map(templateYaml).join("\n")}`,
);

const SUBSCRIPTION_PATCH = patch(
  "configmap argo-rollouts-notification-configmap",
  `data:
  subscriptions: |
    - recipients:
      - openobserve
      triggers:
      - on-rollout-completed
      - on-rollout-aborted
      - on-rollout-paused
      - on-analysis-run-failed`,
);

const code = (template: string, subs: CardSubstitutions): RichCardCode => ({
  lang: "bash",
  raw: applySubs(template, subs),
  masked: applySubsMasked(template, subs),
});

export default function argoRolloutsCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  return {
    provider: {
      id: "argo-rollouts",
      name: raw("Argo Rollouts"),
      tagline: t("cicdSources.argoRollouts.tagline"),
      logo: getImageURL("images/ingestion/argo.svg"),
      tone: "#EF7B4D",
      metaBadges: [t("common.logs"), t("common.metrics")],
    },
    steps: [
      {
        id: "secret",
        titleKey: "cicdSources.argoRollouts.secretTitle",
        descriptionKey: "cicdSources.argoRollouts.secretDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        code: code(SECRET_PATCH, subs),
        note: cicdTokenNote(t, subs),
        completeOn: "copy",
      },
      {
        id: "service",
        titleKey: "cicdSources.argoRollouts.serviceTitle",
        descriptionKey: "cicdSources.argoRollouts.serviceDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        code: code(SERVICE_PATCH, subs),
        completeOn: "copy",
      },
      {
        id: "templates",
        titleKey: "cicdSources.argoRollouts.templatesTitle",
        descriptionKey: "cicdSources.argoRollouts.templatesDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        code: code(TEMPLATES_PATCH, subs),
        note: t("cicdSources.argoRollouts.templatesNote"),
        completeOn: "copy",
      },
      {
        id: "subscribe",
        titleKey: "cicdSources.argoRollouts.subscribeTitle",
        descriptionKey: "cicdSources.argoRollouts.subscribeDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        code: code(SUBSCRIPTION_PATCH, subs),
        note: t("cicdSources.argoRollouts.subscribeNote"),
        completeOn: "copy",
      },
      {
        ...cicdPodAnnotationStep(t, {
          namespace: NAMESPACE,
          workloads: [{ kind: "deployment", name: "argo-rollouts", port: 8090 }],
        }),
        titleKey: "cicdSources.argoRollouts.annotateTitle",
        collapsed: true,
        notProvenByDetect: true,
      },
      {
        id: "verify",
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "cicdSources.argoRollouts.verifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipLogs" },
        note: t("cicdSources.argoRollouts.verifyNote"),
        completeOn: "detect",
        detectionAnchor: true,
      },
    ],
    detect: {
      streamType: "logs",
      streamName: "argo_rollouts_events",
      filter: "_timestamp IS NOT NULL",
    },
    docUrl: "https://openobserve.ai/docs/integration/devops/argo-rollouts/",
  };
}
