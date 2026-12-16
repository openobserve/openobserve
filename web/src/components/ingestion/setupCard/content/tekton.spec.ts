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
import enUS from "@/locales/languages/en-US.json";
import tektonCard from "./tekton";
import { getDataSourceCard } from "../registry";

const SUBS = { url: "https://o2.example.com", org: "acme", token: btoa("test@token") };
const card = () => tektonCard(SUBS, gt);
const step = (id: string) => card().steps.find((s) => s.id === id)!;

describe("tektonCard", () => {
  it("is registered under the tekton slug", () => {
    expect(getDataSourceCard("tekton", SUBS, gt)?.provider.id).toBe("tekton");
  });

  it("runs annotate then verify, with only the annotate note and no token note", () => {
    expect(card().steps.map((s) => s.id)).toEqual(["annotate", "verify"]);
    expect(step("annotate").note).toBe(enUS.cicdSources.shared.annotateNote);
  });

  it("annotates the tekton-pipelines-controller Deployment for a scrape of port 9090", () => {
    const raw = step("annotate").code!.raw;
    expect(raw).toContain(
      "kubectl -n tekton-pipelines patch deployment tekton-pipelines-controller --type merge",
    );
    expect(raw).toContain('"prometheus.io/scrape":"true","prometheus.io/port":"9090"');
  });

  it("anchors the metrics first-event check on the tekton_pipelines_controller_ prefix", () => {
    expect(step("verify").detectionAnchor).toBe(true);
    expect(card().detect).toEqual({
      streamType: "metrics",
      match: "keyword",
      streamName: "tekton_pipelines_controller_",
      filter: "",
    });
  });
});
