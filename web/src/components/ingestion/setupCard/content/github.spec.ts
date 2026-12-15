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
import { parse } from "yaml";
import { gt } from "@/types/i18n";
import enUS from "@/locales/languages/en-US.json";
import githubCard, { METRICS_CONFIG_YAML, TRACES_CONFIG_YAML } from "./github";
import { b64EncodeStandard } from "@/utils/formatters";
import { getDataSourceCard } from "../registry";

const SUBS = { url: "https://o2.example.com", org: "acme", token: btoa("dev@acme.io:secret") };
const card = (subs = SUBS) => githubCard(subs, gt);
const step = (id: string, subs = SUBS) => card(subs).steps.find((s) => s.id === id)!;
const fill = (yaml: string) =>
  parse(
    yaml.replaceAll("{url}", SUBS.url).replaceAll("{org}", SUBS.org).replaceAll("{token}", "x"),
  );

describe("githubCard", () => {
  it("is registered under the github slug", () => {
    expect(getDataSourceCard("github", SUBS, gt)?.provider.id).toBe("github");
  });

  it("walks traces first, then the optional metrics and job logs, and ends with the check", () => {
    expect(card().steps.map((s) => s.id)).toEqual([
      "install",
      "configure",
      "run",
      "webhook",
      "metrics",
      "action-secrets",
      "action",
      "verify",
    ]);
    expect(
      card()
        .steps.filter((s) => s.detectionAnchor)
        .map((s) => s.id),
    ).toEqual(["verify"]);
  });

  it("folds the optional metrics and job-log steps", () => {
    expect(
      card()
        .steps.filter((s) => s.collapsed)
        .map((s) => s.id),
    ).toEqual(["metrics", "action-secrets", "action"]);
  });

  it("puts the ingestion-token note on the first step", () => {
    expect(step("install").note).toContain("ingestion token");
  });

  it("checks the github traces stream and says what it leaves out", () => {
    expect(card().detect).toEqual({
      streamType: "traces",
      streamName: "github",
      filter: "trace_id IS NOT NULL",
    });
    const desc = gt(step("verify").descriptionKey!);
    expect(desc).toContain("`github` traces stream");
    expect(desc).toContain("githubactions");
    expect(desc).toContain("vcs_*");
  });

  it("configures the webhook receiver with a placeholder scraper and exports traces to github", () => {
    const cfg = fill(TRACES_CONFIG_YAML);
    expect(Object.keys(cfg.receivers.github.webhook)).toEqual([
      "endpoint",
      "path",
      "health_path",
      "secret",
    ]);
    expect(cfg.receivers.github.webhook.endpoint).toBe("0.0.0.0:19418");
    expect(cfg.receivers.github.scrapers.scraper.github_org).toBeTruthy();
    expect(cfg.exporters["otlphttp/openobserve"].headers["stream-name"]).toBe("github");
    expect(cfg.service.pipelines.traces.receivers).toEqual(["github"]);
  });

  it("adds the bearer-token authenticator and a metrics pipeline without a stream-name", () => {
    const cfg = fill(METRICS_CONFIG_YAML);
    expect(cfg.extensions["bearertokenauth/github"].token).toBeTruthy();
    expect(cfg.receivers.github.scrapers.scraper.auth.authenticator).toBe("bearertokenauth/github");
    expect(cfg.service.extensions).toEqual(["bearertokenauth/github"]);
    expect(cfg.exporters["otlphttp/openobserve-metrics"].headers).not.toHaveProperty("stream-name");
    expect(cfg.service.pipelines.metrics.exporters).toEqual(["otlphttp/openobserve-metrics"]);
    expect(cfg.service.pipelines.traces.exporters).toEqual(["otlphttp/openobserve"]);
  });

  it("writes both configs owner-only in every bash variant", () => {
    for (const id of ["configure", "metrics"]) {
      for (const v of step(id).variants!) {
        expect(v.code.raw.includes("touch config.yaml && chmod 600 config.yaml\ncat >")).toBe(
          v.code.lang === "bash",
        );
      }
    }
  });

  it("names the webhook events, content type and the caveats", () => {
    const desc = gt(step("webhook").descriptionKey!);
    for (const word of ["Workflow jobs", "Workflow runs", "application/json", "same random string"])
      expect(desc).toContain(word);
    expect(gt(step("webhook").note!)).toContain("HTTPS");
    expect(gt(step("configure").note!)).toContain("alpha");
  });

  it("splits the credential into the Action's username and key", () => {
    const code = step("action-secrets").code!;
    expect(code.raw).toBe(
      "gh secret set OPENOBSERVE_USERNAME --body 'dev@acme.io'\n" +
        "gh secret set OPENOBSERVE_KEY --body 'secret'",
    );
    expect(code.masked).toContain("OPENOBSERVE_USERNAME --body 'dev@acme.io'");
    expect(code.masked).not.toContain("'secret'");
  });

  it("keeps an ingestion token, with colons or not, whole as the key", () => {
    const token = btoa("dev@acme.io:o2oi_abc:def");
    expect(step("action-secrets", { ...SUBS, token }).code!.raw).toContain(
      "OPENOBSERVE_KEY --body 'o2oi_abc:def'",
    );
  });

  it("round-trips a non-ASCII email through the encoder", () => {
    const token = b64EncodeStandard("dév@acme.io:o2oi_abc");
    expect(step("action-secrets", { ...SUBS, token }).code!.raw).toContain(
      "OPENOBSERVE_USERNAME --body 'dév@acme.io'",
    );
  });

  it("falls back to placeholders while the token is unknown", () => {
    expect(step("action-secrets", { ...SUBS, token: "" }).code!.raw).toContain("'<EMAIL>'");
  });

  it("names the githubactions stream in the Action's endpoint and keeps credentials in secrets", () => {
    const raw = step("action").code!.raw;
    const workflow = parse(raw);
    const job = workflow.jobs.send_logs_to_openobserve;
    expect(job.steps[0].uses).toMatch(/^mdp\/openobserve_github_action_logs@[0-9a-f]{40}$/);
    expect(job.steps[0].with.openobserve_endpoint).toBe(
      "https://o2.example.com/api/acme/githubactions/_json",
    );
    expect(job.steps[0].with.openobserve_key).toBe("${{ secrets.OPENOBSERVE_KEY }}");
    expect(job.permissions).toEqual({ actions: "read" });
    expect(raw).not.toContain("ZGV2QGFjbWUuaW86c2VjcmV0");
  });

  it("resolves every locale key the card uses", () => {
    for (const k of Object.keys(enUS.cicdSources.github))
      expect(gt(`cicdSources.github.${k}`)).not.toContain("cicdSources.");
  });
});
