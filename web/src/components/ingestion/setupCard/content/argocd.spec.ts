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

import { describe, it, expect } from "vitest";
import yaml from "js-yaml";
import { gt } from "@/types/i18n";
import argocdCard from "./argocd";
import { getDataSourceCard } from "../registry";

const SUBS = { url: "https://o2.example.com", org: "acme", token: btoa("test@token") };
const card = () => argocdCard(SUBS, gt);
const step = (id: string) => card().steps.find((s) => s.id === id)!;
// The patch body between the heredoc markers, parsed as the YAML kubectl sends.
const patchBody = (id: string): any =>
  yaml.load(step(id).code!.raw.split("<<'EOF'\n")[1].split("\nEOF")[0]);
const serviceData = () => patchBody("service").data;
const triggersData = () => patchBody("triggers").data;

describe("argocdCard", () => {
  it("is registered under the argocd slug", () => {
    expect(getDataSourceCard("argocd", SUBS, gt)?.provider.id).toBe("argocd");
  });

  it("walks secret, service, triggers, optional metrics, then verify", () => {
    expect(card().steps.map((s) => s.id)).toEqual([
      "secret",
      "service",
      "triggers",
      "annotate",
      "verify",
    ]);
    expect(card().steps.map((s) => s.collapsed ?? false)).toEqual([
      false,
      false,
      false,
      true,
      false,
    ]);
  });

  it("opens with the ingestion token note", () => {
    expect(step("secret").note).toContain("one organization ingestion token");
  });

  it("keeps the token in the notifications secret and out of the ConfigMap", () => {
    const secret = patchBody("secret");
    expect(step("secret").code!.raw).toContain("patch secret argocd-notifications-secret");
    expect(secret.stringData["openobserve-token"]).toBe(SUBS.token);
    expect(step("secret").code!.masked).not.toContain(SUBS.token);
    for (const id of ["service", "triggers"]) {
      expect(step(id).code!.raw).not.toContain(SUBS.token);
      expect(step(id).code!.raw).toContain("patch configmap argocd-notifications-cm");
    }
  });

  it("patches rather than applies, so keys the cluster already has are left alone", () => {
    for (const id of ["secret", "service", "triggers"])
      expect(step(id).code!.raw).toMatch(/^kubectl -n argocd patch .* --type merge /);
  });

  it("defines the webhook service with the secret-backed Authorization header", () => {
    const service: any = yaml.load(serviceData()["service.webhook.openobserve"]);
    expect(service.url).toBe("https://o2.example.com/api/acme/argocd_events/_json");
    expect(service.headers).toEqual([
      { name: "Content-Type", value: "application/json" },
      { name: "Authorization", value: "Basic $openobserve-token" },
    ]);
  });

  it("posts a template whose body is valid JSON once templated", () => {
    const template: any = yaml.load(serviceData()["template.openobserve"]);
    expect(template.webhook.openobserve.method).toBe("POST");
    const body = JSON.parse(template.webhook.openobserve.body.replace(/\{\{.*?\}\}/g, "x"));
    expect(Object.keys(body)).toEqual([
      "application",
      "project",
      "revision",
      "sync_status",
      "health_status",
      "operation_phase",
      "destination_server",
      "destination_namespace",
    ]);
  });

  it("copies the catalog conditions into four triggers that send the openobserve template", () => {
    const names = [
      "openobserve-on-deployed",
      "openobserve-on-sync-succeeded",
      "openobserve-on-sync-failed",
      "openobserve-on-health-degraded",
    ];
    for (const name of names) {
      const [trigger]: any = yaml.load(triggersData()[`trigger.${name}`]);
      expect(trigger.send).toEqual(["openobserve"]);
      expect(trigger.when).toEqual(expect.any(String));
      expect(trigger.oncePer).toBe("app.status.operationState?.syncResult?.revision");
    }
    const [failed]: any = yaml.load(triggersData()["trigger.openobserve-on-sync-failed"]);
    expect(failed.when).toBe(
      "app.status.operationState != nil and app.status.operationState.phase in ['Error', 'Failed']",
    );
    const [degraded]: any = yaml.load(triggersData()["trigger.openobserve-on-health-degraded"]);
    expect(degraded.when).toBe("app.status.health.status == 'Degraded'");
  });

  it("subscribes every application to the four triggers with a default subscription", () => {
    const [subscription]: any = yaml.load(triggersData().subscriptions);
    expect(subscription.recipients).toEqual(["openobserve"]);
    expect(subscription.triggers).toEqual([
      "openobserve-on-deployed",
      "openobserve-on-sync-succeeded",
      "openobserve-on-sync-failed",
      "openobserve-on-health-degraded",
    ]);
    expect(subscription.selector).toBeUndefined();
  });

  it("annotates the controller, API server and repo server for the metrics scrape", () => {
    const raw = step("annotate").code!.raw;
    expect(raw).toContain("patch statefulset argocd-application-controller");
    expect(raw).toContain('"prometheus.io/port":"8082"');
    expect(raw).toContain("patch deployment argocd-server");
    expect(raw).toContain('"prometheus.io/port":"8083"');
    expect(raw).toContain("patch deployment argocd-repo-server");
    expect(raw).toContain('"prometheus.io/port":"8084"');
    expect(step("annotate").notProvenByDetect).toBe(true);
    expect(step("annotate").titleKey).toBe("cicdSources.argocd.annotateTitle");
  });

  it("anchors the first-event check on the argocd_events log stream and says what it skips", () => {
    expect(step("verify").detectionAnchor).toBe(true);
    expect(card().detect).toEqual({
      streamType: "logs",
      streamName: "argocd_events",
      filter: "_timestamp IS NOT NULL",
    });
    expect(step("verify").note).toContain("argocd_events");
    expect(step("verify").note).toContain("metrics");
  });
});
