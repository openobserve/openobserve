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
import argoWorkflowsCard from "./argoWorkflows";
import { getDataSourceCard } from "../registry";

const SUBS = { url: "https://o2.example.com", org: "acme", token: btoa("test@token") };
const card = () => argoWorkflowsCard(SUBS, gt);
const step = (id: string) => card().steps.find((s) => s.id === id)!;

describe("argoWorkflowsCard", () => {
  it("is registered under the argoWorkflows slug", () => {
    expect(getDataSourceCard("argoWorkflows", SUBS, gt)?.provider.id).toBe("argo-workflows");
  });

  it("runs config, annotate, verify, with no token note because no snippet prints a credential", () => {
    expect(card().steps.map((s) => s.id)).toEqual(["metrics-config", "annotate", "verify"]);
    expect(step("metrics-config").note).toBeUndefined();
  });

  it("turns metrics on over plain HTTP at 9090, for kubectl and Helm", () => {
    const [kubectl, helm] = step("metrics-config").variants!;
    expect(kubectl.code!.raw).toContain("patch configmap workflow-controller-configmap");
    expect(kubectl.code!.raw).toContain(
      '"metricsConfig":"enabled: true\\nport: 9090\\nsecure: false\\n"',
    );
    expect(helm.code!.raw).toBe(
      'controller:\n  podAnnotations:\n    prometheus.io/scrape: "true"\n    prometheus.io/port: "9090"\n  metricsConfig:\n    enabled: true\n    port: 9090\n    secure: false',
    );
    expect(enUS.cicdSources.argoWorkflows.metricsDesc).toContain("unencrypted");
  });

  it("annotates the workflow-controller Deployment for a scrape of port 9090", () => {
    const raw = step("annotate").code!.raw;
    expect(raw).toContain("kubectl -n argo patch deployment workflow-controller --type merge");
    expect(raw).toContain('"prometheus.io/scrape":"true","prometheus.io/port":"9090"');
    expect(raw).not.toContain("prometheus.io/path");
  });

  it("anchors the metrics first-event check on the argo_workflows_ prefix", () => {
    expect(step("verify").detectionAnchor).toBe(true);
    expect(card().detect).toEqual({
      streamType: "metrics",
      match: "keyword",
      streamName: "argo_workflows_",
      filter: "",
    });
  });
});
