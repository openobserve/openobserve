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
import { loadAll } from "js-yaml";
import { gt } from "@/types/i18n";
import fluxcdCard from "./fluxcd";
import { cicdTokenNote } from "./cicdShared";
import { getDataSourceCard } from "../registry";

const SUBS = { url: "https://o2.example.com", org: "acme", token: btoa("test@token") };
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
const card = () => fluxcdCard(SUBS, gt);
const step = (id: string) => card().steps.find((s) => s.id === id)!;
const manifest = (code: string) => code.split("\n").slice(1, -1).join("\n");

describe("fluxcdCard", () => {
  it("is registered under the fluxcd slug", () => {
    expect(getDataSourceCard("fluxcd", SUBS, gt)?.provider.id).toBe("fluxcd");
  });

  it("walks the secret, the provider and alert, the annotation check and the verify step", () => {
    expect(card().steps.map((s) => s.id)).toEqual([
      "secret",
      "provider",
      "check-annotations",
      "verify",
    ]);
    expect(step("secret").note).toBe(cicdTokenNote(gt, SUBS));
    expect(step("verify").detectionAnchor).toBe(true);
  });

  it("checks the flux_events logs stream", () => {
    expect(card().detect).toEqual({
      streamType: "logs",
      streamName: "flux_events",
      filter: "_timestamp IS NOT NULL",
    });
    expect(step("verify").note).toContain("flux_events");
    expect(step("verify").note).toContain("not the controller metrics");
  });

  it("stores the stream address and the Authorization line in the Secret", () => {
    const [secret] = loadAll(manifest(step("secret").code!.raw)) as {
      kind: string;
      stringData: { address: string; headers: string };
    }[];
    expect(secret.kind).toBe("Secret");
    expect(secret.stringData.address).toBe("https://o2.example.com/api/acme/flux_events/_json");
    expect(secret.stringData.headers).toBe("Authorization: Basic dGVzdEB0b2tlbg==\n");
  });

  it("masks the token on screen and keeps it in the copied command", () => {
    const code = step("secret").code!;
    expect(code.raw).toContain("Basic dGVzdEB0b2tlbg==");
    expect(code.masked).not.toContain("dGVzdEB0b2tlbg==");
  });

  it("sends info events from every Flux kind through a generic Provider", () => {
    const [provider, alert] = loadAll(manifest(step("provider").code!.raw)) as {
      apiVersion: string;
      kind: string;
      spec: Record<string, unknown>;
    }[];
    expect(provider.apiVersion).toBe("notification.toolkit.fluxcd.io/v1");
    expect(provider.spec).toEqual({ type: "generic", secretRef: { name: "openobserve" } });
    expect(alert.apiVersion).toBe("notification.toolkit.fluxcd.io/v1");
    expect(alert.kind).toBe("Alert");
    expect(alert.spec.eventSeverity).toBe("info");
    expect(alert.spec.providerRef).toEqual({ name: "openobserve" });
    expect(alert.spec.eventSources).toEqual(FLUX_KINDS.map((kind) => ({ kind, name: "*" })));
  });

  it("warns about the namespace scope and the five-minute rate limit", () => {
    const note = step("provider").note as string;
    expect(note).toContain("namespace");
    expect(note).toContain("five minutes");
  });

  it("only checks the controller annotations, in flux-system on port 8080", () => {
    const code = step("check-annotations").code!.raw;
    expect(code.split("\n")).toHaveLength(4);
    expect(code).toContain("kubectl -n flux-system get deployment source-controller");
    expect(code).not.toContain("patch");
  });

  it("links Flux's monitoring guide for gotk_resource_info", () => {
    expect(card().docLinks!.map((l) => l.url)).toEqual([
      "https://fluxcd.io/flux/monitoring/metrics/",
    ]);
    expect(step("verify").note).toContain("kube-state-metrics");
  });
});
