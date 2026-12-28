import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import useEnterpriseRoutes from "./useEnterpriseRoutes";
import enLocale from "@/locales/languages/en-US.json";
import store from "@/stores";
import config from "@/aws-exports";
import { routeLockedFeature } from "@/utils/featureGate";

/** Every `meta.titleKey` in a route tree, children included. */
const collectTitleKeys = (routes: any[]): string[] =>
  routes.flatMap((route) => [
    ...(route?.meta?.titleKey ? [route.meta.titleKey] : []),
    ...collectTitleKeys(route?.children ?? []),
  ]);

const enMessage = (key: string) =>
  key.split(".").reduce<any>((node, part) => node?.[part], enLocale);

// Mock the config module with mutable reference
vi.mock("@/aws-exports", () => {
  const config = {
    aws_mobile_analytics_app_id: "ab7e9321f83c45a8967ff3b9bd90e83a",
    aws_mobile_analytics_app_region: "us-west-2",
    openReplayKey: undefined,
    sentryDSN: undefined,
    zincQuotaThreshold: undefined,
    enableAnalytics: undefined,
    isCloud: "false",
    isEnterprise: "false",
    freePlan: "free",
    paidPlan: "pay-as-you-go",
    enterprisePlan: "enterprise",
    o2ApplicationID: undefined,
    o2ClientToken: undefined,
    o2Site: undefined,
    o2Service: undefined,
    o2OrgIdentifier: undefined,
    environment: undefined,
    ddAPPID: undefined,
    ddClientToken: undefined,
    ddSite: undefined,
  };

  return {
    default: config,
  };
});

// Mock routeGuard and local storage helpers
vi.mock("@/utils/zincutils", () => ({
  routeGuard: vi.fn((to, from, next) => next()),
  useLocalOrganization: vi.fn(() => null),
  useLocalCurrentUser: vi.fn(() => null),
  useLocalTimezone: vi.fn(() => "UTC"),
}));

// Mock all component imports
vi.mock("@/views/IdentityAccessManagement.vue", () => ({
  default: vi.fn(() => ({ name: "IdentityAccessManagement" })),
}));

vi.mock("@/components/iam/serviceAccounts/ServiceAccountsList.vue", () => ({
  default: vi.fn(() => ({ name: "ServiceAccountsList" })),
}));

vi.mock("@/components/iam/groups/AppGroups.vue", () => ({
  default: vi.fn(() => ({ name: "AppGroups" })),
}));

vi.mock("@/components/iam/roles/AppRoles.vue", () => ({
  default: vi.fn(() => ({ name: "AppRoles" })),
}));

vi.mock("@/components/iam/roles/EditRole.vue", () => ({
  default: vi.fn(() => ({ name: "EditRole" })),
}));

vi.mock("@/components/iam/groups/EditGroup.vue", () => ({
  default: vi.fn(() => ({ name: "EditGroup" })),
}));

vi.mock("@/components/iam/quota/Quota.vue", () => ({
  default: vi.fn(() => ({ name: "Quota" })),
}));

vi.mock("@/components/iam/organizations/AppOrganizations.vue", () => ({
  default: vi.fn(() => ({ name: "AppOrganizations" })),
}));

vi.mock("@/views/User.vue", () => ({
  default: vi.fn(() => ({ name: "Users" })),
}));

describe("useEnterpriseRoutes.ts", () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    // Reset config to default state
    const config = await import("@/aws-exports");
    config.default.isCloud = "false";
    config.default.isEnterprise = "false";
  });

  describe("Basic Functionality", () => {
    // Test 1: Should return routes array
    it("should return routes array", () => {
      const routes = useEnterpriseRoutes();
      expect(routes).toBeInstanceOf(Array);
    });

    // Test 2: Should return non-empty array
    it("should return non-empty array", () => {
      const routes = useEnterpriseRoutes();
      expect(routes.length).toBeGreaterThan(0);
    });

    // Test 3: Should be a function
    it("should be a function", () => {
      expect(typeof useEnterpriseRoutes).toBe("function");
    });

    // Test 4: Should not require parameters
    it("should not require parameters", () => {
      expect(useEnterpriseRoutes.length).toBe(0);
    });

    // Test 5: Should return same structure on multiple calls
    it("should return consistent structure on multiple calls", () => {
      const routes1 = useEnterpriseRoutes();
      const routes2 = useEnterpriseRoutes();

      // Compare structure without function instances
      expect(routes1.length).toBe(routes2.length);
      expect(routes1.map((r) => ({ path: r.path, name: r.name }))).toEqual(
        routes2.map((r) => ({ path: r.path, name: r.name })),
      );
    });
  });

  describe("Basic Routes (OSS)", () => {
    // Test 6: Should include iam route
    it("should include iam route", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      expect(iamRoute).toBeDefined();
    });

    // Test 7: Should have correct iam route path
    it("should have correct iam route path", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      expect(iamRoute.path).toBe("iam");
    });

    it("redirects the IAM root to Users in the route record, keeping the query", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      expect(iamRoute.redirect({ query: { org_identifier: "o1" } })).toEqual({
        name: "users",
        query: { org_identifier: "o1" },
      });
    });

    // Test 8: Should have iam route component
    it("should have iam route component", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      expect(iamRoute.component).toBeDefined();
    });

    // Test 9: Should have iam route beforeEnter guard
    it("should have iam route beforeEnter guard", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      expect(typeof iamRoute.beforeEnter).toBe("function");
    });

    // Test 10: Should have iam children array
    it("should have iam children array", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      expect(iamRoute.children).toBeInstanceOf(Array);
    });

    // Test 11: Should include users child route
    it("should include users child route", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const usersRoute = iamRoute.children.find((child: any) => child.name === "users");
      expect(usersRoute).toBeDefined();
    });

    // Test 12: Should have correct users route path
    it("should have correct users route path", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const usersRoute = iamRoute.children.find((child: any) => child.name === "users");
      expect(usersRoute.path).toBe("users");
    });

    // Test 13: Should have users route component
    it("should have users route component", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const usersRoute = iamRoute.children.find((child: any) => child.name === "users");
      expect(usersRoute.component).toBeDefined();
    });

    // Test 14: Should have users route beforeEnter guard
    it("should have users route beforeEnter guard", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const usersRoute = iamRoute.children.find((child: any) => child.name === "users");
      expect(typeof usersRoute.beforeEnter).toBe("function");
    });

    // Test 15: Should include serviceAccounts child route
    it("should include serviceAccounts child route", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const serviceAccountsRoute = iamRoute.children.find(
        (child: any) => child.name === "serviceAccounts",
      );
      expect(serviceAccountsRoute).toBeDefined();
    });

    // Test 16: Should have correct serviceAccounts route path
    it("should have correct serviceAccounts route path", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const serviceAccountsRoute = iamRoute.children.find(
        (child: any) => child.name === "serviceAccounts",
      );
      expect(serviceAccountsRoute.path).toBe("serviceAccounts");
    });

    // Test 17: Should include organizations child route
    it("should include organizations child route", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const organizationsRoute = iamRoute.children.find(
        (child: any) => child.name === "organizations",
      );
      expect(organizationsRoute).toBeDefined();
    });

    // Test 18: Should have correct organizations route path
    it("should have correct organizations route path", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const organizationsRoute = iamRoute.children.find(
        (child: any) => child.name === "organizations",
      );
      expect(organizationsRoute.path).toBe("organizations");
    });

    // Test 19: 6 base children + groups/editGroup/roles/editRole/quota (RBAC),
    // always registered now — locked in OSS rather than absent.
    it("should have 11 children in basic configuration", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      expect(iamRoute.children.length).toBe(11);
    });

    // Test 19a: MCP setup is served by every edition, so it must be present on
    // the OSS build too — not pushed inside the enterprise/cloud branch.
    it("should include mcpServer child route on OSS", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const mcpRoute = iamRoute.children.find((child: any) => child.name === "mcpServer");
      expect(mcpRoute).toBeDefined();
      expect(mcpRoute.path).toBe("mcpServer");
    });

    // Test 20: iam + synthetics + its 6 sub-routes (all OSS) + on-call's 7
    // routes + incidents' 3 routes — always registered now, locked in OSS
    // rather than absent.
    it("should have 19 routes in basic configuration", () => {
      const routes = useEnterpriseRoutes();
      expect(routes.length).toBe(19);
    });

    it("declares the Insights page before the incident route that would match it", () => {
      const names = useEnterpriseRoutes().map((route: { name?: string }) => route.name);
      expect(names.indexOf("incidentInsights")).toBeGreaterThan(-1);
      expect(names.indexOf("incidentInsights")).toBeLessThan(names.indexOf("incidentDetail"));
    });

    // Fleet APIs 403 on OSS, so the routes must be absent, which also drops the nav entry via router.hasRoute.
    it("should not register the Fleet routes", () => {
      const names = useEnterpriseRoutes().map((route: any) => route.name);
      expect(names).not.toContain("fleet");
      expect(names).not.toContain("fleetConfigEditor");
    });

    it("should not register AutoObserve, so its coverage drawer charts never render on OSS", () => {
      const routes = useEnterpriseRoutes();
      expect(routes.map((route: any) => route.name)).not.toContain("autoobserve");
      expect(routes.map((route: any) => route.path)).not.toContain("auto-observe-2");
    });

    // Synthetics moved out of `o2_enterprise` into `src/synthetics`; only the
    // private-VPC-agent half stays enterprise, so the pages register in an OSS
    // build and the backend `/config` flag decides whether they are reachable.
    it("should register every synthetics route on OSS", () => {
      const routes = useEnterpriseRoutes();
      const names = routes.map((r: any) => r.name);
      expect(names).toEqual(
        expect.arrayContaining([
          "synthetics",
          "synthetics-add",
          "synthetics-edit",
          "synthetic-private-location",
          "synthetic-monitor-results",
          "synthetics-run-detail",
        ]),
      );
    });

    // Synthetics produces an empty org's first data, so the empty-data gate must not block it.
    it.each([
      "synthetics",
      "synthetics-add",
      "synthetics-edit",
      "synthetics-status-page-edit",
      "synthetic-private-location",
      "synthetic-monitor-results",
      "synthetics-run-detail",
    ])("should flag the %s route as allowOnEmptyData", (name) => {
      const routes = useEnterpriseRoutes();
      const route = routes.find((r: any) => r.name === name);
      expect(route).toBeDefined();
      expect(route.meta?.allowOnEmptyData).toBe(true);
    });

    // The flag on the parent is inherited by every IAM child through merged meta.
    it("should flag the iam route as allowOnEmptyData", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      expect(iamRoute.meta?.allowOnEmptyData).toBe(true);
    });
  });

  describe("Cloud Configuration", () => {
    beforeEach(async () => {
      const config = await import("@/aws-exports");
      config.default.isCloud = "true";
      config.default.isEnterprise = "false";
    });

    // Test 25: Should add groups child route
    it("should add groups child route", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const groupsRoute = iamRoute.children.find((child: any) => child.name === "groups");
      expect(groupsRoute).toBeDefined();
    });

    // Test 26: Should have correct groups route path
    it("should have correct groups route path", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const groupsRoute = iamRoute.children.find((child: any) => child.name === "groups");
      expect(groupsRoute.path).toBe("groups");
    });

    // Test 27: Should add editGroup child route
    it("should add editGroup child route", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const editGroupRoute = iamRoute.children.find((child: any) => child.name === "editGroup");
      expect(editGroupRoute).toBeDefined();
    });

    // Test 28: Should have correct editGroup route path
    it("should have correct editGroup route path", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const editGroupRoute = iamRoute.children.find((child: any) => child.name === "editGroup");
      expect(editGroupRoute.path).toBe("groups/edit/:group_name");
    });

    // Test 29: Should add roles child route
    it("should add roles child route", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const rolesRoute = iamRoute.children.find((child: any) => child.name === "roles");
      expect(rolesRoute).toBeDefined();
    });

    // Test 30: Should add editRole child route
    it("should add editRole child route", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const editRoleRoute = iamRoute.children.find((child: any) => child.name === "editRole");
      expect(editRoleRoute).toBeDefined();
    });

    // Test 31: Should have correct editRole route path
    it("should have correct editRole route path", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const editRoleRoute = iamRoute.children.find((child: any) => child.name === "editRole");
      expect(editRoleRoute.path).toBe("roles/edit/:role_name");
    });

    // Test 32: Should add quota child route
    it("should add quota child route", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const quotaRoute = iamRoute.children.find((child: any) => child.name === "quota");
      expect(quotaRoute).toBeDefined();
    });

    // Test 33: Should have 12 children in cloud configuration
    it("should have 12 children in cloud configuration", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      expect(iamRoute.children.length).toBe(12);
    });

    // Test 34: iam + synthetics + 6 synthetics sub-routes + 7 oncall + 3 incidents + onboarding
    it("should have 20 routes in cloud configuration", () => {
      const routes = useEnterpriseRoutes();
      expect(routes.length).toBe(20);
    });
  });

  describe("Enterprise Configuration", () => {
    beforeEach(async () => {
      const config = await import("@/aws-exports");
      config.default.isCloud = "false";
      config.default.isEnterprise = "true";
    });

    // Test 36: Should add enterprise IAM routes
    it("should add enterprise IAM routes", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      expect(iamRoute.children.length).toBe(11);
    });

    it.each([
      ["advisor", "telemetryAdvisor"],
      ["advisor/settings", "telemetryAdvisorSettings"],
      ["fleet", "fleet"],
      ["fleet/configurations/:id", "fleetConfigEditor"],
    ])("should register the Fleet route %s as %s", (path, name) => {
      const route = useEnterpriseRoutes().find((r: any) => r.name === name);
      expect(route?.path).toBe(path);
      expect(typeof route?.beforeEnter).toBe("function");
    });

    // Test 37: iam + synthetics + 6 synthetics sub-routes + 7 oncall + 3 incidents + 2 autoobserve + 2 fleet + the enterprise-only rest
    it("should have enterprise routes structure", () => {
      const routes = useEnterpriseRoutes();
      expect(routes.length).toBe(31);
    });

    it("registers the AI Factory tabs under one licence-gated parent", () => {
      const parent = useEnterpriseRoutes().find((r: any) => r.path === "infra/ai-factory");
      expect(parent?.meta.licenseFeature).toBe("ai_factory");
      expect(parent?.children.map((c: any) => c.name)).toEqual([
        "aiFactoryOverview",
        "aiFactoryFleet",
        "aiFactoryWorkloads",
        "aiFactoryFacility",
        "aiFactoryGpuFleet",
        "aiFactoryFabric",
        "aiFactoryComputeTrays",
        "aiFactoryTenants",
        "aiFactorySettings",
      ]);
      expect(parent?.children.every((c: any) => c.meta.licenseFeature === "ai_factory")).toBe(true);
    });

    // On-call and Fleet are set up before any data flows, so the empty-data gate must not block them.
    it.each([
      "onCallResponses",
      "onCallResponseDetail",
      "onCallMine",
      "onCallTeams",
      "onCallTeamDetail",
      "onCallPolicies",
      "onCallRouting",
      "fleet",
      "fleetConfigEditor",
    ])("should flag the %s route as allowOnEmptyData", (name) => {
      const routes = useEnterpriseRoutes();
      const route = routes.find((r: any) => r.name === name);
      expect(route).toBeDefined();
      expect(route.meta?.allowOnEmptyData).toBe(true);
    });
  });

  // My on-call and Policies are URL-only, so their routes must keep resolving.
  describe("on-call URL-only routes (AC-15)", () => {
    beforeEach(async () => {
      const config = await import("@/aws-exports");
      config.default.isCloud = "false";
      config.default.isEnterprise = "true";
    });

    it.each([
      ["oncall/me", "onCallMine"],
      ["oncall/policies", "onCallPolicies"],
    ])("keeps %s resolvable by URL as %s", (path, name) => {
      const routes = useEnterpriseRoutes();
      const route = routes.find((r: any) => r.path === path);
      expect(route?.name).toBe(name);
      expect(typeof route?.component).not.toBe("undefined");
    });
  });

  describe("Both Cloud and Enterprise Configuration", () => {
    beforeEach(async () => {
      const config = await import("@/aws-exports");
      config.default.isCloud = "true";
      config.default.isEnterprise = "true";
    });

    // Test 38: Should add all routes when both flags are true (iam + synthetics + 6 synthetics sub-routes + 7 oncall + 3 incidents + 2 autoobserve + 2 fleet + onboarding + the enterprise-only rest)
    it("should add all routes when both flags are true", () => {
      const routes = useEnterpriseRoutes();
      expect(routes.length).toBe(32);
    });

    // Test 39: Should have all IAM children when both flags are true
    it("should have all IAM children when both flags are true", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      expect(iamRoute.children.length).toBe(12);
    });
  });

  describe("Route Guard Functionality", () => {
    // Test 40: Should call routeGuard for iam route
    it("should call routeGuard for iam route", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();

      iamRoute.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    // Test 41: Should call routeGuard for users route
    it("should call routeGuard for users route", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const usersRoute = iamRoute.children.find((child: any) => child.name === "users");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();

      usersRoute.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    // Test 42: Should call routeGuard for serviceAccounts route
    it("should call routeGuard for serviceAccounts route", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const serviceAccountsRoute = iamRoute.children.find(
        (child: any) => child.name === "serviceAccounts",
      );

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();

      serviceAccountsRoute.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    // Test 43: Should call routeGuard for organizations route
    it("should call routeGuard for organizations route", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const organizationsRoute = iamRoute.children.find(
        (child: any) => child.name === "organizations",
      );

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();

      organizationsRoute.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });
  });

  describe("Cloud/Enterprise Route Guards", () => {
    beforeEach(async () => {
      const config = await import("@/aws-exports");
      config.default.isCloud = "true";
      config.default.isEnterprise = "false";
      // These guards now check feature access (via `withFeatureGate`) before
      // ever reaching `routeGuard` — the groups/roles/quota routes below need
      // RBAC unlocked too, or they'd redirect to the locked page instead,
      // and `routeGuard` would never be reached at all.
      store.state.zoConfig = { ...store.state.zoConfig, rbac_enabled: true };
    });

    // Test 45: Should call routeGuard for groups route
    it("should call routeGuard for groups route", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const groupsRoute = iamRoute.children.find((child: any) => child.name === "groups");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();

      groupsRoute.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    // Test 46: Should call routeGuard for editGroup route
    it("should call routeGuard for editGroup route", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const editGroupRoute = iamRoute.children.find((child: any) => child.name === "editGroup");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();

      editGroupRoute.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    // Test 47: Should call routeGuard for roles route
    it("should call routeGuard for roles route", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const rolesRoute = iamRoute.children.find((child: any) => child.name === "roles");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();

      rolesRoute.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    // Test 48: Should call routeGuard for editRole route
    it("should call routeGuard for editRole route", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const editRoleRoute = iamRoute.children.find((child: any) => child.name === "editRole");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();

      editRoleRoute.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    // Test 49: Should call routeGuard for quota route
    it("should call routeGuard for quota route", async () => {
      const { routeGuard } = await import("@/utils/zincutils");
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const quotaRoute = iamRoute.children.find((child: any) => child.name === "quota");

      const mockTo = {};
      const mockFrom = {};
      const mockNext = vi.fn();

      quotaRoute.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    // N1 regression: on a cold load/refresh, zoConfig is still {} — rbac_enabled
    // hasn't arrived yet. That must NOT redirect a real Enterprise/Cloud user to
    // the locked page; it must reach routeGuard like any other visit.
    it("still calls routeGuard for groups when rbac_enabled hasn't loaded yet", async () => {
      store.state.zoConfig = {};
      const { routeGuard } = await import("@/utils/zincutils");
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const groupsRoute = iamRoute.children.find((child: any) => child.name === "groups");

      const mockTo = { query: {} };
      const mockFrom = {};
      const mockNext = vi.fn();

      groupsRoute.beforeEnter(mockTo, mockFrom, mockNext);
      expect(routeGuard).toHaveBeenCalledWith(mockTo, mockFrom, mockNext);
    });

    it("redirects to the locked page when rbac_enabled is explicitly false", async () => {
      store.state.zoConfig = { ...store.state.zoConfig, rbac_enabled: false };
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const groupsRoute = iamRoute.children.find((child: any) => child.name === "groups");

      const mockTo = { query: {}, fullPath: "/iam/groups" };
      const mockFrom = {};
      const mockNext = vi.fn();

      groupsRoute.beforeEnter(mockTo, mockFrom, mockNext);
      expect(mockNext).toHaveBeenCalledWith(
        expect.objectContaining({ name: "enterpriseFeatureLocked" }),
      );
    });
  });

  describe("license-locked features", () => {
    const find = (routes: any[], name: string): any =>
      routes.flatMap((r) => [r, ...(r.children ?? [])]).find((r) => r.name === name);

    beforeEach(async () => {
      const config = await import("@/aws-exports");
      config.default.isEnterprise = "true";
    });

    it.each([
      ["onCallTeams", "oncall"],
      ["onCallTeamDetail", "oncall"],
      ["onCallMine", "oncall"],
      ["incidentList", "incidents"],
      ["incidentInsights", "incidents"],
      ["incidentDetail", "incidents"],
      ["autoInvestigate", "ai_assistant"],
      ["groups", "rbac"],
      ["editGroup", "rbac"],
      ["roles", "rbac"],
      ["editRole", "rbac"],
      ["quota", "ratelimit"],
      ["mcpServer", "mcp"],
      ["syntheticsTokens", "synthetics"],
      ["synthetics", "synthetics"],
      ["synthetics-add", "synthetics"],
      ["synthetics-edit", "synthetics"],
      ["synthetics-status-page-edit", "synthetics"],
      ["synthetic-private-location", "synthetics"],
      ["synthetic-monitor-results", "synthetics"],
      ["synthetics-run-detail", "synthetics"],
    ])("tags %s, child routes included, with meta.licenseFeature %s", (name, feature) => {
      expect(find(useEnterpriseRoutes(), name).meta.licenseFeature).toBe(feature);
    });

    it("locks the Incident Map page by Incidents alone, so an org with no traces opens it", () => {
      const meta = find(useEnterpriseRoutes(), "incidentMap").meta;
      expect(meta).toMatchObject({ licenseFeature: "incidents" });
      expect(meta).not.toHaveProperty("alsoLicenseFeature");
      const lockedBy = (...keys: string[]) =>
        routeLockedFeature({ meta }, (key) => keys.includes(key));
      expect(lockedBy("traces")).toBeNull();
      expect(lockedBy("incidents")).toBe("incidents");
      expect(lockedBy()).toBeNull();
    });

    it("sends /investigate to Home's AI tab with the SRE agent picked, keeping the org", () => {
      const route = find(useEnterpriseRoutes(), "autoInvestigate");
      expect(route.path).toBe("investigate");
      expect(route.meta.titleKey).toBe("menu.autoInvestigate");
      expect(route.redirect({ query: { org_identifier: "default" } })).toEqual({
        name: "home",
        query: { org_identifier: "default", tab: "ai", agent: "sre" },
      });
    });

    it("sends /investigate to the not-found page on an OSS build", async () => {
      const config = await import("@/aws-exports");
      config.default.isEnterprise = "false";
      config.default.isCloud = "false";
      const route = find(useEnterpriseRoutes(), "autoInvestigate");
      expect(
        route.redirect({ path: "/investigate", query: { org_identifier: "default" } }),
      ).toMatchObject({
        name: "notFound",
        params: { catchAll: ["investigate"] },
        query: { org_identifier: "default" },
      });
    });

    it.each(["users", "serviceAccounts", "organizations", "ingestionTokens"])(
      "leaves %s, which the rbac license does not gate, untagged",
      (name) => {
        expect(find(useEnterpriseRoutes(), name).meta?.licenseFeature).toBeUndefined();
      },
    );

    it.each([
      ["onCallTeams", { oncall_enabled: false }],
      ["incidentList", {}],
      ["roles", { rbac_enabled: true }],
      ["synthetics", { synthetics_enabled: false }],
      ["syntheticsTokens", { synthetics_enabled: false }],
      [
        "synthetic-private-location",
        { synthetics_enabled: false, synthetics_private_locations_enabled: false },
      ],
    ])("lets a locked %s through to its own page", async (name, flags) => {
      const { routeGuard } = await import("@/utils/zincutils");
      const feature = find(useEnterpriseRoutes(), name).meta.licenseFeature;
      store.state.zoConfig = { ...flags, features: { [feature]: "locked" } };
      const next = vi.fn();
      find(useEnterpriseRoutes(), name).beforeEnter({ query: {} }, {}, next);
      expect(routeGuard).toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith();
    });

    it("still sends a hidden feature whose legacy flag is off home", () => {
      store.state.zoConfig = { oncall_enabled: false, features: { oncall: "hidden" } };
      const next = vi.fn();
      find(useEnterpriseRoutes(), "onCallTeams").beforeEnter({ query: {} }, {}, next);
      expect(next).toHaveBeenCalledWith("/");
    });

    it("still sends hidden synthetics whose flag is off home", () => {
      store.state.zoConfig = { synthetics_enabled: false, features: { synthetics: "hidden" } };
      const next = vi.fn();
      find(useEnterpriseRoutes(), "synthetics").beforeEnter({ query: {} }, {}, next);
      expect(next).toHaveBeenCalledWith("/");
    });
  });

  describe("private locations edition gate", () => {
    const find = (routes: any[], name: string): any =>
      routes.flatMap((r) => [r, ...(r.children ?? [])]).find((r) => r.name === name);
    const to = {
      path: "/synthetic/private-locations/1",
      query: { org_identifier: "acme" },
      fullPath: "/synthetic/private-locations/1",
    };

    afterEach(() => {
      config.isEnterprise = "false";
      config.isCloud = "false";
      store.state.zoConfig = {};
    });

    it("sends an OSS build to the not-found page instead of rendering 'Location not found'", () => {
      config.isEnterprise = "false";
      config.isCloud = "false";
      store.state.zoConfig = {};
      const next = vi.fn();
      find(useEnterpriseRoutes(), "synthetic-private-location").beforeEnter(to, {}, next);
      expect(next).toHaveBeenCalledWith({
        name: "notFound",
        params: { catchAll: ["synthetic", "private-locations", "1"] },
        query: { org_identifier: "acme" },
        hash: undefined,
        replace: true,
      });
    });

    it("lets an enterprise build through to the page", async () => {
      config.isEnterprise = "true";
      store.state.zoConfig = {};
      const { routeGuard } = await import("@/utils/zincutils");
      const next = vi.fn();
      find(useEnterpriseRoutes(), "synthetic-private-location").beforeEnter(to, {}, next);
      expect(routeGuard).toHaveBeenCalled();
      expect(next).not.toHaveBeenCalledWith(
        expect.objectContaining({ name: "enterpriseFeatureLocked" }),
      );
    });

    it("keeps sending an enterprise build with the flag off home", () => {
      config.isEnterprise = "true";
      store.state.zoConfig = { synthetics_private_locations_enabled: false };
      const next = vi.fn();
      find(useEnterpriseRoutes(), "synthetic-private-location").beforeEnter(to, {}, next);
      expect(next).toHaveBeenCalledWith("/");
    });
  });

  describe("Route Structure Validation", () => {
    // Test 50: Should have valid route structure for all basic routes
    it("should have valid route structure for all basic routes", () => {
      const routes = useEnterpriseRoutes().filter((route: any) => !route.redirect);
      routes.forEach((route: any) => {
        expect(route).toHaveProperty("path");
        expect(route).toHaveProperty("name");
        expect(route).toHaveProperty("component");
        expect(route).toHaveProperty("beforeEnter");
        expect(typeof route.path).toBe("string");
        expect(typeof route.name).toBe("string");
        expect(typeof route.beforeEnter).toBe("function");
      });
    });

    // Test 51: Should have valid route structure for all iam children
    it("should have valid route structure for all iam children", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      iamRoute.children.forEach((child: any) => {
        expect(child).toHaveProperty("path");
        expect(child).toHaveProperty("name");
        expect(child).toHaveProperty("component");
        expect(child).toHaveProperty("beforeEnter");
        expect(typeof child.path).toBe("string");
        expect(typeof child.name).toBe("string");
        expect(typeof child.beforeEnter).toBe("function");
      });
    });
  });

  describe("Component Imports", () => {
    // Test 52: Should have component function for iam route
    it("should have component function for iam route", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      expect(typeof iamRoute.component).toBe("function");
    });

    // Test 53: Should have component for users route
    it("should have component for users route", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const usersRoute = iamRoute.children.find((child: any) => child.name === "users");
      expect(usersRoute.component).toBeDefined();
    });

    // Test 54: Should have component for serviceAccounts route
    it("should have component for serviceAccounts route", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const serviceAccountsRoute = iamRoute.children.find(
        (child: any) => child.name === "serviceAccounts",
      );
      expect(serviceAccountsRoute.component).toBeDefined();
    });

    // Test 55: Should have component for organizations route
    it("should have component for organizations route", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const organizationsRoute = iamRoute.children.find(
        (child: any) => child.name === "organizations",
      );
      expect(organizationsRoute.component).toBeDefined();
    });
  });

  describe("Cloud/Enterprise Component Imports", () => {
    beforeEach(async () => {
      const config = await import("@/aws-exports");
      config.default.isCloud = "true";
      config.default.isEnterprise = "false";
    });

    // Test 57: Should have component for groups route
    it("should have component for groups route", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const groupsRoute = iamRoute.children.find((child: any) => child.name === "groups");
      expect(typeof groupsRoute.component).toBe("function");
    });

    // Test 58: Should have component for editGroup route
    it("should have component for editGroup route", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const editGroupRoute = iamRoute.children.find((child: any) => child.name === "editGroup");
      expect(typeof editGroupRoute.component).toBe("function");
    });

    // Test 59: Should have component for roles route
    it("should have component for roles route", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const rolesRoute = iamRoute.children.find((child: any) => child.name === "roles");
      expect(typeof rolesRoute.component).toBe("function");
    });

    // Test 60: Should have component for editRole route
    it("should have component for editRole route", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const editRoleRoute = iamRoute.children.find((child: any) => child.name === "editRole");
      expect(typeof editRoleRoute.component).toBe("function");
    });

    // Test 61: Should have component for quota route
    it("should have component for quota route", () => {
      const routes = useEnterpriseRoutes();
      const iamRoute = routes.find((route: any) => route.name === "iam");
      const quotaRoute = iamRoute.children.find((child: any) => child.name === "quota");
      expect(typeof quotaRoute.component).toBe("function");
    });
  });

  describe("Edge Cases and Error Scenarios", () => {
    // Test 62: Should handle config with undefined values
    it("should handle config with undefined values", async () => {
      const config = await import("@/aws-exports");
      config.default.isCloud = undefined;
      config.default.isEnterprise = undefined;

      const routes = useEnterpriseRoutes();
      expect(routes.length).toBe(19); // Always registered now (oncall/incidents locked, not absent, in OSS)
    });

    // Test 63: Should handle config with null values
    it("should handle config with null values", async () => {
      const config = await import("@/aws-exports");
      config.default.isCloud = null;
      config.default.isEnterprise = null;

      const routes = useEnterpriseRoutes();
      expect(routes.length).toBe(19); // Always registered now (oncall/incidents locked, not absent, in OSS)
    });

    // Test 64: Should handle config with non-string values
    it("should handle config with non-string values", async () => {
      const config = await import("@/aws-exports");
      config.default.isCloud = true;
      config.default.isEnterprise = false;

      const routes = useEnterpriseRoutes();
      expect(routes.length).toBe(19); // Always registered now (oncall/incidents locked, not absent, in OSS)
    });

    // Test 65: Should handle config with empty string values
    it("should handle config with empty string values", async () => {
      const config = await import("@/aws-exports");
      config.default.isCloud = "";
      config.default.isEnterprise = "";

      const routes = useEnterpriseRoutes();
      expect(routes.length).toBe(19); // Always registered now (oncall/incidents locked, not absent, in OSS)
    });

    // Test 66: Should handle mixed string cases
    it("should handle mixed string cases", async () => {
      const config = await import("@/aws-exports");
      config.default.isCloud = "True";
      config.default.isEnterprise = "TRUE";

      const routes = useEnterpriseRoutes();
      expect(routes.length).toBe(19); // Always registered now (oncall/incidents locked, not absent, in OSS)
    });

    // Test 67: Should maintain iam route as first element
    it("should maintain iam route as first element", async () => {
      const config = await import("@/aws-exports");
      config.default.isCloud = "true";
      config.default.isEnterprise = "true";

      const routes = useEnterpriseRoutes();
      expect(routes[0].name).toBe("iam");
    });

    // Test 68: Should properly add children routes without mutating original
    it("should properly add children routes without mutating original", async () => {
      const config = await import("@/aws-exports");
      config.default.isCloud = "false";
      config.default.isEnterprise = "false";

      const routes1 = useEnterpriseRoutes();
      const originalChildrenCount = routes1[0].children.length;

      config.default.isCloud = "true";
      const routes2 = useEnterpriseRoutes();
      const newChildrenCount = routes2[0].children.length;

      expect(newChildrenCount).toBeGreaterThan(originalChildrenCount);
    });

    // Test 69: Should not add duplicate routes when called multiple times
    it("should not add duplicate routes when called multiple times", async () => {
      const config = await import("@/aws-exports");
      config.default.isCloud = "true";
      config.default.isEnterprise = "true";

      const routes1 = useEnterpriseRoutes();
      const routes2 = useEnterpriseRoutes();

      expect(routes1.length).toBe(routes2.length);
      expect(routes1[0].children.length).toBe(routes2[0].children.length);
    });

    // Test 70: Should handle route name uniqueness
    it("should handle route name uniqueness", async () => {
      const config = await import("@/aws-exports");
      config.default.isCloud = "true";
      config.default.isEnterprise = "true";

      const routes = useEnterpriseRoutes();
      const allRouteNames = routes.map((route: any) => route.name);
      const allChildNames = routes[0].children.map((child: any) => child.name);
      // Parent routes such as the AI Factory shell have no name of their own.
      const allNames = [...allRouteNames, ...allChildNames].filter(Boolean);

      const uniqueNames = [...new Set(allNames)];
      expect(uniqueNames.length).toBe(allNames.length); // No duplicates
    });
  });

  // Route meta is untyped (`routes: any`), so a typo in a titleKey cannot be
  // caught by the compiler — this is the gate instead. An unresolvable key would
  // put the raw key in the browser tab.
  describe("meta.titleKey", () => {
    it("should only use i18n keys that exist in en-US.json", async () => {
      const config = await import("@/aws-exports");
      config.default.isCloud = "true";
      config.default.isEnterprise = "true";

      const titleKeys = collectTitleKeys(useEnterpriseRoutes());
      expect(titleKeys.length).toBeGreaterThan(0);

      for (const titleKey of titleKeys) {
        expect(enMessage(titleKey), `no en-US message for "${titleKey}"`).toBeTypeOf("string");
      }
    });
  });
});

describe("useEnterpriseRoutes lazy loading", () => {
  it("lazy-loads every route component", () => {
    const walk = (routes: any[]): void =>
      routes.forEach((route) => {
        if (route.component) expect(typeof route.component, route.path).toBe("function");
        if (route.children) walk(route.children);
      });
    walk(useEnterpriseRoutes());
  });

  describe("AutoObserve is enterprise-only", () => {
    const autoobserveRoutes = () =>
      useEnterpriseRoutes().filter((route: any) => String(route.path).includes("autoobserve"));

    it.each([
      ["an OSS build", "false", "false"],
      ["a cloud build without enterprise", "true", "false"],
    ])("registers no AutoObserve route in %s", async (_name, isCloud, isEnterprise) => {
      const config = await import("@/aws-exports");
      config.default.isCloud = isCloud;
      config.default.isEnterprise = isEnterprise;
      expect(autoobserveRoutes()).toEqual([]);
    });

    it("registers the AutoObserve routes in an enterprise build", async () => {
      const config = await import("@/aws-exports");
      config.default.isCloud = "false";
      config.default.isEnterprise = "true";
      expect(autoobserveRoutes().map((route: any) => route.name)).toContain("autoobserve");
    });

    it("keeps each AutoObserve sub-page's access denials apart, so What I've changed never counts the home's (T3-N7)", async () => {
      const config = await import("@/aws-exports");
      config.default.isCloud = "false";
      config.default.isEnterprise = "true";
      const home = autoobserveRoutes().find((route: any) => route.name === "autoobserve");
      expect(home.meta.accessScopeQuery).toEqual(["page"]);
    });
  });
});
