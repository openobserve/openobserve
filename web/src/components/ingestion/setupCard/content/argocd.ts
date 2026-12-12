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

const ARGOCD_NAMESPACE = "argocd";

// A merge patch touches only the keys it names, so entries the cluster already has survive.
const patch = (resource: string, body: string) =>
  `kubectl -n ${ARGOCD_NAMESPACE} patch ${resource} --type merge --patch-file /dev/stdin <<'EOF'\n${body}\nEOF`;

const SECRET_PATCH = patch(
  "secret argocd-notifications-secret",
  `stringData:
  openobserve-token: "{token}"`,
);

const SERVICE_PATCH = patch(
  "configmap argocd-notifications-cm",
  `data:
  service.webhook.openobserve: |
    url: {url}/api/{org}/argocd_events/_json
    headers:
    - name: Content-Type
      value: application/json
    - name: Authorization
      value: Basic $openobserve-token
  template.openobserve: |
    webhook:
      openobserve:
        method: POST
        body: |
          {
            "application": "{{.app.metadata.name}}",
            "project": "{{.app.spec.project}}",
            "revision": "{{with .app.status.operationState}}{{with .syncResult}}{{.revision}}{{end}}{{end}}",
            "sync_status": "{{.app.status.sync.status}}",
            "health_status": "{{.app.status.health.status}}",
            "operation_phase": "{{with .app.status.operationState}}{{.phase}}{{end}}",
            "destination_server": "{{.app.spec.destination.server}}",
            "destination_namespace": "{{.app.spec.destination.namespace}}"
          }`,
);

// Conditions and oncePer are the catalog's own (argo-cd notifications_catalog/install.yaml).
const TRIGGERS_PATCH = patch(
  "configmap argocd-notifications-cm",
  `data:
  trigger.openobserve-on-deployed: |
    - description: Application is synced and healthy. Triggered once per commit.
      oncePer: app.status.operationState?.syncResult?.revision
      send:
      - openobserve
      when: app.status.operationState != nil and app.status.operationState.phase in ['Succeeded'] and app.status.health.status == 'Healthy' and (!time.Parse(app.status.health.lastTransitionTime).Add(1 * time.Minute).Before(time.Parse(app.status.operationState.finishedAt)) or time.Parse(app.status.health.lastTransitionTime).Before(time.Parse(app.status.operationState.startedAt)))
  trigger.openobserve-on-sync-succeeded: |
    - description: Application syncing has succeeded
      oncePer: app.status.operationState?.syncResult?.revision
      send:
      - openobserve
      when: app.status.operationState != nil and app.status.operationState.phase in ['Succeeded']
  trigger.openobserve-on-sync-failed: |
    - description: Application syncing has failed
      oncePer: app.status.operationState?.syncResult?.revision
      send:
      - openobserve
      when: app.status.operationState != nil and app.status.operationState.phase in ['Error', 'Failed']
  trigger.openobserve-on-health-degraded: |
    - description: Application has degraded
      oncePer: app.status.operationState?.syncResult?.revision
      send:
      - openobserve
      when: app.status.health.status == 'Degraded'
  subscriptions: |
    - recipients:
      - openobserve
      triggers:
      - openobserve-on-deployed
      - openobserve-on-sync-succeeded
      - openobserve-on-sync-failed
      - openobserve-on-health-degraded`,
);

const code = (template: string, subs: CardSubstitutions): RichCardCode => ({
  lang: "bash",
  raw: applySubs(template, subs),
  masked: applySubsMasked(template, subs),
});

export default function argocdCard(subs: CardSubstitutions, t: TranslateFn): RichCardContent {
  return {
    provider: {
      id: "argocd",
      name: raw("Argo CD"),
      tagline: t("cicdSources.argocd.tagline"),
      logo: getImageURL("images/ingestion/argo.svg"),
      tone: "#EF7B4D",
      metaBadges: [t("common.logs"), t("common.metrics")],
    },
    steps: [
      {
        id: "secret",
        titleKey: "cicdSources.argocd.secretTitle",
        descriptionKey: "cicdSources.argocd.secretDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        code: code(SECRET_PATCH, subs),
        note: cicdTokenNote(t, subs),
        completeOn: "copy",
      },
      {
        id: "service",
        titleKey: "cicdSources.argocd.serviceTitle",
        descriptionKey: "cicdSources.argocd.serviceDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        code: code(SERVICE_PATCH, subs),
        completeOn: "copy",
      },
      {
        id: "triggers",
        titleKey: "cicdSources.argocd.triggersTitle",
        descriptionKey: "cicdSources.argocd.triggersDesc",
        chip: { kind: "terminal", labelKey: "ingestion.setupCard.chipTerminal" },
        code: code(TRIGGERS_PATCH, subs),
        note: t("cicdSources.argocd.triggersNote"),
        completeOn: "copy",
      },
      {
        ...cicdPodAnnotationStep(t, {
          namespace: ARGOCD_NAMESPACE,
          workloads: [
            { kind: "statefulset", name: "argocd-application-controller", port: 8082 },
            { kind: "deployment", name: "argocd-server", port: 8083 },
            { kind: "deployment", name: "argocd-repo-server", port: 8084 },
          ],
        }),
        titleKey: "cicdSources.argocd.annotateTitle",
        collapsed: true,
        notProvenByDetect: true,
      },
      {
        id: "verify",
        titleKey: "ingestion.setupCard.verifyDataTitle",
        descriptionKey: "cicdSources.argocd.verifyDesc",
        chip: { kind: "traces", labelKey: "ingestion.setupCard.chipLogs" },
        note: t("cicdSources.argocd.verifyNote"),
        completeOn: "detect",
        detectionAnchor: true,
      },
    ],
    detect: { streamType: "logs", streamName: "argocd_events", filter: "_timestamp IS NOT NULL" },
    docUrl: "https://openobserve.ai/docs/integration/devops/argocd/",
  };
}
