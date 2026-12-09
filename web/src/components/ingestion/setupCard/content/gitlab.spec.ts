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
import gitlabCard, { CONFIG_YAML } from "./gitlab";
import { getDataSourceCard } from "../registry";
import type { RichCardStepVariant } from "../types";

const SUBS = { url: "https://o2.example.com", org: "acme", token: btoa("dev@acme.io:secret") };
const card = () => gitlabCard(SUBS, gt);
const step = (id: string) => card().steps.find((s) => s.id === id)!;

describe("gitlabCard", () => {
  it("is registered under the gitlab slug", () => {
    expect(getDataSourceCard("gitlab", SUBS, gt)?.provider.id).toBe("gitlab");
  });

  it("leads with the webhook, then the collector path, and ends with the check", () => {
    expect(card().steps.map((s) => s.id)).toEqual([
      "webhook",
      "install",
      "configure",
      "run",
      "pipelines",
      "verify",
    ]);
    expect(
      card()
        .steps.filter((s) => s.detectionAnchor)
        .map((s) => s.id),
    ).toEqual(["verify"]);
  });

  it("folds the optional collector steps", () => {
    expect(
      card()
        .steps.filter((s) => s.collapsed)
        .map((s) => s.id),
    ).toEqual(["install", "configure", "run", "pipelines"]);
  });

  it("puts the ingestion-token note on the first step", () => {
    expect(step("webhook").note).toContain("ingestion token");
  });

  it("prints the _json URL and Authorization header, masking the token on screen", () => {
    const code = step("webhook").code!;
    expect(code.raw).toBe(
      "https://o2.example.com/api/acme/gitlab_events/_json\nAuthorization: Basic ZGV2QGFjbWUuaW86c2VjcmV0",
    );
    expect(code.masked).not.toContain("ZGV2QGFjbWUuaW86c2VjcmV0");
  });

  it("names the events and the GitLab version the header needs", () => {
    const desc = gt(step("webhook").descriptionKey!);
    for (const word of ["Job events", "Deployment events", "Merge request events", "17.0"])
      expect(desc).toContain(word);
  });

  it("checks the gitlab_events logs stream and says what it leaves out", () => {
    expect(card().detect).toEqual({
      streamType: "logs",
      streamName: "gitlab_events",
      filter: "_timestamp IS NOT NULL",
    });
    const desc = gt(step("verify").descriptionKey!);
    expect(desc).toContain("gitlab_events");
    expect(desc).toContain("does not check pipeline traces");
  });

  it("writes a collector config that listens on all interfaces and exports traces to gitlab", () => {
    const cfg = parse(
      CONFIG_YAML.replaceAll("{url}", SUBS.url)
        .replaceAll("{org}", SUBS.org)
        .replaceAll("{token}", "x"),
    );
    expect(Object.keys(cfg.receivers.gitlab.webhook)).toEqual([
      "endpoint",
      "path",
      "health_path",
      "secret",
    ]);
    expect(cfg.receivers.gitlab.webhook.endpoint).toBe("0.0.0.0:19418");
    expect(cfg.exporters["otlphttp/openobserve"].headers["stream-name"]).toBe("gitlab");
    expect(cfg.service.pipelines.traces).toEqual({
      receivers: ["gitlab"],
      exporters: ["otlphttp/openobserve"],
    });
  });

  it("fills the credentials into every config variant", () => {
    for (const v of step("configure").variants as RichCardStepVariant[]) {
      expect(v.code.raw).toContain("endpoint: https://o2.example.com/api/acme");
      expect(v.code.raw).toContain("Authorization: Basic ZGV2QGFjbWUuaW86c2VjcmV0");
      expect(v.code.raw).not.toMatch(/\{(url|org|token)\}/);
    }
  });

  it("writes the config owner-only in every bash variant", () => {
    for (const v of step("configure").variants as RichCardStepVariant[]) {
      expect(v.code.raw.includes("chmod 600 config.yaml")).toBe(v.code.lang === "bash");
    }
  });

  it("sends pipeline events with the plain secret token, not the signing token", () => {
    const desc = gt(step("pipelines").descriptionKey!);
    expect(desc).toContain("Secret token");
    expect(desc).toContain("Pipeline events");
    expect(gt(step("pipelines").note!)).toContain("X-Gitlab-Token");
  });

  it("names the receiver caveats", () => {
    const note = gt(step("configure").note!);
    for (const word of ["alpha", "finishes", "child pipelines"]) expect(note).toContain(word);
  });

  it("resolves every locale key the card uses", () => {
    const keys = Object.keys(enUS.cicdSources.gitlab);
    for (const k of keys) expect(gt(`cicdSources.gitlab.${k}`)).not.toContain("cicdSources.");
  });
});
