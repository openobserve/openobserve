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
import { getDataSourceCard } from "../registry";

const SUBS = { url: "https://o2.example.com", org: "acme", token: btoa("test@token") };

const CARDS = [
  ["jenkins", "jenkins", "traces", "jenkins"],
  ["github", "github", "traces", "github"],
  ["gitlab", "gitlab", "logs", "gitlab_events"],
  ["circleci", "circleci", "traces", "circleci"],
  ["buildkite", "buildkite", "traces", "buildkite"],
  ["azureDevops", "azure-devops", "logs", "azure_devops_events"],
  ["argocd", "argocd", "logs", "argocd_events"],
  ["argoRollouts", "argo-rollouts", "logs", "argo_rollouts_events"],
  ["argoWorkflows", "argo-workflows", "metrics", "argo_workflows_"],
  ["fluxcd", "fluxcd", "logs", "flux_events"],
  ["tekton", "tekton", "metrics", "tekton_pipelines_controller_"],
  ["ansible", "ansible", "traces", "ansible"],
  ["terraform", "terraform", "logs", "terraform"],
] as const;

describe.each(CARDS)("CI/CD card %s", (slug, id, streamType, streamName) => {
  const card = () => getDataSourceCard(slug, SUBS, gt)!;

  it("is registered with its provider id and first-event check", () => {
    expect(card().provider.id).toBe(id);
    expect(card().detect?.streamType).toBe(streamType);
    expect(card().detect?.streamName).toBe(streamName);
    expect(card().detect?.match === "keyword").toBe(streamType === "metrics");
  });

  it("lists the signals it captures, so the AI cost badge does not show", () => {
    expect(card().provider.metaBadges?.length).toBeGreaterThan(0);
    expect(card().provider.metaBadges).toContain(gt(`common.${streamType}`));
  });

  it("resolves its tagline and points at its docs page", () => {
    expect(card().provider.tagline).not.toContain("cicdSources.");
    expect(card().docUrl).toMatch(
      /^https:\/\/openobserve\.ai\/docs\/integration\/devops\/[a-z-]+\/$/,
    );
  });
});
