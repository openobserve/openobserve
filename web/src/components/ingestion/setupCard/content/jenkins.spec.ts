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
import jenkinsCard from "./jenkins";
import { getDataSourceCard } from "../registry";
import { cicdTokenNote } from "./cicdShared";

// A "~" in the email puts a "+" in the base64, which is what the encoding must survive.
const TOKEN = btoa("ab~@acme.io:o2oi_secretvalue");
const SUBS = { url: "https://o2.example.com", org: "acme", token: TOKEN };
const card = (subs = SUBS) => jenkinsCard(subs, gt);
const step = (id: string, subs = SUBS) => card(subs).steps.find((s) => s.id === id)!;
const variant = (id: string, subs = SUBS) =>
  (
    step("configure", subs).variants as { id: string; code: { raw: string; masked?: string } }[]
  ).find((v) => v.id === id)!.code;
const properties = (text: string) =>
  Object.fromEntries(
    text
      .split("\n")
      .filter((l) => /^otel\./.test(l.trim()))
      .map((l) => [
        l.trim().slice(0, l.trim().indexOf("=")),
        l.trim().slice(l.trim().indexOf("=") + 1),
      ]),
  );

describe("jenkinsCard", () => {
  it("is registered under the jenkins slug", () => {
    expect(TOKEN).toContain("+");
    expect(getDataSourceCard("jenkins", SUBS, gt)?.provider.id).toBe("jenkins");
  });

  it("walks install, configure, the optional console logs and the traces check", () => {
    const c = card();
    expect(c.steps.map((s) => s.id)).toEqual(["install", "configure", "logs", "verify"]);
    expect(c.steps[0].note).toBe(cicdTokenNote(gt, SUBS));
    expect(step("logs").collapsed).toBe(true);
    expect(step("logs").notProvenByDetect).toBe(true);
    expect(step("verify").detectionAnchor).toBe(true);
    expect(step("verify").completeOn).toBe("detect");
    expect(c.detect).toEqual({
      streamType: "traces",
      streamName: "jenkins",
      filter: "trace_id IS NOT NULL",
    });
  });

  it("gives the UI fields with No Authentication and the OTLP endpoint", () => {
    const raw = variant("ui").raw;
    expect(raw).toContain("OTLP Endpoint: https://o2.example.com/api/acme");
    expect(raw).toContain("Authentication: No Authentication");
    expect(raw).toContain("Service name: jenkins");
  });

  it("percent-encodes the whole header value, so a + in the token survives the Java SDK", () => {
    const props = properties(variant("ui").raw);
    const auth = `Authorization=${encodeURIComponent(`Basic ${TOKEN}`)}`;
    expect(props["otel.exporter.otlp.protocol"]).toBe("http/protobuf");
    expect(props["otel.exporter.otlp.traces.headers"]).toBe(`${auth},stream-name=jenkins`);
    expect(props["otel.exporter.otlp.logs.headers"]).toBe(`${auth},stream-name=jenkins`);
    expect(props["otel.exporter.otlp.metrics.headers"]).toBe(auth);
    expect(props["otel.instrumentation.jenkins.web.enabled"]).toBe("false");
    expect(variant("ui").raw).not.toContain("+");
    expect(decodeURIComponent(auth.slice("Authorization=".length))).toBe(`Basic ${TOKEN}`);
  });

  it("prints Configuration as Code that parses and holds the same properties", () => {
    const doc = parse(variant("jcasc").raw).unclassified.openTelemetry;
    expect(doc.endpoint).toBe("https://o2.example.com/api/acme");
    expect(doc.authentication).toBe("noAuthentication");
    expect(doc.serviceName).toBe("jenkins");
    expect(properties(doc.configurationProperties)).toEqual(properties(variant("ui").raw));
  });

  it("masks the token in both variants and keeps the raw copy intact", () => {
    for (const id of ["ui", "jcasc"]) {
      const code = variant(id);
      expect(code.masked).not.toContain(TOKEN.slice(4, -4));
      expect(code.masked).toContain("•");
      expect(code.masked).toContain(encodeURIComponent(TOKEN.slice(0, 4)));
      expect(code.raw).toContain(encodeURIComponent(TOKEN));
    }
  });

  it("adds the console logs exporter together with the disk mirror", () => {
    expect(properties(step("logs").code!.raw)).toEqual({
      "otel.logs.exporter": "otlp",
      "otel.logs.mirror_to_disk": "true",
    });
  });

  it("names the caveats and what the check does not cover", () => {
    expect(gt("cicdSources.jenkins.installDesc")).toContain("2.516.3");
    expect(gt("cicdSources.jenkins.configureNote")).toContain("No Authentication");
    expect(gt("cicdSources.jenkins.configureNote")).toContain("Jenkins administrator");
    expect(gt("cicdSources.jenkins.logsNote")).toContain("every agent");
    expect(gt("cicdSources.jenkins.configureNote")).toContain("every build agent");
    expect(gt("cicdSources.jenkins.verifyDesc")).toContain("does not check logs or metrics");
    expect(card().extras?.troubleshooting).toHaveLength(3);
  });

  it("resolves every string it shows", () => {
    const c = card();
    const texts = [c.provider.tagline].map(String);
    texts.push(...c.steps.map((s) => String(s.note ?? "")));
    texts.push(...(c.extras?.troubleshooting ?? []).flatMap((q) => [String(q.q), String(q.a)]));
    for (const text of texts) expect(text).not.toContain("cicdSources.");
  });
});
