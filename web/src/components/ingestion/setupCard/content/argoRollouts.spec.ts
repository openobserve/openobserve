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
import argoRolloutsCard from "./argoRollouts";
import { getDataSourceCard } from "../registry";

const SUBS = { url: "https://o2.example.com", org: "acme", token: btoa("test@token") };
const card = () => argoRolloutsCard(SUBS, gt);
const step = (id: string) => card().steps.find((s) => s.id === id)!;
// The patch body between the heredoc markers, parsed as the YAML kubectl sends.
const patchBody = (id: string): any =>
  yaml.load(step(id).code!.raw.split("<<'EOF'\n")[1].split("\nEOF")[0]);
const TEMPLATES = [
  ["rollout-completed", " has been completed.", "#18be52"],
  ["rollout-aborted", " has been aborted.", "#E01E5A"],
  ["rollout-paused", " has been paused.", "#18be52"],
  ["analysis-run-failed", "'s analysis run failed.", "#E01E5A"],
] as const;

describe("argoRolloutsCard", () => {
  it("is registered under the argoRollouts slug", () => {
    expect(getDataSourceCard("argoRollouts", SUBS, gt)?.provider.id).toBe("argo-rollouts");
  });

  it("walks secret, service, templates, subscription, optional metrics, then verify", () => {
    expect(card().steps.map((s) => s.id)).toEqual([
      "secret",
      "service",
      "templates",
      "subscribe",
      "annotate",
      "verify",
    ]);
    expect(card().steps.map((s) => s.collapsed ?? false)).toEqual([
      false,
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
    expect(step("secret").code!.raw).toContain("patch secret argo-rollouts-notification-secret");
    expect(patchBody("secret").stringData["openobserve-token"]).toBe(SUBS.token);
    expect(step("secret").code!.masked).not.toContain(SUBS.token);
    for (const id of ["service", "templates", "subscribe"])
      expect(step(id).code!.raw).not.toContain(SUBS.token);
  });

  it("creates the secret when the Helm chart has not, then patches it", () => {
    const lines = step("secret").code!.raw.split("\n");
    expect(lines[0]).toContain("get secret argo-rollouts-notification-secret");
    expect(lines[1]).toContain("|| kubectl -n argo-rollouts create secret generic");
  });

  it("creates the missing ConfigMap, then patches so existing config survives", () => {
    const lines = step("service").code!.raw.split("\n");
    expect(lines[0]).toContain("get configmap argo-rollouts-notification-configmap");
    expect(lines[1]).toContain("|| kubectl -n argo-rollouts create configmap");
    for (const id of ["service", "templates", "subscribe"])
      expect(step(id).code!.raw).toContain(
        "kubectl -n argo-rollouts patch configmap argo-rollouts-notification-configmap --type merge",
      );
  });

  it("defines the webhook service with the secret-backed Authorization header", () => {
    const service: any = yaml.load(patchBody("service").data["service.webhook.openobserve"]);
    expect(service.url).toBe("https://o2.example.com/api/acme/argo_rollouts_events/_json");
    expect(service.headers).toEqual([
      { name: "Content-Type", value: "application/json" },
      { name: "Authorization", value: "Basic $openobserve-token" },
    ]);
  });

  it("restates the four built-in triggers and no custom ones", () => {
    const data = patchBody("templates").data;
    expect(Object.keys(data).filter((k) => k.startsWith("trigger."))).toEqual(
      TEMPLATES.map(([name]) => `trigger.on-${name}`),
    );
    for (const [name] of TEMPLATES)
      expect(yaml.load(data[`trigger.on-${name}`])).toEqual([{ send: [name] }]);
  });

  it("adds a webhook section to each built-in template and keeps its message, email and Slack", () => {
    const data = patchBody("templates").data;
    for (const [name, message, color] of TEMPLATES) {
      const tpl: any = yaml.load(data[`template.${name}`]);
      expect(Object.keys(tpl)).toEqual(["message", "email", "slack", "webhook"]);
      expect(tpl.message).toBe(`Rollout {{.rollout.metadata.name}}${message}`);
      expect(tpl.email.subject).toBe(tpl.message);
      expect(tpl.slack.attachments).toContain(`"color": "${color}"`);
      expect(tpl.slack.attachments).toContain('"title": "Strategy"');
      expect(tpl.webhook.openobserve.method).toBe("POST");
    }
  });

  it("posts one JSON object per event, valid once templated", () => {
    const data = patchBody("templates").data;
    for (const [name] of TEMPLATES) {
      const tpl: any = yaml.load(data[`template.${name}`]);
      const body = JSON.parse(tpl.webhook.openobserve.body.replace(/\{\{.*?\}\}/g, "x"));
      expect(Object.keys(body)).toEqual(["event", "rollout", "namespace", "strategy", "phase"]);
      expect(body.event).toBe(name);
    }
  });

  it("subscribes the four triggers to openobserve by default", () => {
    const [subscription]: any = yaml.load(patchBody("subscribe").data.subscriptions);
    expect(subscription.recipients).toEqual(["openobserve"]);
    expect(subscription.triggers).toEqual(TEMPLATES.map(([name]) => `on-${name}`));
  });

  it("annotates the controller for the metrics scrape on port 8090", () => {
    const raw = step("annotate").code!.raw;
    expect(raw).toBe(
      `kubectl -n argo-rollouts patch deployment argo-rollouts --type merge -p '{"spec":{"template":{"metadata":{"annotations":{"prometheus.io/scrape":"true","prometheus.io/port":"8090"}}}}}'`,
    );
    expect(step("annotate").notProvenByDetect).toBe(true);
    expect(step("annotate").titleKey).toBe("cicdSources.argoRollouts.annotateTitle");
  });

  it("anchors the first-event check on the argo_rollouts_events log stream and says what it skips", () => {
    expect(step("verify").detectionAnchor).toBe(true);
    expect(card().detect).toEqual({
      streamType: "logs",
      streamName: "argo_rollouts_events",
      filter: "_timestamp IS NOT NULL",
    });
    expect(step("verify").note).toContain("argo_rollouts_events");
    expect(step("verify").note).toContain("metrics");
  });
});
