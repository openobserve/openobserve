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

import { describe, expect, it, vi } from "vitest";
import config from "@/aws-exports";
import { buildFeatureGateContext } from "@/utils/enterpriseFeatures";
import {
  AI_OBSERVABILITY_SECTIONS,
  useAIObservabilityRouteChildren,
} from "./useAIObservabilityRoutes";
import { aiSectionAccess } from "./useOnlineEvalsGate";

vi.mock("@/utils/zincutils", () => ({ routeGuard: vi.fn() }));
vi.mock("@/aws-exports", () => ({ default: { isEnterprise: "false", isCloud: "false" } }));

describe("useAIObservabilityRouteChildren — online evaluations gate", () => {
  const children = useAIObservabilityRouteChildren();
  const namesWhere = (requiresOnlineEvals: boolean) =>
    children
      .filter((r) => r.name && !r.redirect && !!r.meta?.requiresOnlineEvals === requiresOnlineEvals)
      .map((r) => r.name);

  // Each of these reads an API the server registers only with O2_EVAL_ENABLED.
  it("marks every evaluation page and its sub-routes", () => {
    expect(namesWhere(true)).toEqual([
      "aiDiscovery",
      "aiQueues",
      "aiQueueDetail",
      "aiQueueWorkbench",
      "aiDatasets",
      "aiDatasetDetail",
      "aiEvaluations",
      "aiExperiments",
      "aiExperimentCreate",
      "aiExperimentCompare",
      "aiExperimentDetail",
      "aiRemoteTasks",
      "aiRemoteTaskCreate",
      "aiRemoteTaskEdit",
      "aiRemoteTaskDetail",
      "aiPlayground",
      // `/providers` is registered only with evaluations on.
      "llmProviders",
    ]);
  });

  it("leaves Monitor, Prompts, Agent Mapping and Model Pricing alone — their APIs do not depend on evaluations", () => {
    expect(namesWhere(false)).toEqual([
      "aiLLMInsights",
      "aiSessions",
      "aiUsers",
      "aiBudgets",
      "aiAgentGraph",
      "aiAgentBehavior",
      "aiPrompts",
      "aiPromptCreate",
      "aiPromptVersionCreate",
      "modelPricing",
      "modelPricingGaps",
      "modelPricingEditor",
      "genAiAgentMapping",
      // Nested in the shell so the rail stays while drilling into a session.
      "aiSessionDetails",
    ]);
  });
});

describe("useAIObservabilityRouteChildren — tab titles", () => {
  const children = useAIObservabilityRouteChildren();

  it("titles each tab of the shared evaluations route by the rail item that lists it", () => {
    const evaluations = children.find((r) => r.name === "aiEvaluations")!;
    expect(evaluations.meta?.titleKeyByTab).toEqual({
      quality: "aiObservability.nav.evaluations",
      jobs: "aiObservability.nav.evaluations",
      scorers: "aiObservability.nav.scorers",
      scoreConfigs: "aiObservability.nav.scorers",
    });
  });

  it("gives a route that only one rail item uses no per-tab titles", () => {
    expect(children.find((r) => r.name === "aiExperiments")!.meta?.titleKeyByTab).toBeUndefined();
  });
});

describe("useAIObservabilityRouteChildren — OSS model pricing", () => {
  it("lets an OSS build into the model pricing pages instead of the locked page", () => {
    const children = useAIObservabilityRouteChildren();
    for (const name of ["modelPricing", "modelPricingGaps", "modelPricingEditor"]) {
      const route = children.find((r) => r.name === name)!;
      const next = vi.fn();
      (route.beforeEnter as ((to: unknown, from: unknown, next: unknown) => void) | undefined)?.(
        { query: {}, fullPath: `/ai/${name}` },
        {},
        next,
      );
      expect(next, name).not.toHaveBeenCalledWith(
        expect.objectContaining({ name: "enterpriseFeatureLocked" }),
      );
    }
  });
});

describe("aiSectionAccess", () => {
  const section = (key: string) => AI_OBSERVABILITY_SECTIONS.find((s) => s.key === key)!;
  const access = (
    target: ReturnType<typeof section>,
    zoConfig: Record<string, any> | undefined,
    featureContext = buildFeatureGateContext(zoConfig),
  ) => aiSectionAccess(target, zoConfig, featureContext);
  const edition = (isEnterprise: boolean, isCloud = false) => {
    config.isEnterprise = isEnterprise ? "true" : "false";
    config.isCloud = isCloud ? "true" : "false";
  };

  it("lists an ungated section in every edition", () => {
    for (const [ent, cloud] of [
      [false, false],
      [true, false],
      [false, true],
    ]) {
      edition(ent, cloud);
      expect(access(section("sessions"), {})).toEqual({ visible: true });
    }
  });

  it("hides an edition-gated section on OSS and lists it unlocked on enterprise and cloud", () => {
    edition(false);
    expect(access(section("agentGraph"), {}).visible).toBe(false);
    edition(true);
    expect(access(section("agentGraph"), {})).toMatchObject({
      visible: true,
      locked: false,
    });
    edition(false, true);
    expect(access(section("agentGraph"), {}).visible).toBe(true);
  });

  it("drops evaluation sections until online_evals_enabled is on, on enterprise and cloud", () => {
    for (const [ent, cloud] of [
      [true, false],
      [false, true],
    ]) {
      edition(ent, cloud);
      expect(access(section("datasets"), {})).toEqual({ visible: false });
      expect(access(section("datasets"), { online_evals_enabled: false })).toEqual({
        visible: false,
      });
      expect(access(section("datasets"), { online_evals_enabled: true }).visible).toBe(true);
    }
  });

  it("lists a section behind a config flag only while that flag is exactly true", () => {
    edition(false);
    const pricing = section("modelPricing");
    expect(access(pricing, {}).visible).toBe(false);
    expect(access(pricing, { model_pricing_enabled: "true" }).visible).toBe(false);
    expect(access(pricing, { model_pricing_enabled: true })).toEqual({ visible: true });
    expect(access(pricing, undefined).visible).toBe(false);
  });

  it("applies both the eval gate and the config flag to Agent Mapping and LLM providers", () => {
    edition(true);
    for (const key of ["llmProviders", "agentMapping"]) {
      expect(access(section(key), { online_evals_enabled: false }).visible).toBe(false);
      expect(access(section(key), { online_evals_enabled: true }).visible).toBe(true);
    }
  });

  it("takes the edition from an explicit feature context when one is passed", () => {
    edition(true);
    expect(
      access(section("agentGraph"), {}, { isEnterprise: false, isCloud: false, rbac: true })
        .visible,
    ).toBe(false);
  });
});
