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
import { gt } from "@/types/i18n";
import {
  cicdCollectorExporter,
  cicdCollectorRunStep,
  cicdOtlpEnv,
  cicdWriteConfigVariants,
  cicdPodAnnotationStep,
  cicdTokenNote,
  cicdWebhookTarget,
} from "./cicdShared";
import { COLLECTOR_VERSION } from "./otelShared";
import { applySubs } from "../subs";

const SUBS = { url: "https://o2.example.com", org: "acme", token: btoa("test@token") };

describe("cicdShared", () => {
  it("states the one-token-per-source note", () => {
    const note = cicdTokenNote(gt, SUBS);
    expect(note).toContain("one organization ingestion token");
    expect(note).toContain("Manage tokens");
    expect(note).toContain("cannot read");
  });

  describe("cicdTokenNote credential kinds", () => {
    const withValue = (value: string) => ({ ...SUBS, token: btoa(`me@example.com:${value}`) });

    it("keeps the plain note for an org ingestion token", () => {
      expect(cicdTokenNote(gt, withValue("o2oi_abc:def"))).toContain("cannot read");
    });

    it("warns about the personal passcode for any other credential", () => {
      const note = cicdTokenNote(gt, withValue("passcode123"));
      expect(note).toContain("personal passcode");
      expect(note).not.toContain("read your data");
      expect(note).toContain("cannot be revoked for this source alone");
      expect(note).toContain("Manage tokens");
    });

    it("stays quiet while the token is not loaded", () => {
      expect(cicdTokenNote(gt, { ...SUBS, token: "" })).toContain("cannot read");
    });
  });

  describe("cicdWebhookTarget", () => {
    it("builds the _json URL and Authorization header, masking only the header token", () => {
      const target = cicdWebhookTarget(SUBS, "gitlab_events");
      expect(target.url).toBe("https://o2.example.com/api/acme/gitlab_events/_json");
      expect(target.header).toBe("Authorization: Basic dGVzdEB0b2tlbg==");
      expect(target.headerMasked).toMatch(/^Authorization: Basic dGVz.*bg==$/);
      expect(target.headerMasked).not.toBe(target.header);
    });
  });

  describe("cicdCollectorExporter", () => {
    it("adds stream-name only when a stream is given", () => {
      const withStream = cicdCollectorExporter("github");
      expect(withStream).toBe(`  otlphttp/openobserve:
    endpoint: {url}/api/{org}
    headers:
      Authorization: Basic {token}
      stream-name: github`);
      expect(cicdCollectorExporter()).not.toContain("stream-name");
    });

    it("takes an exporter name so one config can hold two", () => {
      expect(cicdCollectorExporter(undefined, "otlphttp/openobserve-metrics")).toContain(
        "  otlphttp/openobserve-metrics:",
      );
    });

    it("fills the placeholders the way writeConfigVariants does", () => {
      const out = applySubs(cicdCollectorExporter("github"), SUBS);
      expect(out).toContain("endpoint: https://o2.example.com/api/acme");
      expect(out).toContain("Authorization: Basic dGVzdEB0b2tlbg==");
    });
  });

  describe("cicdWriteConfigVariants", () => {
    it("makes config.yaml owner-only before writing it, in raw and masked, bash only", () => {
      const variants = cicdWriteConfigVariants("a: {token}", SUBS);
      for (const v of variants) {
        if (v.code.lang === "bash") {
          expect(v.code.raw.startsWith("touch config.yaml && chmod 600 config.yaml\ncat >")).toBe(
            true,
          );
          expect(v.code.masked!.startsWith("touch config.yaml && chmod 600 config.yaml\n")).toBe(
            true,
          );
        } else {
          expect(v.code.raw).not.toContain("chmod");
        }
      }
      expect(variants.some((v) => v.code.lang === "powershell")).toBe(true);
    });
  });

  describe("cicdOtlpEnv", () => {
    it("repeats Authorization in each per-signal headers variable and keeps metrics generic", () => {
      const env = cicdOtlpEnv({ traces: "buildkite", logs: "buildkite", metrics: true }).split(
        "\n",
      );
      expect(env).toEqual([
        "OTEL_EXPORTER_OTLP_ENDPOINT={url}/api/{org}",
        "OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf",
        "OTEL_EXPORTER_OTLP_TRACES_HEADERS=Authorization=Basic%20{token},stream-name=buildkite",
        "OTEL_EXPORTER_OTLP_LOGS_HEADERS=Authorization=Basic%20{token},stream-name=buildkite",
        "OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic%20{token}",
      ]);
    });

    it("emits only the requested signals", () => {
      const env = cicdOtlpEnv({ traces: "circleci" });
      expect(env).toContain("OTEL_EXPORTER_OTLP_TRACES_HEADERS=");
      expect(env).not.toContain("LOGS_HEADERS");
      expect(env).not.toContain("OTEL_EXPORTER_OTLP_HEADERS");
    });
  });

  describe("cicdCollectorRunStep", () => {
    it("offers the binary and a Docker run that publishes the receiver port", () => {
      const step = cicdCollectorRunStep(gt, 19418);
      const docker = step.variants!.find((v) => v.id === "docker")!;
      expect(step.variants!.map((v) => v.id)).toEqual(["binary", "windows", "docker"]);
      expect(docker.code!.raw).toContain('--user "$(id -u):$(id -g)"');
      expect(docker.code!.raw).toContain("-p 19418:19418");
      expect(docker.code!.raw).toContain(
        `otel/opentelemetry-collector-contrib:${COLLECTOR_VERSION}`,
      );
      expect(docker.code!.raw).toContain("config.yaml:/etc/otelcol-contrib/config.yaml:ro");
      expect(step.note).toContain("19418");
    });
  });

  describe("cicdPodAnnotationStep", () => {
    const workloads = [
      { kind: "statefulset" as const, name: "argocd-application-controller", port: 8082 },
      { kind: "deployment" as const, name: "argocd-server", port: 8083 },
    ];

    it("prints one kubectl patch per workload with the scrape annotations", () => {
      const step = cicdPodAnnotationStep(gt, { namespace: "argocd", workloads });
      const [first, second] = step.code!.raw.split("\n");
      expect(first).toBe(
        `kubectl -n argocd patch statefulset argocd-application-controller --type merge -p '{"spec":{"template":{"metadata":{"annotations":{"prometheus.io/scrape":"true","prometheus.io/port":"8082"}}}}}'`,
      );
      expect(second).toContain("patch deployment argocd-server");
      expect(second).toContain('"prometheus.io/port":"8083"');
      expect(step.code!.raw).not.toContain("prometheus.io/path");
      expect(step.note).toContain("GitOps");
    });

    it("adds path and scheme when given", () => {
      const step = cicdPodAnnotationStep(gt, {
        namespace: "argo",
        workloads: [{ kind: "deployment", name: "workflow-controller", port: 9090 }],
        path: "/metrics",
        scheme: "https",
      });
      const patch = JSON.parse(step.code!.raw.match(/-p '(.*)'$/)![1]);
      expect(patch.spec.template.metadata.annotations).toEqual({
        "prometheus.io/scrape": "true",
        "prometheus.io/port": "9090",
        "prometheus.io/path": "/metrics",
        "prometheus.io/scheme": "https",
      });
    });

    it("prints a read-only check when checkOnly is set", () => {
      const step = cicdPodAnnotationStep(gt, {
        namespace: "flux-system",
        workloads: [{ kind: "deployment", name: "source-controller", port: 8080 }],
        checkOnly: true,
      });
      expect(step.id).toBe("check-annotations");
      expect(step.code!.raw).toBe(
        "kubectl -n flux-system get deployment source-controller -o jsonpath='{.spec.template.metadata.annotations}{\"\\n\"}'",
      );
      expect(step.code!.raw).not.toContain("patch");
    });
  });
});
