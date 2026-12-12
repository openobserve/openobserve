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
import { load } from "js-yaml";
import { gt } from "@/types/i18n";
import buildkiteCard from "./buildkite";
import { getDataSourceCard } from "../registry";
import { cicdTokenNote } from "./cicdShared";

const SUBS = { url: "https://o2.example.com", org: "acme", token: btoa("test@token") };
const card = () => buildkiteCard(SUBS, gt);
const step = (id: string) => card().steps.find((s) => s.id === id)!;
const variant = (id: string) => step("enable").variants!.find((v) => v.id === id)!;

describe("buildkiteCard", () => {
  it("is registered under the buildkite slug", () => {
    expect(getDataSourceCard("buildkite", SUBS, gt)?.provider.id).toBe("buildkite");
  });

  it("starts with the token note and ends on the traces check", () => {
    const c = card();
    expect(c.steps.map((s) => s.id)).toEqual(["environment", "enable", "metrics", "verify"]);
    expect(c.steps[0].note).toBe(cicdTokenNote(gt, SUBS));
    expect(step("verify").detectionAnchor).toBe(true);
    expect(c.detect).toEqual({
      streamType: "traces",
      streamName: "buildkite",
      filter: "trace_id IS NOT NULL",
    });
  });

  it("sets HTTP protobuf and a header variable per signal, each with Authorization and stream-name", () => {
    const lines = step("environment").code!.raw.split("\n");
    expect(lines).toEqual([
      "OTEL_EXPORTER_OTLP_ENDPOINT=https://o2.example.com/api/acme",
      "OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf",
      "OTEL_EXPORTER_OTLP_TRACES_HEADERS=Authorization=Basic%20dGVzdEB0b2tlbg==,stream-name=buildkite",
      "OTEL_EXPORTER_OTLP_LOGS_HEADERS=Authorization=Basic%20dGVzdEB0b2tlbg==,stream-name=buildkite",
    ]);
    expect(step("environment").code!.masked).not.toContain("dGVzdEB0b2tlbg==");
  });

  it("uses each agent major version's tracing flag, plus --job-logs-otlp", () => {
    expect(variant("v4").code.raw).toBe(
      "buildkite-agent start --opentelemetry-tracing --job-logs-otlp",
    );
    expect(variant("v3").code.raw).toBe(
      "buildkite-agent start --tracing-backend=opentelemetry --job-logs-otlp",
    );
    expect(variant("v3").note).toContain("v3.135.0");
    expect(variant("v4").note).toContain("BUILDKITE_OPENTELEMETRY_TRACING");
    expect(variant("v3").note).toContain("BUILDKITE_TRACING_BACKEND");
  });

  it("runs buildkite-agent-metrics with its opentelemetry backend and Authorization only", () => {
    const raw = step("metrics").code!.raw;
    expect(raw).toContain(
      "export OTEL_EXPORTER_OTLP_HEADERS=Authorization=Basic%20dGVzdEB0b2tlbg==",
    );
    expect(raw).not.toContain("stream-name");
    expect(raw).toContain("buildkite-agent-metrics --backend opentelemetry --token");
  });

  it("offers a collector config that holds the token, listens on all interfaces and parses", () => {
    const code = card().extras!.advanced!.code;
    const config = load(code.raw) as any;
    expect(config.receivers.otlp.protocols.http.endpoint).toBe("0.0.0.0:4318");
    expect(config.exporters["otlphttp/openobserve"]).toEqual({
      endpoint: "https://o2.example.com/api/acme",
      headers: { Authorization: "Basic dGVzdEB0b2tlbg==", "stream-name": "buildkite" },
    });
    expect(Object.keys(config.service.pipelines)).toEqual(["traces", "logs"]);
    expect(code.masked).not.toContain("dGVzdEB0b2tlbg==");
  });

  it("warns that jobs inherit the agent environment and that webhooks are not offered", () => {
    expect(gt("cicdSources.buildkite.environmentDesc")).toContain("pull requests from forks");
    expect(gt("cicdSources.buildkite.verifyNote")).toContain("webhooks are not offered");
    expect(gt("cicdSources.buildkite.enableNote")).toContain("exported in full");
  });

  it("resolves every string it shows", () => {
    const c = card();
    const texts = [c.provider.tagline, c.extras?.fixTitle, c.extras?.fixBody].map(String);
    texts.push(...c.steps.map((s) => String(s.note ?? "")));
    texts.push(...(c.extras?.troubleshooting ?? []).flatMap((q) => [String(q.q), String(q.a)]));
    for (const text of texts) expect(text).not.toContain("cicdSources.");
  });
});
