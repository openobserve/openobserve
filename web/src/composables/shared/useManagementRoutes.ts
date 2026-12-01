import config from "@/aws-exports";
import { routeGuard } from "@/utils/zincutils";
import {
  buildFeatureGateContext,
  checkFeatureAccess,
  featureLockedLocation,
  withFeatureGate,
} from "@/utils/enterpriseFeatures";
import { withLicenseFeature } from "@/utils/featureGate";
import { oncallRouteGuard } from "./oncallRouteGuard";
import { slackRouteGuard } from "./slackRouteGuard";

const Settings = () => import("@/components/settings/index.vue");

const useManagementRoutes = () => {
  const routes: any = [
    {
      path: "settings",
      name: "settings",
      component: Settings,
      meta: {
        keepAlive: true,
        titleKey: "menu.settings",
      },
      redirect: (to: any) => ({ name: "general", query: to.query }),
      beforeEnter(to: any, from: any, next: any) {
        routeGuard(to, from, next);
      },
      children: [
        {
          path: "general",
          name: "general",
          meta: {
            titleKey: "settings.groupGeneral",
            allowOnEmptyData: true,
          },
          component: () => import("@/components/settings/General.vue"),
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        {
          path: "organization",
          name: "organizationSettings",
          meta: {
            titleKey: "settings.orgLabel",
          },
          component: () => import("@/components/settings/OrganizationSettings.vue"),
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        // Notification destinations moved to /alert-destinations (Reliability).
        // Kept as a redirect so existing bookmarks and links still resolve.
        // The function form is required to carry the query across: callers pass
        // `org_identifier`, and `?action=import` opens the import view — an
        // object redirect would silently drop both.
        {
          path: "alert_destinations",
          redirect: (to: any) => ({ name: "alertDestinations", query: to.query }),
        },
        // Alert templates moved to /alert-templates (Reliability). Redirect kept
        // for the same reason as alert_destinations above, query included.
        {
          path: "templates",
          redirect: (to: any) => ({ name: "alertTemplates", query: to.query }),
        },
        // Alert Sources moved to /alert-sources (Reliability), same reasoning
        // as alert_destinations/templates above. Redirect kept for bookmarks;
        // the enterprise/cloud gate now lives on the target route itself
        // (router.ts), not on whether this redirect entry exists.
        {
          path: "alert_sources",
          redirect: (to: any) => ({ name: "alertSources", query: to.query }),
        },
        // Redirects kept for bookmarks after these moved to /ai under the same route names.
        {
          path: "llm_providers",
          redirect: (to: any) => ({ name: "llmProviders", query: to.query }),
        },
        {
          path: "gen_ai_agent_mapping",
          redirect: (to: any) => ({ name: "genAiAgentMapping", query: to.query }),
        },
        // LLM Model Pricing moved to the same Configure group (/ai/model-pricing).
        {
          path: "model_pricing",
          redirect: (to: any) => ({ name: "modelPricing", query: to.query }),
        },
        {
          path: "model_pricing/gaps",
          redirect: (to: any) => ({ name: "modelPricingGaps", query: to.query }),
        },
        {
          path: "model_pricing/edit",
          redirect: (to: any) => ({ name: "modelPricingEditor", query: to.query }),
        },
      ],
    },
  ];

  // Every edition registers it so OSS reaches the locked page; writes are gated inside the view.
  routes[0].children.push({
    path: "assistant/:tab?",
    name: "assistantSettings",
    component: () => import("@/components/settings/assistant/AssistantSettingsView.vue"),
    props: true,
    meta: { titleKey: "assistant.settings.title" },
    beforeEnter: withFeatureGate("aiAssistant", routeGuard),
  });

  // Shared stand-in page for any enterprise/cloud-only route this build
  // doesn't unlock — every `withFeatureGate` redirect lands here.
  routes.push({
    path: "enterprise-locked",
    name: "enterpriseFeatureLocked",
    component: () => import("@/components/EnterpriseFeatureLocked.vue"),
    meta: { titleKey: "enterpriseFeature.lockedTitle" },
    beforeEnter(to: any, from: any, next: any) {
      routeGuard(to, from, next);
    },
  });

  // Full-page listing of every enterprise feature (the same offer the header's
  // "Get enterprise for free" button shows in a modal) — a locked left-nav
  // item or left-side tab now routes here on click instead of a hover tooltip.
  routes.push({
    path: "enterprise-features",
    name: "enterpriseFeatures",
    component: () => import("@/views/EnterpriseFeatures.vue"),
    meta: { titleKey: "enterpriseFeature.featuresPageTitle" },
    beforeEnter(to: any, from: any, next: any) {
      routeGuard(to, from, next);
    },
  });

  // Public synthetics locations are the registry the Lambda venue dispatches
  // against, and synthetics ships in OSS — so this registers in every build. The
  // page itself lists public rows only; private locations stay enterprise.
  routes[0].children.push({
    path: "synthetics_locations",
    name: "syntheticsLocations",
    component: () => import("@/components/settings/SyntheticsLocationsList.vue"),
    // Locations are set up before the first check can run, so an empty org must reach this.
    meta: {
      keepAlive: true,
      titleKey: "routeTitles.syntheticsLocations",
      allowOnEmptyData: true,
      licenseFeature: "synthetics",
    },
    beforeEnter(to: any, from: any, next: any) {
      routeGuard(to, from, next);
    },
  });

  // Every edition: each resource type reports on the page itself when the build or role lacks it.
  routes[0].children.push({
    path: "terraform_export",
    name: "terraformExport",
    component: () => import("@/components/settings/TerraformExport.vue"),
    meta: { titleKey: "routeTitles.terraformExport" },
    beforeEnter(to: any, from: any, next: any) {
      routeGuard(to, from, next);
    },
  });

  // Always registered so a direct URL hits the locked page; the guard and rail hide it unless Slack is on.
  routes[0].children.push({
    path: "slack",
    name: "slack",
    component: () => import("@/components/settings/Slack.vue"),
    meta: {
      titleKey: "routeTitles.slackApp",
    },
    beforeEnter: slackRouteGuard,
  });
  // Alert Sources moved to a flat top-level route (router.ts, name
  // "alertSources") — no longer pushed here. It used to be conditional on
  // this same enterprise/cloud check; that gating now lives on the target
  // route's own beforeEnter instead.
  //
  // This batch is self-hosted-only — it does not exist on Cloud at all (not
  // even locked): Cloud users can't "upgrade" into managing their own nodes,
  // license, or cipher keys, so a pure-cloud build keeps excluding it
  // entirely, exactly as it did before this gating existed. OSS keeps
  // registering it (redirects to the locked page, except Nodes, which OSS
  // opens: see the `nodes` feature gate); self-hosted enterprise gets the
  // real pages.
  if (config.isEnterprise == "true" || config.isCloud != "true") {
    routes[0].children.push(
      ...[
        {
          path: "query_management",
          name: "query_management",
          component: () => import("@/components/queries/RunningQueries.vue"),
          meta: {
            keepAlive: true,
            titleKey: "settings.queryManagement",
            licenseFeature: "query_management",
          },
          beforeEnter: withFeatureGate("queryManagement", routeGuard),
        },
        {
          path: "cipher_keys",
          name: "cipherKeys",
          component: () => import("@/components/settings/CipherKeys.vue"),
          meta: {
            keepAlive: true,
            titleKey: "settings.cipherKeys",
          },
          beforeEnter: withFeatureGate("cipherKeys", routeGuard),
        },
        {
          // Old links and bookmarks keep working; `?action=` and `?id=` open the same form in the tab.
          path: "ai_toolsets",
          name: "aiToolsets",
          // A redirect record skips `beforeEnter`, so the redirect applies the gate itself.
          redirect: (to: any) =>
            checkFeatureAccess("aiToolsets", buildFeatureGateContext()).allowed
              ? { name: "assistantSettings", params: { tab: "toolsets" }, query: to.query }
              : featureLockedLocation("aiToolsets", to),
        },
        {
          // Memory is an assistant settings tab; old links land on it, gated like toolsets.
          path: "ai_memory",
          name: "aiMemory",
          redirect: (to: any) =>
            checkFeatureAccess("aiToolsets", buildFeatureGateContext()).allowed
              ? { name: "assistantSettings", params: { tab: "memory" }, query: to.query }
              : featureLockedLocation("aiToolsets", to),
        },
        {
          path: "pipeline_destinations",
          name: "pipelineDestinations",
          meta: {
            titleKey: "pipeline_destinations.header",
          },
          component: () => import("@/components/alerts/PipelinesDestinationList.vue"),
          beforeEnter: withFeatureGate("pipelineDestinations", routeGuard),
        },
        // Its API is mounted with on-call's, so the page exists only where on-call is on.
        withLicenseFeature("oncall", {
          path: "telephony",
          name: "telephonySettings",
          meta: {
            titleKey: "telephony.title",
          },
          component: () => import("@/components/settings/TelephonySettings.vue"),
          beforeEnter: withFeatureGate("oncall", oncallRouteGuard),
        }),
        {
          path: "storage_settings",
          name: "storageSettings",
          component: () => import("@/components/settings/OrgStorageSettings.vue"),
          meta: {
            titleKey: "routeTitles.storageSettings",
            licenseFeature: "byob",
          },
          beforeEnter: withFeatureGate("storageSettings", routeGuard),
        },
        {
          path: "nodes",
          name: "nodes",
          component: () => import("@/components/settings/Nodes.vue"),
          meta: {
            keepAlive: true,
            titleKey: "settings.nodes",
          },
          beforeEnter: withFeatureGate("nodes", routeGuard),
        },
        {
          path: "domain_management",
          name: "domainManagement",
          component: () => import("@/components/settings/DomainManagement.vue"),
          meta: {
            keepAlive: true,
            titleKey: "routeTitles.domainManagement",
          },
          beforeEnter: withFeatureGate("domainManagement", routeGuard),
        },
        {
          path: "regex_patterns",
          name: "regexPatterns",
          component: () => import("@/components/settings/RegexPatternList.vue"),
          meta: {
            keepAlive: true,
            titleKey: "routeTitles.regexPatterns",
          },
          beforeEnter: withFeatureGate("regexPatterns", routeGuard),
        },
        {
          path: "password_policy",
          name: "passwordPolicy",
          component: () => import("@/components/settings/PasswordPolicy.vue"),
          meta: {
            keepAlive: true,
            titleKey: "routeTitles.passwordPolicy",
          },
          beforeEnter: withFeatureGate("passwordPolicy", routeGuard),
        },
        {
          path: "correlation/:tab?",
          name: "correlationSettings",
          component: () => import("@/components/settings/CorrelationSettings.vue"),
          meta: {
            keepAlive: true,
            titleKey: "settings.correlationSettings",
          },
          beforeEnter: withFeatureGate("correlationSettings", routeGuard),
        },
        {
          path: "license",
          name: "license",
          component: () => import("@/components/settings/License.vue"),
          beforeEnter: withFeatureGate("license", routeGuard),
        },
        {
          path: "secrets",
          name: "secrets",
          component: () => import("@/views/Secrets/SecretsPage.vue"),
          meta: {
            keepAlive: true,
            titleKey: "secrets.title",
          },
          beforeEnter: withFeatureGate("secrets", routeGuard),
        },
        {
          path: "secret_store_status",
          name: "secretStoreStatus",
          component: () => import("@/views/Secrets/SecretStoreStatusPage.vue"),
          meta: {
            titleKey: "secrets.rootStatus.title",
          },
          beforeEnter: withFeatureGate("secrets", routeGuard),
        },
      ],
    );
  }
  // Announcements has no locked OSS page: its API exists only in enterprise.
  if (config.isEnterprise == "true") {
    routes[0].children.push(
      ...[
        {
          path: "announcements",
          name: "announcementBanners",
          component: () => import("@/components/settings/AnnouncementBannerList.vue"),
          meta: {
            keepAlive: true,
            titleKey: "announcements.settings.label",
          },
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        {
          path: "announcements/edit",
          name: "announcementBannerEditor",
          component: () => import("@/components/settings/AnnouncementBannerEditor.vue"),
          meta: {
            titleKey: "announcements.editor.routeTitle",
          },
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
      ],
    );
  }
  if (config.isCloud == "true") {
    routes[0].children.push(
      ...[
        {
          path: "organization_management",
          name: "orgnizationManagement",
          component: () => import("@/components/settings/OrganizationManagement.vue"),
          meta: {
            keepAlive: true,
            titleKey: "settings.organizationManagement",
          },
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        {
          path: "user_management",
          name: "userManagement",
          component: () => import("@/components/settings/UserManagement.vue"),
          meta: {
            titleKey: "settings.userManagement",
          },
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
        {
          path: "org_domain_mapping",
          name: "orgDomainMapping",
          component: () => import("@/components/settings/OrgDomainManagement.vue"),
          meta: {
            titleKey: "routeTitles.orgDomainMapping",
          },
          beforeEnter(to: any, from: any, next: any) {
            routeGuard(to, from, next);
          },
        },
      ],
    );
  }
  return routes;
};

export default useManagementRoutes;
