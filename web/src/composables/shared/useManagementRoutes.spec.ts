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

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import useManagementRoutes from "./useManagementRoutes";
import { featureState, routeLockedFeature } from "@/utils/featureGate";
import config from "@/aws-exports";
import { routeGuard } from "@/utils/zincutils";
import enLocale from "@/locales/languages/en-US.json";
import store from "@/stores";

/** Every `meta.titleKey` in a route tree, children included. */
const collectTitleKeys = (routes: any[]): string[] =>
  routes.flatMap((route) => [
    ...(route?.meta?.titleKey ? [route.meta.titleKey] : []),
    ...collectTitleKeys(route?.children ?? []),
  ]);

const enMessage = (key: string) =>
  key.split(".").reduce<any>((node, part) => node?.[part], enLocale);

// Mock the config module
vi.mock("@/aws-exports", () => ({
  default: {
    isEnterprise: "false",
    isCloud: "false",
  },
}));

vi.mock("@/stores", () => ({
  default: { state: { zoConfig: {} as Record<string, unknown> } },
}));

// Mock the routeGuard function
vi.mock("@/utils/zincutils", () => ({
  routeGuard: vi.fn(),
}));

// Mock dynamic imports
vi.mock("@/components/settings/index.vue", () => ({
  default: {},
}));

vi.mock("@/components/alerts/TemplateList.vue", () => ({
  default: {},
}));

vi.mock("@/components/alerts/AlertsDestinationList.vue", () => ({
  default: {},
}));

describe("useManagementRoutes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Reset config to default values
    config.isEnterprise = "false";
    config.isCloud = "false";
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe("Basic Functionality", () => {
    it("should be a function", () => {
      expect(typeof useManagementRoutes).toBe("function");
    });

    it("should return an array", () => {
      const routes = useManagementRoutes();
      expect(Array.isArray(routes)).toBe(true);
    });

    // Settings + the shared locked-feature redirect target + the Enterprise
    // Features page (all always registered — see the tests below).
    it("should return exactly three top-level routes", () => {
      const routes = useManagementRoutes();
      expect(routes).toHaveLength(3);
    });

    it("should return routes with settings as the main route", () => {
      const routes = useManagementRoutes();
      expect(routes[0].path).toBe("settings");
      expect(routes[0].name).toBe("settings");
    });

    it("should have settings route with correct meta properties", () => {
      const routes = useManagementRoutes();
      expect(routes[0].meta).toEqual({ keepAlive: true, titleKey: "menu.settings" });
    });

    it("should have settings route with component defined", () => {
      const routes = useManagementRoutes();
      expect(routes[0].component).toBeDefined();
    });

    it("should have settings route with beforeEnter hook", () => {
      const routes = useManagementRoutes();
      expect(typeof routes[0].beforeEnter).toBe("function");
    });

    it("should call routeGuard in settings beforeEnter hook", () => {
      const routes = useManagementRoutes();
      const mockTo = { path: "/settings" };
      const mockFrom = { path: "/" };
      const mockNext = vi.fn();

      routes[0].beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should have children array in settings route", () => {
      const routes = useManagementRoutes();
      expect(Array.isArray(routes[0].children)).toBe(true);
    });

    it("should have at least 4 base children routes", () => {
      const routes = useManagementRoutes();
      expect(routes[0].children.length).toBeGreaterThanOrEqual(4);
    });

    // Bare /settings never lands; the record redirects to general and the query must survive the hop.
    it("should redirect settings to general, preserving the query", () => {
      const routes = useManagementRoutes();
      expect(routes[0].redirect({ query: { org_identifier: "o" } })).toEqual({
        name: "general",
        query: { org_identifier: "o" },
      });
    });
  });

  describe("Base Children Routes", () => {
    let routes: any;

    beforeEach(() => {
      routes = useManagementRoutes();
    });

    it("should have general route as first child", () => {
      const generalRoute = routes[0].children.find((child: any) => child.name === "general");
      expect(generalRoute).toBeDefined();
      expect(generalRoute.path).toBe("general");
    });

    // General hosts the Danger Zone; an admin must reach it to delete an empty org.
    it("should flag the general route as allowOnEmptyData", () => {
      const generalRoute = routes[0].children.find((child: any) => child.name === "general");
      expect(generalRoute.meta?.allowOnEmptyData).toBe(true);
    });

    it("should have organizationSettings route", () => {
      const orgRoute = routes[0].children.find(
        (child: any) => child.name === "organizationSettings",
      );
      expect(orgRoute).toBeDefined();
      expect(orgRoute.path).toBe("organization");
    });

    // Notification Destinations and Templates moved to /alert-* (Reliability).
    // What is left here is a bare redirect, so old bookmarks still resolve.
    it("should redirect alert_destinations to alertDestinations, preserving the query", () => {
      const alertDestRoute = routes[0].children.find(
        (child: any) => child.path === "alert_destinations",
      );
      expect(alertDestRoute).toBeDefined();
      expect(alertDestRoute.name).toBeUndefined();
      // `action=import` opens the import view — dropping the query would break
      // every existing deep link into it.
      expect(alertDestRoute.redirect({ query: { org_identifier: "o", action: "import" } })).toEqual(
        {
          name: "alertDestinations",
          query: { org_identifier: "o", action: "import" },
        },
      );
    });

    it("should redirect templates to alertTemplates, preserving the query", () => {
      const templateRoute = routes[0].children.find((child: any) => child.path === "templates");
      expect(templateRoute).toBeDefined();
      expect(templateRoute.name).toBeUndefined();
      expect(templateRoute.redirect({ query: { org_identifier: "o", action: "import" } })).toEqual({
        name: "alertTemplates",
        query: { org_identifier: "o", action: "import" },
      });
    });

    it.each([
      ["llm_providers", "llmProviders"],
      ["gen_ai_agent_mapping", "genAiAgentMapping"],
    ])("redirects the old /settings/%s URL to %s", (path, name) => {
      const redirectRoute = routes[0].children.find((child: any) => child.path === path);
      expect(redirectRoute.name).toBeUndefined();
      expect(redirectRoute.redirect({ query: { org_identifier: "o", action: "add" } })).toEqual({
        name,
        query: { org_identifier: "o", action: "add" },
      });
    });

    it.each([
      ["query_management", "query_management"],
      ["storageSettings", "byob"],
      ["syntheticsLocations", "synthetics"],
    ])("tags %s with license feature %s", (name, key) => {
      const route = routes[0].children.find((child: any) => child.name === name);
      expect(route.meta.licenseFeature).toBe(key);
    });

    it.each(["pipelineDestinations", "correlationSettings", "nodes"])(
      "leaves %s untagged",
      (name) => {
        const route = routes[0].children.find((child: any) => child.name === name);
        expect(route.meta?.licenseFeature).toBeUndefined();
      },
    );

    it("AC-1.10 registers slack in OSS builds and sends it to General, never the locked page", () => {
      const slackRoute = routes[0].children.find((child: any) => child.name === "slack");
      expect(slackRoute).toBeDefined();
      expect(slackRoute.path).toBe("slack");
      const mockNext = vi.fn();
      slackRoute.beforeEnter({ query: { org_identifier: "default" } }, {}, mockNext);
      expect(mockNext).toHaveBeenCalledWith({
        name: "general",
        query: { org_identifier: "default" },
      });
    });

    it("should have an enterpriseFeatureLocked route registered", () => {
      const lockedRoute = routes.find((r: any) => r.name === "enterpriseFeatureLocked");
      expect(lockedRoute).toBeDefined();
      expect(lockedRoute.path).toBe("enterprise-locked");
      expect(lockedRoute.component).toBeDefined();
    });

    it("should have an enterpriseFeatures route registered", () => {
      const featuresRoute = routes.find((r: any) => r.name === "enterpriseFeatures");
      expect(featuresRoute).toBeDefined();
      expect(featuresRoute.path).toBe("enterprise-features");
      expect(featuresRoute.component).toBeDefined();
      expect(typeof featuresRoute.beforeEnter).toBe("function");
    });

    it("should have beforeEnter hook for general route", () => {
      const generalRoute = routes[0].children.find((child: any) => child.name === "general");
      expect(typeof generalRoute.beforeEnter).toBe("function");
    });

    it("should have beforeEnter hook for organizationSettings route", () => {
      const orgRoute = routes[0].children.find(
        (child: any) => child.name === "organizationSettings",
      );
      expect(typeof orgRoute.beforeEnter).toBe("function");
    });

    // The two alerting redirects carry no guard by design: they resolve to
    // /alerts/* routes, which run routeGuard themselves.

    it("should call routeGuard in general route beforeEnter", () => {
      const generalRoute = routes[0].children.find((child: any) => child.name === "general");
      const mockTo = { path: "/settings/general" };
      const mockFrom = { path: "/settings" };
      const mockNext = vi.fn();

      generalRoute.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should call routeGuard in organizationSettings route beforeEnter", () => {
      const orgRoute = routes[0].children.find(
        (child: any) => child.name === "organizationSettings",
      );
      const mockTo = { path: "/settings/organization" };
      const mockFrom = { path: "/settings" };
      const mockNext = vi.fn();

      orgRoute.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should have component defined for each non-redirect base child route", () => {
      routes[0].children
        .filter((child: any) => !child.redirect)
        .forEach((child: any) => {
          expect(child.component).toBeDefined();
        });
    });

    it("should have correct path for each base child route", () => {
      // model_pricing / model_pricing/edit are no longer base children — they moved
      // into the enterprise/cloud block (Model Pricing is enterprise/cloud-only).
      const expectedPaths = [
        "general",
        "organization",
        "alert_destinations",
        "templates",
        "alert_sources",
      ];
      const actualPaths = routes[0].children.slice(0, 5).map((child: any) => child.path);
      expect(actualPaths).toEqual(expectedPaths);
    });

    // LLM Model Pricing moved to /ai (Configure); the old URLs redirect, query included.
    it("redirects the old model pricing URLs to their /ai routes", () => {
      for (const [path, name] of [
        ["model_pricing", "modelPricing"],
        ["model_pricing/gaps", "modelPricingGaps"],
        ["model_pricing/edit", "modelPricingEditor"],
      ]) {
        const settings = routes.find((r: any) => r.children?.some((c: any) => c.path === path));
        const redirect = settings!.children.find((c: any) => c.path === path);
        expect(redirect.redirect({ query: { org_identifier: "o", id: "1" } })).toEqual({
          name,
          query: { org_identifier: "o", id: "1" },
        });
      }
      expect(routes[0].children.some((c: any) => c.name === "modelPricing")).toBe(false);
    });

    it("should have unique names for each named base child route", () => {
      // Redirect-only children are deliberately unnamed — their name belongs to
      // the /alerts/* route they point at.
      const names = routes[0].children
        .slice(0, 5)
        .filter((child: any) => !child.redirect)
        .map((child: any) => child.name);
      const uniqueNames = [...new Set(names)];
      expect(names).toHaveLength(uniqueNames.length);
    });
  });

  describe("Enterprise Routes", () => {
    beforeEach(() => {
      config.isEnterprise = "true";
      config.isCloud = "false";
    });

    it("should include enterprise routes when isEnterprise is true", () => {
      const routes = useManagementRoutes();
      expect(routes[0].children.length).toBeGreaterThan(4);
    });

    it("should have query_management route when enterprise", () => {
      const routes = useManagementRoutes();
      const queryMgmtRoute = routes[0].children.find(
        (child: any) => child.name === "query_management",
      );
      expect(queryMgmtRoute).toBeDefined();
      expect(queryMgmtRoute.path).toBe("query_management");
    });

    it("should have cipherKeys route when enterprise", () => {
      const routes = useManagementRoutes();
      const cipherRoute = routes[0].children.find((child: any) => child.name === "cipherKeys");
      expect(cipherRoute).toBeDefined();
      expect(cipherRoute.path).toBe("cipher_keys");
    });

    it("should have pipelineDestinations route when enterprise", () => {
      const routes = useManagementRoutes();
      const pipelineRoute = routes[0].children.find(
        (child: any) => child.name === "pipelineDestinations",
      );
      expect(pipelineRoute).toBeDefined();
      expect(pipelineRoute.path).toBe("pipeline_destinations");
    });

    it("should have nodes route when enterprise", () => {
      const routes = useManagementRoutes();
      const nodesRoute = routes[0].children.find((child: any) => child.name === "nodes");
      expect(nodesRoute).toBeDefined();
      expect(nodesRoute.path).toBe("nodes");
    });

    it("should have domainManagement route when enterprise", () => {
      const routes = useManagementRoutes();
      const domainRoute = routes[0].children.find(
        (child: any) => child.name === "domainManagement",
      );
      expect(domainRoute).toBeDefined();
      expect(domainRoute.path).toBe("domain_management");
    });

    it("should have regexPatterns route when enterprise", () => {
      const routes = useManagementRoutes();
      const regexRoute = routes[0].children.find((child: any) => child.name === "regexPatterns");
      expect(regexRoute).toBeDefined();
      expect(regexRoute.path).toBe("regex_patterns");
    });

    it("should have correct meta properties for query_management route", () => {
      const routes = useManagementRoutes();
      const queryMgmtRoute = routes[0].children.find(
        (child: any) => child.name === "query_management",
      );
      expect(queryMgmtRoute.meta).toEqual({
        keepAlive: true,
        titleKey: "settings.queryManagement",
        licenseFeature: "query_management",
      });
    });

    it("should have correct meta properties for cipherKeys route", () => {
      const routes = useManagementRoutes();
      const cipherRoute = routes[0].children.find((child: any) => child.name === "cipherKeys");
      expect(cipherRoute.meta).toEqual({
        keepAlive: true,
        titleKey: "settings.cipherKeys",
      });
    });

    it("should have correct meta properties for nodes route", () => {
      const routes = useManagementRoutes();
      const nodesRoute = routes[0].children.find((child: any) => child.name === "nodes");
      expect(nodesRoute.meta).toEqual({
        keepAlive: true,
        titleKey: "settings.nodes",
      });
    });

    it("should have correct meta properties for domainManagement route", () => {
      const routes = useManagementRoutes();
      const domainRoute = routes[0].children.find(
        (child: any) => child.name === "domainManagement",
      );
      expect(domainRoute.meta).toEqual({
        keepAlive: true,
        titleKey: "routeTitles.domainManagement",
      });
    });

    it("should have correct meta properties for regexPatterns route", () => {
      const routes = useManagementRoutes();
      const regexRoute = routes[0].children.find((child: any) => child.name === "regexPatterns");
      expect(regexRoute.meta).toEqual({
        keepAlive: true,
        titleKey: "routeTitles.regexPatterns",
      });
    });

    it("should have correct meta properties for pipelineDestinations route", () => {
      const routes = useManagementRoutes();
      const pipelineRoute = routes[0].children.find(
        (child: any) => child.name === "pipelineDestinations",
      );
      expect(pipelineRoute.meta).toEqual({
        titleKey: "pipeline_destinations.header",
      });
    });

    it("should have syntheticsLocations route when enterprise", () => {
      const routes = useManagementRoutes();
      const synthRoute = routes[0].children.find(
        (child: any) => child.name === "syntheticsLocations",
      );
      expect(synthRoute).toBeDefined();
      expect(synthRoute.path).toBe("synthetics_locations");
      expect(synthRoute.meta).toEqual({
        keepAlive: true,
        titleKey: "routeTitles.syntheticsLocations",
        allowOnEmptyData: true,
        licenseFeature: "synthetics",
      });
    });

    // Locations are a prerequisite of the first check, so the empty-data gate must not block them.
    it("should flag the syntheticsLocations route as allowOnEmptyData", () => {
      const routes = useManagementRoutes();
      const synthRoute = routes[0].children.find(
        (child: any) => child.name === "syntheticsLocations",
      );
      expect(synthRoute.meta?.allowOnEmptyData).toBe(true);
    });

    // Synthetics ships in OSS, so the route registers in every build — the
    // feature gate is the backend `/config` flag, not the build type.
    it("should have syntheticsLocations route in an OSS build", () => {
      config.isEnterprise = "false";
      config.isCloud = "false";
      const routes = useManagementRoutes();
      const synthRoute = routes[0].children.find(
        (child: any) => child.name === "syntheticsLocations",
      );
      expect(synthRoute).toBeDefined();
      expect(synthRoute.path).toBe("synthetics_locations");
    });

    it("should have beforeEnter hook for syntheticsLocations route", () => {
      const routes = useManagementRoutes();
      const synthRoute = routes[0].children.find(
        (child: any) => child.name === "syntheticsLocations",
      );
      expect(typeof synthRoute.beforeEnter).toBe("function");
    });

    it("should call routeGuard in syntheticsLocations beforeEnter hook", () => {
      const routes = useManagementRoutes();
      const synthRoute = routes[0].children.find(
        (child: any) => child.name === "syntheticsLocations",
      );
      const mockTo = { path: "/settings/synthetics_locations" };
      const mockFrom = { path: "/settings" };
      const mockNext = vi.fn();

      synthRoute.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should have component defined for syntheticsLocations route", () => {
      const routes = useManagementRoutes();
      const synthRoute = routes[0].children.find(
        (child: any) => child.name === "syntheticsLocations",
      );
      expect(synthRoute.component).toBeDefined();
    });

    it("should have beforeEnter hooks for all enterprise routes", () => {
      const routes = useManagementRoutes();
      const enterpriseRoutes = [
        "query_management",
        "cipherKeys",
        "pipelineDestinations",
        "nodes",
        "domainManagement",
        "regexPatterns",
        "syntheticsLocations",
      ];

      enterpriseRoutes.forEach((routeName) => {
        const route = routes[0].children.find((child: any) => child.name === routeName);
        expect(typeof route.beforeEnter).toBe("function");
      });
    });

    it("should call routeGuard in enterprise route beforeEnter hooks", () => {
      const routes = useManagementRoutes();
      const queryMgmtRoute = routes[0].children.find(
        (child: any) => child.name === "query_management",
      );
      const mockTo = { path: "/settings/query_management" };
      const mockFrom = { path: "/settings" };
      const mockNext = vi.fn();

      queryMgmtRoute.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should have components defined for all enterprise routes", () => {
      const routes = useManagementRoutes();
      const enterpriseRoutes = [
        "query_management",
        "cipherKeys",
        "pipelineDestinations",
        "nodes",
        "domainManagement",
        "regexPatterns",
        "syntheticsLocations",
      ];

      enterpriseRoutes.forEach((routeName) => {
        const route = routes[0].children.find((child: any) => child.name === routeName);
        expect(route.component).toBeDefined();
      });
    });

    it("should have exactly 29 children routes when enterprise is enabled", () => {
      const routes = useManagementRoutes();
      expect(routes[0].children).toHaveLength(31); // 9 base (incl. assistant page + its old-tab redirect, alert_sources, llm_providers, gen_ai_agent_mapping redirects) + syntheticsLocations + modelPricing (+ editor, gaps) + slack + 17 enterprise (incl. passwordPolicy, announcements + editor, telephonySettings, aiMemory, secrets + store status)
    });

    it("should have the announcement banner list and editor routes when enterprise", () => {
      const names = useManagementRoutes()[0].children.map((child: any) => child.name);
      expect(names).toEqual(
        expect.arrayContaining(["announcementBanners", "announcementBannerEditor"]),
      );
    });
  });

  describe("Cloud Routes", () => {
    beforeEach(() => {
      config.isEnterprise = "false";
      config.isCloud = "true";
    });

    it("should include cloud routes when isCloud is true", () => {
      const routes = useManagementRoutes();
      expect(routes[0].children.length).toBeGreaterThan(4);
    });

    it("should have orgnizationManagement route when cloud", () => {
      const routes = useManagementRoutes();
      const orgMgmtRoute = routes[0].children.find(
        (child: any) => child.name === "orgnizationManagement",
      );
      expect(orgMgmtRoute).toBeDefined();
      expect(orgMgmtRoute.path).toBe("organization_management");
    });

    it("should have correct meta properties for orgnizationManagement route", () => {
      const routes = useManagementRoutes();
      const orgMgmtRoute = routes[0].children.find(
        (child: any) => child.name === "orgnizationManagement",
      );
      expect(orgMgmtRoute.meta).toEqual({
        keepAlive: true,
        titleKey: "settings.organizationManagement",
      });
    });

    it("should have beforeEnter hook for orgnizationManagement route", () => {
      const routes = useManagementRoutes();
      const orgMgmtRoute = routes[0].children.find(
        (child: any) => child.name === "orgnizationManagement",
      );
      expect(typeof orgMgmtRoute.beforeEnter).toBe("function");
    });

    it("should call routeGuard in orgnizationManagement beforeEnter hook", () => {
      const routes = useManagementRoutes();
      const orgMgmtRoute = routes[0].children.find(
        (child: any) => child.name === "orgnizationManagement",
      );
      const mockTo = { path: "/settings/organization_management" };
      const mockFrom = { path: "/settings" };
      const mockNext = vi.fn();

      orgMgmtRoute.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should have component defined for orgnizationManagement route", () => {
      const routes = useManagementRoutes();
      const orgMgmtRoute = routes[0].children.find(
        (child: any) => child.name === "orgnizationManagement",
      );
      expect(orgMgmtRoute.component).toBeDefined();
    });

    it("should have a guarded userManagement route when cloud", () => {
      const routes = useManagementRoutes();
      const userMgmtRoute = routes[0].children.find(
        (child: any) => child.name === "userManagement",
      );
      expect(userMgmtRoute.path).toBe("user_management");
      expect(userMgmtRoute.component).toBeDefined();
      const mockTo = { path: "/settings/user_management" };
      const mockFrom = { path: "/settings" };
      const mockNext = vi.fn();
      userMgmtRoute.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("should have exactly 16 children routes when cloud is enabled", () => {
      const routes = useManagementRoutes();
      expect(routes[0].children).toHaveLength(17); // 9 base (incl. assistant page + its old-tab redirect, alert_sources, llm_providers, gen_ai_agent_mapping redirects) + syntheticsLocations + modelPricing (+ editor, gaps) + slack + 3 cloud
    });
  });

  describe("Combined Enterprise and Cloud Routes", () => {
    beforeEach(() => {
      config.isEnterprise = "true";
      config.isCloud = "true";
    });

    it("should include both enterprise and cloud routes when both are enabled", () => {
      const routes = useManagementRoutes();
      expect(routes[0].children.length).toBeGreaterThan(10);
    });

    it("should have exactly 32 children routes when both enterprise and cloud are enabled", () => {
      const routes = useManagementRoutes();
      expect(routes[0].children).toHaveLength(34); // 9 base (incl. assistant page + its old-tab redirect, alert_sources, llm_providers, gen_ai_agent_mapping redirects) + syntheticsLocations + modelPricing (+ editor, gaps) + slack + 17 enterprise (incl. passwordPolicy, announcements + editor, telephonySettings, aiMemory, secrets + store status) + 3 cloud
    });

    it("should have all enterprise routes when both are enabled", () => {
      const routes = useManagementRoutes();
      const enterpriseRoutes = [
        "query_management",
        "cipherKeys",
        "pipelineDestinations",
        "nodes",
        "domainManagement",
        "regexPatterns",
        "syntheticsLocations",
      ];

      enterpriseRoutes.forEach((routeName) => {
        const route = routes[0].children.find((child: any) => child.name === routeName);
        expect(route).toBeDefined();
      });
    });

    it("should have cloud route when both are enabled", () => {
      const routes = useManagementRoutes();
      const orgMgmtRoute = routes[0].children.find(
        (child: any) => child.name === "orgnizationManagement",
      );
      expect(orgMgmtRoute).toBeDefined();
    });
  });

  describe("Route Configuration Validation", () => {
    it("should have unique route names across all named children", () => {
      config.isEnterprise = "true";
      config.isCloud = "true";
      const routes = useManagementRoutes();
      // Redirect-only children are unnamed by design (their name lives on the
      // /alerts/* target), so they cannot participate in a uniqueness check.
      const names = routes[0].children
        .filter((child: any) => !child.redirect)
        .map((child: any) => child.name);
      const uniqueNames = [...new Set(names)];
      expect(names).toHaveLength(uniqueNames.length);
    });

    it("should have unique paths across all children", () => {
      config.isEnterprise = "true";
      config.isCloud = "true";
      const routes = useManagementRoutes();
      const paths = routes[0].children.map((child: any) => child.path);
      const uniquePaths = [...new Set(paths)];
      expect(paths).toHaveLength(uniquePaths.length);
    });

    it("should not have empty or undefined route names", () => {
      config.isEnterprise = "true";
      config.isCloud = "true";
      const routes = useManagementRoutes();
      // Redirect-only children are unnamed on purpose; every other child must
      // carry a real name.
      routes[0].children
        .filter((child: any) => !child.redirect)
        .forEach((child: any) => {
          expect(child.name).toBeDefined();
          expect(child.name).not.toBe("");
          expect(typeof child.name).toBe("string");
        });
    });

    it("should not have empty or undefined route paths", () => {
      config.isEnterprise = "true";
      config.isCloud = "true";
      const routes = useManagementRoutes();
      routes[0].children.forEach((child: any) => {
        expect(child.path).toBeDefined();
        expect(child.path).not.toBe("");
        expect(typeof child.path).toBe("string");
      });
    });

    it("should have valid component imports for all non-redirect routes", () => {
      config.isEnterprise = "true";
      config.isCloud = "true";
      const routes = useManagementRoutes();
      routes[0].children
        .filter((child: any) => !child.redirect)
        .forEach((child: any) => {
          expect(child.component).toBeDefined();
          expect(typeof child.component === "function" || typeof child.component === "object").toBe(
            true,
          );
        });
    });
  });

  describe("passwordPolicy route", () => {
    const findRoute = (routes: any) =>
      routes[0].children.find((child: any) => child.name === "passwordPolicy");

    it("is registered in an enterprise build", () => {
      config.isEnterprise = "true";
      config.isCloud = "false";

      expect(findRoute(useManagementRoutes())).toBeDefined();
    });

    // Registered (redirects to the locked page) rather than absent now, so
    // the route exists and shows why instead of 404ing — see
    // utils/enterpriseFeatures.ts.
    it("is registered, and redirects to the locked page, in an OSS build", () => {
      config.isEnterprise = "false";
      config.isCloud = "false";

      const route = findRoute(useManagementRoutes());
      expect(route).toBeDefined();
      const mockNext = vi.fn();
      route.beforeEnter({ query: {} }, {}, mockNext);
      expect(mockNext).toHaveBeenCalledWith({
        name: "enterpriseFeatureLocked",
        query: { feature: "passwordPolicy" },
      });
    });

    // This whole batch is self-hosted-only — Cloud never gets it, not even
    // locked: a cloud customer can't "upgrade" into managing a password policy
    // the way a self-hosted admin would.
    it("is absent in a pure cloud build (no enterprise flag)", () => {
      config.isEnterprise = "false";
      config.isCloud = "true";

      expect(findRoute(useManagementRoutes())).toBeUndefined();
    });

    it("is registered in enterprise and cloud builds too", () => {
      config.isEnterprise = "true";
      config.isCloud = "true";

      expect(findRoute(useManagementRoutes())).toBeDefined();
    });

    it("uses the settings path the shell maps to its section key", () => {
      config.isEnterprise = "true";
      config.isCloud = "false";

      expect(findRoute(useManagementRoutes()).path).toBe("password_policy");
    });
  });

  describe("secrets routes", () => {
    const findRoute = (name: string) =>
      useManagementRoutes()[0].children.find((child: any) => child.name === name);

    it.each(["secrets", "secretStoreStatus"])(
      "%s is registered in an OSS build and sends the reader to the locked page",
      (name) => {
        config.isEnterprise = "false";
        config.isCloud = "false";
        const next = vi.fn();
        findRoute(name).beforeEnter({ query: {}, fullPath: "/settings/x" }, {}, next);
        expect(next).toHaveBeenCalledWith(
          expect.objectContaining({
            name: "enterpriseFeatureLocked",
            query: expect.objectContaining({ feature: "secrets" }),
          }),
        );
        expect(vi.mocked(routeGuard)).not.toHaveBeenCalled();
      },
    );

    it.each(["secrets", "secretStoreStatus"])(
      "%s runs the route guard in an enterprise build",
      (name) => {
        config.isEnterprise = "true";
        config.isCloud = "false";
        const next = vi.fn();
        findRoute(name).beforeEnter({ query: {} }, {}, next);
        expect(vi.mocked(routeGuard)).toHaveBeenCalledTimes(1);
      },
    );

    it("is absent in a pure cloud build", () => {
      config.isEnterprise = "false";
      config.isCloud = "true";
      expect(findRoute("secrets")).toBeUndefined();
      expect(findRoute("secretStoreStatus")).toBeUndefined();
    });
  });

  describe("telephonySettings route", () => {
    const children = () => useManagementRoutes()[0].children;
    const findRoute = () => children().find((child: any) => child.name === "telephonySettings");

    it("is an enterprise route beside pipeline destinations that lazy-loads the page", () => {
      config.isEnterprise = "true";
      const names = children().map((child: any) => child.name);
      expect(names.indexOf("telephonySettings")).toBe(names.indexOf("pipelineDestinations") + 1);
      expect(findRoute().path).toBe("telephony");
      expect(findRoute().meta).toEqual({ titleKey: "telephony.title", licenseFeature: "oncall" });
      expect(typeof findRoute().component).toBe("function");
    });

    it("is registered in an OSS build but sends the reader to the locked-feature page", () => {
      config.isEnterprise = "false";
      config.isCloud = "false";
      const next = vi.fn();
      findRoute().beforeEnter({ query: {}, fullPath: "/settings/telephony" }, {}, next);
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({ name: "enterpriseFeatureLocked" }),
      );
      expect(vi.mocked(routeGuard)).not.toHaveBeenCalled();
    });

    it.each([
      [false, true],
      [true, false],
      [undefined, false],
    ])("with oncall_enabled %s, redirects home: %s", (enabled, redirected) => {
      config.isEnterprise = "true";
      store.state.zoConfig = { oncall_enabled: enabled };
      const next = vi.fn();
      findRoute().beforeEnter({}, {}, next);
      expect(next.mock.calls.some(([to]) => to === "/")).toBe(redirected);
      expect(vi.mocked(routeGuard).mock.calls.length).toBe(redirected ? 0 : 1);
    });
  });

  describe("Edge Cases and Error Handling", () => {
    it("should handle isEnterprise as string 'false'", () => {
      config.isEnterprise = "false";
      config.isCloud = "false";
      const routes = useManagementRoutes();
      expect(routes[0].children).toHaveLength(29); // 9 base (incl. assistant page + its old-tab redirect, alert_sources, llm_providers, gen_ai_agent_mapping redirects) + syntheticsLocations + modelPricing (+ editor, gaps) + slack + 15 enterprise-only-but-locked (incl. passwordPolicy, telephonySettings, aiMemory, secrets + store status) — all always registered outside pure cloud
    });

    it("should handle isCloud as string 'false'", () => {
      config.isEnterprise = "false";
      config.isCloud = "false";
      const routes = useManagementRoutes();
      expect(routes[0].children).toHaveLength(29); // 9 base (incl. assistant page + its old-tab redirect, alert_sources, llm_providers, gen_ai_agent_mapping redirects) + syntheticsLocations + modelPricing (+ editor, gaps) + slack + 15 enterprise-only-but-locked (incl. passwordPolicy, telephonySettings, aiMemory, secrets + store status) — all always registered outside pure cloud
    });

    it("should handle isEnterprise as undefined", () => {
      (config as any).isEnterprise = undefined;
      config.isCloud = "false";
      const routes = useManagementRoutes();
      expect(routes[0].children).toHaveLength(29); // 9 base (incl. assistant page + its old-tab redirect, alert_sources, llm_providers, gen_ai_agent_mapping redirects) + syntheticsLocations + modelPricing (+ editor, gaps) + slack + 15 enterprise-only-but-locked (incl. passwordPolicy, telephonySettings, aiMemory, secrets + store status) — all always registered outside pure cloud
    });

    it("should handle isCloud as undefined", () => {
      config.isEnterprise = "false";
      (config as any).isCloud = undefined;
      const routes = useManagementRoutes();
      expect(routes[0].children).toHaveLength(29); // 9 base (incl. assistant page + its old-tab redirect, alert_sources, llm_providers, gen_ai_agent_mapping redirects) + syntheticsLocations + modelPricing (+ editor, gaps) + slack + 15 enterprise-only-but-locked (incl. passwordPolicy, telephonySettings, aiMemory, secrets + store status) — all always registered outside pure cloud
    });

    it("should handle both config values as undefined", () => {
      (config as any).isEnterprise = undefined;
      (config as any).isCloud = undefined;
      const routes = useManagementRoutes();
      expect(routes[0].children).toHaveLength(29); // 9 base (incl. assistant page + its old-tab redirect, alert_sources, llm_providers, gen_ai_agent_mapping redirects) + syntheticsLocations + modelPricing (+ editor, gaps) + slack + 15 enterprise-only-but-locked (incl. passwordPolicy, telephonySettings, aiMemory, secrets + store status) — all always registered outside pure cloud
    });

    it("should handle isEnterprise as non-string truthy value", () => {
      (config as any).isEnterprise = true;
      config.isCloud = "false";
      const routes = useManagementRoutes();
      expect(routes[0].children).toHaveLength(29); // 9 base (incl. assistant page + its old-tab redirect, alert_sources, llm_providers, gen_ai_agent_mapping redirects) + syntheticsLocations + modelPricing (+ editor, gaps) + slack + 15 enterprise-only-but-locked (incl. passwordPolicy, telephonySettings, aiMemory, secrets + store status) — all always registered outside pure cloud, since config comparison is strict
    });

    it("should handle isCloud as non-string truthy value", () => {
      config.isEnterprise = "false";
      (config as any).isCloud = true;
      const routes = useManagementRoutes();
      expect(routes[0].children).toHaveLength(29); // 9 base (incl. assistant page + its old-tab redirect, alert_sources, llm_providers, gen_ai_agent_mapping redirects) + syntheticsLocations + modelPricing (+ editor, gaps) + slack + 15 enterprise-only-but-locked (incl. passwordPolicy, telephonySettings, aiMemory, secrets + store status) — all always registered outside pure cloud, since config comparison is strict
    });

    it("should handle empty string for isEnterprise", () => {
      config.isEnterprise = "";
      config.isCloud = "false";
      const routes = useManagementRoutes();
      expect(routes[0].children).toHaveLength(29); // 9 base (incl. assistant page + its old-tab redirect, alert_sources, llm_providers, gen_ai_agent_mapping redirects) + syntheticsLocations + modelPricing (+ editor, gaps) + slack + 15 enterprise-only-but-locked (incl. passwordPolicy, telephonySettings, aiMemory, secrets + store status) — all always registered outside pure cloud
    });

    it("should handle empty string for isCloud", () => {
      config.isEnterprise = "false";
      config.isCloud = "";
      const routes = useManagementRoutes();
      expect(routes[0].children).toHaveLength(29); // 9 base (incl. assistant page + its old-tab redirect, alert_sources, llm_providers, gen_ai_agent_mapping redirects) + syntheticsLocations + modelPricing (+ editor, gaps) + slack + 15 enterprise-only-but-locked (incl. passwordPolicy, telephonySettings, aiMemory, secrets + store status) — all always registered outside pure cloud
    });

    it("should return the same structure on multiple calls", () => {
      config.isEnterprise = "true";
      config.isCloud = "true";
      const routes1 = useManagementRoutes();
      const routes2 = useManagementRoutes();

      // Compare the structure rather than object references
      expect(routes1.length).toBe(routes2.length);
      expect(routes1[0].path).toBe(routes2[0].path);
      expect(routes1[0].name).toBe(routes2[0].name);
      expect(routes1[0].children.length).toBe(routes2[0].children.length);

      // Compare child routes structure
      routes1[0].children.forEach((child1: any, index: number) => {
        const child2 = routes2[0].children[index];
        expect(child1.path).toBe(child2.path);
        expect(child1.name).toBe(child2.name);
      });
    });

    it("should return different structures when config changes", () => {
      config.isEnterprise = "false";
      config.isCloud = "false";
      const routes1 = useManagementRoutes();

      config.isEnterprise = "true";
      config.isCloud = "true";
      const routes2 = useManagementRoutes();

      expect(routes1[0].children.length).toBeLessThan(routes2[0].children.length);
    });

    it("should maintain immutability of the returned routes array", () => {
      const routes = useManagementRoutes();
      const originalLength = routes[0].children.length;

      // Attempt to modify the returned array
      routes[0].children.push({ name: "test", path: "test" });

      // Get new routes and verify original structure is maintained
      const newRoutes = useManagementRoutes();
      expect(newRoutes[0].children.length).toBe(originalLength);
    });
  });

  // Route meta is untyped (`routes: any`), so a typo in a titleKey cannot be
  // caught by the compiler — this is the gate instead. An unresolvable key would
  // put the raw key in the browser tab.
  describe("meta.titleKey", () => {
    it("should only use i18n keys that exist in en-US.json", () => {
      config.isEnterprise = "true";
      config.isCloud = "true";

      const titleKeys = collectTitleKeys(useManagementRoutes());
      expect(titleKeys.length).toBeGreaterThan(0);

      for (const titleKey of titleKeys) {
        expect(enMessage(titleKey), `no en-US message for "${titleKey}"`).toBeTypeOf("string");
      }
    });
  });
});

describe("useManagementRoutes Autobot, AI Toolsets, AI Memory and old assistant tabs", () => {
  const child = (pred: (r: any) => boolean) => useManagementRoutes()[0].children.find(pred);
  const legacy = () => child((r: any) => r.path === "assistant/:tab");

  beforeEach(() => {
    vi.clearAllMocks();
    config.isEnterprise = "false";
    config.isCloud = "false";
  });

  it.each([
    ["aiToolsets", "ai_toolsets", "aiToolset.header"],
    ["aiMemory", "ai_memory", "aiMemory.header"],
  ])("registers %s as its own licensed page", (name, path, titleKey) => {
    const route = child((r: any) => r.name === name);
    expect(route.path).toBe(path);
    expect(route.redirect).toBeUndefined();
    expect(route.component).toBeTypeOf("function");
    expect(route.meta).toMatchObject({ titleKey, licenseFeature: "ai_toolsets" });
  });

  it.each([
    ["aiToolsets", { ai_toolsets: "locked" }, "ai_toolsets"],
    ["aiToolsets", { ai_assistant: "locked" }, "ai_assistant"],
    ["aiToolsets", { ai_assistant: "hidden" }, null],
    ["aiToolsets", { ai_toolsets: "locked", ai_assistant: "hidden" }, "ai_toolsets"],
    ["aiMemory", { ai_toolsets: "locked" }, "ai_toolsets"],
    ["aiMemory", { ai_assistant: "locked" }, "ai_assistant"],
    ["aiMemory", { ai_assistant: "hidden" }, null],
    ["aiMemory", { ai_toolsets: "locked", ai_assistant: "hidden" }, "ai_toolsets"],
  ] as const)("locks %s under %o by %s", (name, features, expected) => {
    const route = child((r: any) => r.name === name);
    expect(routeLockedFeature(route, (key) => featureState(features, key) === "locked")).toBe(
      expected,
    );
  });

  it("sends an OSS build from AI Toolsets to the enterprise-locked page", () => {
    const next = vi.fn();
    child((r: any) => r.name === "aiToolsets").beforeEnter(
      { fullPath: "/settings/ai_toolsets", query: {} },
      {},
      next,
    );
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "enterpriseFeatureLocked",
        query: expect.objectContaining({ feature: "aiToolsets" }),
      }),
    );
  });

  it("lets an enterprise build through to the route guard", () => {
    config.isEnterprise = "true";
    const next = vi.fn();
    child((r: any) => r.name === "aiMemory").beforeEnter(
      { fullPath: "/settings/ai_memory", query: {} },
      {},
      next,
    );
    expect(routeGuard).toHaveBeenCalled();
  });

  it("registers the Autobot page at /settings/assistant behind the assistant license", () => {
    const route = child((r: any) => r.name === "assistantSettings");
    expect(route.path).toBe("assistant");
    expect(route.redirect).toBeUndefined();
    expect(route.component).toBeTypeOf("function");
    expect(route.meta).toMatchObject({ titleKey: "brand.autobot", licenseFeature: "ai_assistant" });
    expect(legacy().component).toBeUndefined();
  });

  it("sends an OSS build from the Autobot page to the enterprise-locked page", () => {
    const next = vi.fn();
    child((r: any) => r.name === "assistantSettings").beforeEnter(
      { fullPath: "/settings/assistant", query: {} },
      {},
      next,
    );
    expect(next).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "enterpriseFeatureLocked",
        query: expect.objectContaining({ feature: "aiAssistant" }),
      }),
    );
  });

  it.each([
    ["toolsets", "aiToolsets"],
    ["memory", "aiMemory"],
    ["access", "assistantSettings"],
    ["data", "assistantSettings"],
    ["constructor", "assistantSettings"],
  ])("redirects the old /settings/assistant/%s to %s, keeping the query", (tab, name) => {
    const query = { action: "add", org_identifier: "acme" };
    expect(legacy().redirect({ params: { tab }, query })).toEqual({ name, params: {}, query });
  });

  it("redirects every old tab to the Autobot page in a pure Cloud build", () => {
    config.isCloud = "true";
    expect(legacy().redirect({ params: { tab: "toolsets" }, query: {} })).toMatchObject({
      name: "assistantSettings",
    });
  });
});
