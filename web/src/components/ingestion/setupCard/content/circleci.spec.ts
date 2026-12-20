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
import circleciCard from "./circleci";
import { getDataSourceCard } from "../registry";
import { cicdTokenNote } from "./cicdShared";

const SUBS = { url: "https://o2.example.com", org: "acme", token: btoa("test@token") };
const card = () => circleciCard(SUBS, gt);
const step = (id: string) => card().steps.find((s) => s.id === id)!;

describe("circleciCard", () => {
  it("is registered under the circleci slug", () => {
    expect(getDataSourceCard("circleci", SUBS, gt)?.provider.id).toBe("circleci");
  });

  it("starts with the token note, then the UI and API paths, and ends on the traces check", () => {
    const c = card();
    expect(c.steps.map((s) => s.id)).toEqual(["exporter", "api", "verify"]);
    expect(c.steps[0].note).toBe(cicdTokenNote(gt, SUBS));
    expect(step("verify").detectionAnchor).toBe(true);
    expect(c.detect).toEqual({
      streamType: "traces",
      streamName: "circleci",
      filter: "trace_id IS NOT NULL",
    });
  });

  it("gives the exporter fields with the full traces URL, since CircleCI uses a given path as is", () => {
    const code = step("exporter").code!;
    expect(code.raw).toBe(
      [
        "Protocol: http",
        "Endpoint: https://o2.example.com/api/acme/v1/traces",
        "Authorization: Basic dGVzdEB0b2tlbg==",
        "stream-name: circleci",
      ].join("\n"),
    );
    expect(code.masked).not.toContain("dGVzdEB0b2tlbg==");
  });

  it("prints an API call whose body is valid JSON for POST /api/v2/otel/exporters", () => {
    const code = step("api").code!;
    expect(code.raw).toContain("-X POST");
    expect(code.raw).toContain("'https://circleci.com/api/v2/otel/exporters'");
    expect(code.raw).toContain('"Circle-Token: <CircleCI personal API token>"');
    const body = code.raw.match(/-d '(.*)' \\/)![1];
    expect(JSON.parse(body)).toEqual({
      org_id: "<CircleCI org ID>",
      endpoint: "https://o2.example.com/api/acme/v1/traces",
      protocol: "http",
      headers: { Authorization: "Basic dGVzdEB0b2tlbg==", "stream-name": "circleci" },
    });
    expect(code.masked).not.toContain("dGVzdEB0b2tlbg==");
  });

  it("names the caveats and the stream the check does not cover", () => {
    expect(gt("cicdSources.circleci.exporterDesc")).toContain("cloud only");
    expect(gt("cicdSources.circleci.exporterDesc")).toContain("organization admin");
    expect(gt("cicdSources.circleci.verifyDesc")).toContain("CircleCI Pipelines");
    expect(gt("cicdSources.circleci.verifyNote")).toContain("traces only");
    expect(card().extras?.troubleshooting).toHaveLength(3);
  });

  it("resolves every string it shows", () => {
    const c = card();
    const texts = [c.provider.tagline, c.extras?.fixTitle, c.extras?.fixBody].map(String);
    texts.push(...c.steps.map((s) => String(s.note ?? "")));
    texts.push(...(c.extras?.troubleshooting ?? []).flatMap((q) => [String(q.q), String(q.a)]));
    for (const text of texts) expect(text).not.toContain("cicdSources.");
  });
});
