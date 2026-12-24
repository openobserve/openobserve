import { describe, expect, it } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import config from "@/aws-exports";
import i18n from "@/locales";
import { raw, type TranslateFn } from "@/types/i18n";
import type { NavGateContext, NavItem } from "@/lib/core/Navbar/ONavbar.types";
import { NAV_GROUPS } from "@/lib/core/Navbar/navGroups";
import { buildFeatureGateContext } from "@/utils/enterpriseFeatures";
import {
  CREATION_ACTIONS,
  NEEDS_TEMPLATE_HINT,
  fallbackFor,
  type CreationActionId,
} from "./creationActions";
import { realRoutersByEdition } from "@/test/unit/helpers/realRouters";
import { securityNavLinks } from "@/utils/security/nav";
import { pageId, palettePages } from "./palettePages";
import { PAGE_TABLE, createPaletteEnv } from "./pageTable";
import { creationRoute } from "./creationRoute";
import { CREATE_INTENT } from "./searchIntent";

const t = i18n.global.t as unknown as TranslateFn;
const NEW_FLOW_IDS = [
  "folder:slo",
  "synthetics-status-page",
  "synthetics-variable",
  "dataset",
  "dataset:import",
  "annotation-queue",
  "cost-alert",
  "fleet",
  "fleet-token",
  "fleet-collector",
  "fleet-config:import",
  "detection",
  "allowlist",
  "intel",
  "intel:import",
  "intel:import-feed",
  "semantic-groups:import",
];
const NONCE_CREATE_IDS = [
  "enrichment",
  "pipeline:destination",
  "stream",
  "user",
  "service-account",
  "group",
  "ingestion-token",
  "folder:dashboards",
  "folder:alerts",
  "folder:reports",
  "regex-pattern",
  "oncall-routing-rule",
  "alert-source",
  "organization",
  "secret",
  "secret-backend",
  "synthetics-token",
  "synthetics-location",
  "synthetics-location:import",
  "regex-pattern:import",
  "domain:link",
  "domain:mapping",
  "domain:block-users",
  "slack-workspace",
  "folder:synthetics",
  "folder:downtimes",
  "folder:prompts",
  "alert:template:import",
  "model-pricing:import",
  ...NEW_FLOW_IDS,
];
const action = (id: string) => CREATION_ACTIONS.find((candidate) => candidate.id === id)!;

describe("creation actions", () => {
  it("keeps the four original rows first, as the only ones an empty search shows", () => {
    expect(CREATION_ACTIONS.filter((a) => a.core).map((a) => a.id)).toEqual([
      "dashboard",
      "alert",
      "function",
      "pipeline",
    ]);
    expect(CREATION_ACTIONS.slice(0, 4).every((a) => a.core)).toBe(true);
  });

  it("gives every action its own id and its own label", () => {
    const ids = CREATION_ACTIONS.map((a) => a.id);
    expect(new Set(ids).size).toBe(ids.length);
    const labels = CREATION_ACTIONS.map((a) => a.label(t));
    expect(new Set(labels).size).toBe(labels.length);
    expect(action("alert:destination").label(t)).not.toBe(action("pipeline:destination").label(t));
  });

  it("keeps the intent protocol of the pages that consume it", () => {
    expect(creationRoute("dashboard", "acme")).toMatchObject({
      name: "dashboards",
      query: { org_identifier: "acme", action: "add", palette_intent: expect.any(String) },
    });
    expect(creationRoute("pipeline", "acme")).toMatchObject({ name: "createPipeline" });
    expect(creationRoute("alert:realtime", "acme")).toMatchObject({
      name: "alertList",
      query: { action: "add", alert_type: "realTime" },
    });
    expect(creationRoute("alert:import", "acme")).toMatchObject({
      name: "alertList",
      query: { action: "import" },
    });
  });

  it("opens the toolset and online-eval forms through the URL their pages read", () => {
    expect(creationRoute("ai-toolset", "acme")).toMatchObject({
      name: "aiToolsets",
      query: { org_identifier: "acme", action: "add" },
    });
    expect(creationRoute("eval:job", "acme")).toMatchObject({
      name: "aiEvaluations",
      query: { tab: "jobs", action: "add" },
    });
    expect(creationRoute("eval:scorer", "acme")).toMatchObject({
      query: { tab: "scorers", action: "add" },
    });
    expect(creationRoute("eval:score-config", "acme")).toMatchObject({
      query: { tab: "scoreConfigs", action: "add" },
    });
  });

  it("hosts each create row on the page row its form lives on", () => {
    expect(action("eval:job").page).toBe("aiEvaluations:jobs");
    expect(action("ai-toolset").page).toBe("aiToolsets:");
    expect(action("oncall-team").onCallWrite).toBe(true);
  });

  it("opens a fresh intent each time so a repeat pick re-fires the host page", () => {
    const first = creationRoute("function", "acme") as { query: { palette_intent: string } };
    const second = creationRoute("function", "acme") as { query: { palette_intent: string } };
    expect(first.query.palette_intent).not.toBe(second.query.palette_intent);
  });

  it("opens routes with their own create page for the rest", () => {
    expect(creationRoute("downtime", "acme")).toMatchObject({ name: "addDowntime" });
    expect(creationRoute("slo:import", "acme")).toMatchObject({ name: "importSlo" });
    expect(creationRoute("role", "acme")).toMatchObject({
      name: "roles",
      query: { startFrom: "custom" },
    });
    expect(creationRoute("synthetic:tls", "acme")).toMatchObject({
      name: "synthetics-add",
      query: { org_identifier: "acme", type: "tls" },
    });
    expect(action("synthetic:tls").label(t)).toBe("New SSL / TLS certificate check");
  });

  it("sends palette_intent only to the pages that read it", () => {
    const withIntent = CREATION_ACTIONS.filter(
      (a) => "palette_intent" in ((a.route("acme", "x") as { query: object }).query ?? {}),
    ).map((a) => a.id);
    expect(withIntent).toEqual([
      "dashboard",
      "alert",
      "function",
      "pipeline",
      "alert:scheduled",
      "alert:realtime",
      "alert:composite",
      "alert:import",
      "alert:template",
      ...NONCE_CREATE_IDS,
    ]);
    expect(creationRoute("cipher-key", "acme")).toEqual({
      name: "cipherKeys",
      query: { org_identifier: "acme", action: "add" },
    });
  });

  it("names the route each action builds, so the palette can check it is registered", () => {
    for (const a of CREATION_ACTIONS) {
      expect((a.route("o", "n") as { name: string }).name, a.id).toBe(a.routeName);
    }
  });

  it("waits for a template before offering a destination, as the Add button does", () => {
    expect(action("alert:destination").needsTemplate).toBe(true);
  });

  it("opens the create dialogs through a nonce, so a pick on the page itself re-fires", () => {
    for (const id of ["alert:template", "enrichment", "pipeline:destination"]) {
      expect(creationRoute(id as CreationActionId, "acme"), id).toMatchObject({
        query: { action: "add", palette_intent: expect.any(String) },
      });
    }
  });

  it("opens each create command on the host page that reads it", () => {
    const expected: [CreationActionId, string, Record<string, string>, string][] = [
      ["stream", "logstreams", { action: "add" }, "logstreams:"],
      ["user", "users", { action: "add" }, "iam:"],
      ["service-account", "serviceAccounts", { action: "add" }, "serviceAccounts:"],
      ["group", "groups", { action: "add" }, "groups:"],
      ["ingestion-token", "ingestionTokens", { action: "add" }, "ingestionTokens:"],
      ["regex-pattern", "regexPatterns", { action: "add" }, "regexPatterns:"],
      ["oncall-routing-rule", "onCallRouting", { action: "add" }, "onCallRouting:"],
      ["alert-source", "alertSources", { action: "add" }, "alertSources:"],
      ["organization", "organizations", { action: "add" }, "organizations:"],
      ["alert:composite", "alertList", { action: "add", alert_type: "composite" }, "alertList:"],
      ["folder:dashboards", "dashboards", { action: "addFolder" }, "dashboards:"],
      ["folder:alerts", "alertList", { action: "addFolder" }, "alertList:"],
      ["folder:reports", "reports", { action: "addFolder" }, "reports:"],
    ];
    for (const [id, name, query, page] of expected) {
      expect(creationRoute(id, "acme"), id).toMatchObject({
        name,
        query: { org_identifier: "acme", ...query, palette_intent: expect.any(String) },
      });
      expect(action(id).page, id).toBe(page);
    }
  });

  it("gates the commands whose form the server switches on", () => {
    expect(action("stream").available?.({ user_defined_schemas_enabled: true })).toBe(true);
    expect(action("stream").available?.({})).toBe(false);
    expect(action("alert:composite").available?.({ composite_alerts_available: true })).toBe(true);
    expect(action("alert:composite").available?.({})).toBe(false);
    expect(action("organization").available).toBeUndefined();
  });

  it("opens the settings and IAM create flows through the URL their pages read", () => {
    const expected: [CreationActionId, string, Record<string, string>, string][] = [
      ["secret", "secrets", { action: "add", tab: "secrets" }, "secrets:"],
      ["secret-backend", "secrets", { action: "add", tab: "backends" }, "secrets:"],
      ["synthetics-token", "syntheticsTokens", { action: "add" }, "syntheticsTokens:"],
      ["synthetics-location", "syntheticsLocations", { action: "add" }, "syntheticsLocations:"],
      [
        "synthetics-location:import",
        "syntheticsLocations",
        { action: "import" },
        "syntheticsLocations:",
      ],
      ["regex-pattern:import", "regexPatterns", { action: "import" }, "regexPatterns:"],
      ["domain:link", "orgDomainMapping", { action: "add", tab: "linked" }, "orgDomainMapping:"],
      [
        "domain:mapping",
        "orgDomainMapping",
        { action: "add", tab: "mappings" },
        "orgDomainMapping:",
      ],
      [
        "domain:block-users",
        "orgDomainMapping",
        { action: "add", tab: "access" },
        "orgDomainMapping:",
      ],
      ["slack-workspace", "slack", { action: "add" }, "slack:"],
    ];
    for (const [id, name, query, page] of expected) {
      expect(creationRoute(id, "acme"), id).toMatchObject({
        name,
        query: { org_identifier: "acme", ...query, palette_intent: expect.any(String) },
      });
      expect(action(id).page, id).toBe(page);
    }
  });

  it("opens the folder create form of every module whose list page mounts the folder rail", () => {
    const expected: [CreationActionId, string, Record<string, string>, string][] = [
      [
        "folder:synthetics",
        "synthetics",
        { action: "addFolder", section: "checks" },
        "synthetics:",
      ],
      ["folder:downtimes", "downtimes", { action: "addFolder" }, "downtimes:"],
      ["folder:prompts", "aiPrompts", { action: "addFolder" }, "aiPrompts:"],
    ];
    for (const [id, name, query, page] of expected) {
      expect(creationRoute(id, "acme"), id).toMatchObject({
        name,
        query: { org_identifier: "acme", ...query, palette_intent: expect.any(String) },
      });
      expect(action(id).page, id).toBe(page);
    }
  });

  it("opens the SLO folder form through the folder rail the SLO list shares with alerts", () => {
    expect(creationRoute("folder:slo", "acme")).toMatchObject({
      name: "sloList",
      query: { org_identifier: "acme", action: "addFolder", palette_intent: expect.any(String) },
    });
    expect(action("folder:slo").page).toBe("sloList:");
    expect(action("folder:slo").label(t)).toBe("New SLO folder");
  });

  it("opens the create flows of synthetics, AI, fleet, security and semantic groups through the URL their pages read", () => {
    const expected: [CreationActionId, string, Record<string, string>, string, string?][] = [
      [
        "synthetics-status-page",
        "synthetics",
        { action: "addStatusPage", section: "status-pages" },
        "synthetics:section=status-pages",
      ],
      [
        "synthetics-variable",
        "synthetics",
        { action: "addVariable", section: "variables" },
        "synthetics:section=variables",
      ],
      ["dataset", "aiDatasets", { action: "add" }, "aiDatasets:"],
      ["dataset:import", "aiDatasets", { action: "import" }, "aiDatasets:"],
      ["annotation-queue", "aiQueues", { action: "add" }, "aiQueues:"],
      ["cost-alert", "aiBudgets", { action: "add" }, "aiBudgets:"],
      ["fleet", "fleet", { tab: "fleets", action: "addFleet" }, "fleet:fleets"],
      ["fleet-token", "fleet", { tab: "fleets", action: "addToken" }, "fleet:fleets"],
      ["fleet-collector", "fleet", { tab: "fleets", action: "addCollector" }, "fleet:fleets"],
      [
        "fleet-config:import",
        "fleet",
        { tab: "configurations", action: "importYaml" },
        "fleet:configurations",
      ],
      ["detection", "securityDetections", { action: "add" }, "securityDetections:"],
      ["allowlist", "securityDetections", { action: "addAllowlist" }, "securityDetections:"],
      ["intel", "securityIntel", { action: "add" }, "securityIntel:"],
      ["intel:import", "securityIntel", { action: "import" }, "securityIntel:"],
      ["intel:import-feed", "securityIntel", { action: "importFeed" }, "securityIntel:"],
    ];
    for (const [id, name, query, page] of expected) {
      expect(creationRoute(id, "acme"), id).toMatchObject({
        name,
        query: { org_identifier: "acme", ...query, palette_intent: expect.any(String) },
      });
      expect(action(id).page, id).toBe(page);
    }
    expect(creationRoute("semantic-groups:import", "acme")).toMatchObject({
      name: "correlationSettings",
      params: { tab: "field-aliases" },
      query: { org_identifier: "acme", action: "import", palette_intent: expect.any(String) },
    });
    expect(action("semantic-groups:import").page).toBe(
      pageId({ name: "correlationSettings", params: { tab: "field-aliases" } }),
    );
  });

  it("labels the new flows in sentence case", () => {
    expect(Object.fromEntries(NEW_FLOW_IDS.map((id) => [id, String(action(id).label(t))]))).toEqual(
      {
        "folder:slo": "New SLO folder",
        "synthetics-status-page": "New status page",
        "synthetics-variable": "New synthetics variable",
        dataset: "New dataset",
        "dataset:import": "Import dataset",
        "annotation-queue": "New annotation queue",
        "cost-alert": "New AI cost alert",
        fleet: "New fleet",
        "fleet-token": "New enrollment token",
        "fleet-collector": "New collector install",
        "fleet-config:import": "Import fleet configuration YAML",
        detection: "New detection",
        allowlist: "New allowlist",
        intel: "New threat intel indicator",
        "intel:import": "Import threat intel file",
        "intel:import-feed": "Import threat intel feed",
        "semantic-groups:import": "Import semantic groups",
      },
    );
  });

  it("keeps over-generic words off the intent of the new create rows", () => {
    const generic: Record<string, string[]> = {
      detection: ["rule"],
      fleet: ["group"],
      "annotation-queue": ["label", "review"],
      "cost-alert": ["limit"],
      "intel:import-feed": ["url"],
      "synthetics-variable": ["environment"],
    };
    for (const [id, words] of Object.entries(generic))
      for (const word of words)
        expect(
          CREATE_INTENT[id as keyof typeof CREATE_INTENT] ?? [],
          `${id}: ${word}`,
        ).not.toContain(word);
  });

  it("lists the Security creates only where the Security feature is enabled", () => {
    const securityIds = ["detection", "allowlist", "intel", "intel:import", "intel:import-feed"];
    const saved = { enterprise: config.isEnterprise, cloud: config.isCloud };
    const state = (value: string) => ({ features: { security: value } });
    try {
      config.isEnterprise = "true";
      config.isCloud = "false";
      for (const id of securityIds) {
        expect(action(id).available?.(state("enabled")), id).toBe(true);
        expect(action(id).available?.(state("locked")), id).toBe(false);
        expect(action(id).available?.(state("hidden")), id).toBe(false);
      }
      config.isEnterprise = "false";
      for (const id of securityIds)
        expect(action(id).available?.(state("enabled")), id).toBe(false);
    } finally {
      config.isEnterprise = saved.enterprise;
      config.isCloud = saved.cloud;
    }
  });

  it("hosts the Security creates on the pages of the Security rail", () => {
    const rail = new Set(securityNavLinks(t).map((link) => pageId({ name: String(link.name) })));
    for (const id of ["detection", "allowlist", "intel", "intel:import", "intel:import-feed"])
      expect(rail.has(action(id).page), id).toBe(true);
  });

  it("opens the alert destination and template import dialogs their pages read", () => {
    expect(creationRoute("alert:destination:import", "acme")).toEqual({
      name: "alertDestinations",
      query: { org_identifier: "acme", action: "import" },
    });
    expect(creationRoute("alert:template:import", "acme")).toMatchObject({
      name: "alertTemplates",
      query: { org_identifier: "acme", action: "import", palette_intent: expect.any(String) },
    });
    expect(action("alert:destination:import").page).toBe("alertDestinations:");
    expect(action("alert:template:import").page).toBe("alertTemplates:");
    expect(action("alert:destination:import").needsTemplate).toBeUndefined();
  });

  it("opens the route-only create pages of AI Observability, analytics, RUM, autoresolve and fleet", () => {
    const expected: [CreationActionId, string, string][] = [
      ["experiment", "aiExperimentCreate", "aiExperiments:"],
      ["remote-task", "aiRemoteTaskCreate", "aiRemoteTasks:"],
      ["prompt", "aiPromptCreate", "aiPrompts:"],
      ["model-pricing", "modelPricingEditor", "modelPricing:"],
      ["funnel", "productAnalyticsFunnelBuilder", "productAnalyticsFunnels:"],
      ["named-event", "productAnalyticsEventNew", "productAnalyticsEvents:"],
      ["source-maps", "UploadSourceMaps", "SourceMaps:"],
      ["autoresolve-saved", "autoresolveSavedNew", "autoresolve:saved"],
    ];
    for (const [id, name, page] of expected) {
      expect(creationRoute(id, "acme"), id).toEqual({ name, query: { org_identifier: "acme" } });
      expect(action(id).page, id).toBe(page);
    }
    expect(creationRoute("model-pricing:import", "acme")).toMatchObject({
      name: "modelPricing",
      query: { org_identifier: "acme", action: "import", palette_intent: expect.any(String) },
    });
    expect(action("model-pricing:import").page).toBe("modelPricing:");
    expect(creationRoute("fleet-config", "acme")).toEqual({
      name: "fleetConfigEditor",
      params: { id: "new" },
      query: { org_identifier: "acme" },
    });
    expect(action("fleet-config").page).toBe("fleet:configurations");
  });

  it("labels every row in palette-owned sentence case, so the list reads as one voice", () => {
    expect(
      Object.fromEntries(
        [
          "eval:scorer",
          "banner",
          "alert:anomaly",
          "synthetic:browser",
          "synthetic:http",
          "synthetic:tcp",
          "synthetic:tls",
          "synthetic:ssh",
          "dashboard:import",
          "function:import",
          "slo:import",
        ].map((id) => [id, action(id).label(t)]),
      ),
    ).toEqual({
      "eval:scorer": "New scorer",
      banner: "New banner",
      "alert:anomaly": "New anomaly detection alert",
      "synthetic:browser": "New browser check",
      "synthetic:http": "New HTTP / API check",
      "synthetic:tcp": "New TCP port check",
      "synthetic:tls": "New SSL / TLS certificate check",
      "synthetic:ssh": "New SSH check",
      "dashboard:import": "Import dashboard",
      "function:import": "Import function",
      "slo:import": "Import SLO",
    });
  });

  it("keeps every label a sentence-case verb phrase, so labels cannot drift again", () => {
    const VERBS = ["New", "Import", "Upload", "Add", "Link", "Block"];
    const PROPER = new Set(["Slack"]);
    const offenders = CREATION_ACTIONS.flatMap((a) => {
      const words = String(a.label(t)).split(" ");
      const [verb, ...rest] = words;
      const titleCased = rest.filter((word) => /^[A-Z][a-z]/.test(word) && !PROPER.has(word));
      return VERBS.includes(verb) && titleCased.length === 0 && rest.length > 0 ? [] : [a.id];
    });
    expect(offenders).toEqual([]);
  });

  it("names a route that exists in at least one real edition router", () => {
    const routers = realRoutersByEdition();
    const unknown = CREATION_ACTIONS.filter(
      (a) => !routers.some((router) => router.hasRoute(a.routeName)),
    ).map((a) => `${a.id} -> ${a.routeName}`);
    expect(unknown).toEqual([]);
  });

  it("gives a template-gated action the alert-template create as its fallback", () => {
    const gated = CREATION_ACTIONS.filter((a) => a.needsTemplate).map((a) => a.id);
    expect(gated).toEqual([
      "alert",
      "alert:scheduled",
      "alert:realtime",
      "alert:composite",
      "alert:destination",
    ]);
    for (const id of gated) expect(fallbackFor(action(id))?.id, id).toBe("alert:template");
    expect(fallbackFor(action("alert:template"))).toBeUndefined();
    expect(t(NEEDS_TEMPLATE_HINT)).toBe("Create an alert template first");
  });

  it("hosts every action on a page the palette really lists, so a renamed id or route cannot drop one silently", () => {
    const railNames = new Set([
      "home",
      "logs",
      "traces",
      "dashboards",
      "reports",
      "synthetics",
      "aiObservability",
    ]);
    NAV_GROUPS.forEach((group) => {
      group.absorbs.forEach((name) => railNames.add(name));
      group.children.forEach((child) => child.requires && railNames.add(child.requires));
    });
    const links: NavItem[] = [...railNames].map((name) => ({
      name,
      title: raw(name),
      icon: "home",
      link: `/${name}`,
    }));
    const routeNames = new Set([
      ...railNames,
      ...PAGE_TABLE.map((entry) => entry.route.name),
      ...NAV_GROUPS.flatMap((group) => group.children.map((child) => child.name)),
    ]);
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [...routeNames].map((name) => ({
        name,
        path: name === "correlationSettings" ? "/correlation/:tab?" : `/${name}`,
        component: { render: () => null },
      })),
    });
    const saved = { enterprise: config.isEnterprise, cloud: config.isCloud };
    const listedIn = (edition: { isEnterprise: boolean; isCloud: boolean }) => {
      const context: NavGateContext = {
        isEnterprise: edition.isEnterprise,
        isCloud: edition.isCloud,
        isMeta: true,
        rbac: true,
        serviceAccount: true,
        orgStorage: false,
        modelPricing: true,
        serviceStreams: true,
        onlineEvals: true,
        oncallEnabled: true,
        databaseMonitoring: true,
        downtimesEnabled: true,
        alertCalibrationEnabled: true,
        fleetEnabled: true,
        telemetryAdvisorEnabled: true,
        autoresolveEnabled: true,
        hiddenMenus: new Set<string>(),
        features: {},
      };
      config.isEnterprise = String(edition.isEnterprise);
      config.isCloud = String(edition.isCloud);
      const zoConfig = {
        meta_org: "acme",
        cipher_keys_enabled: true,
        anomaly_detection_enabled: true,
        online_evals_enabled: true,
        model_pricing_enabled: true,
        slack_enabled: true,
        synthetics_private_locations_enabled: true,
      };
      const featureContext = buildFeatureGateContext(zoConfig);
      const env = createPaletteEnv(
        context,
        featureContext,
        zoConfig,
        { visible: true, locked: false },
        { adminKnown: true },
      );
      return palettePages(links, false, context, featureContext, router, "acme", t, { env }).map(
        (page) => page.id,
      );
    };
    try {
      const listed = new Set([
        ...listedIn({ isEnterprise: true, isCloud: false }),
        ...listedIn({ isEnterprise: false, isCloud: true }),
      ]);
      const security = new Set(
        securityNavLinks(t).map((link) => pageId({ name: String(link.name) })),
      );
      const missing = CREATION_ACTIONS.filter(
        (action) => !security.has(action.page) && !listed.has(action.page),
      ).map((action) => `${action.id} -> ${action.page}`);
      expect(missing).toEqual([]);
    } finally {
      config.isEnterprise = saved.enterprise;
      config.isCloud = saved.cloud;
    }
  });
});
