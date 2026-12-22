import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import config from "@/aws-exports";
import i18n from "@/locales";
import enUS from "@/locales/languages/en-US.json";
import { raw, type TranslateFn } from "@/types/i18n";
import type { NavGateContext, NavItem } from "@/lib/core/Navbar/ONavbar.types";
import { buildFeatureGateContext } from "@/utils/enterpriseFeatures";
import { FIELD_ROWS, FIELD_SECTIONS } from "./fieldRows";
import { MATCHED_ROW_CAP, foldText as fold, rankMatches } from "./pageRanking";
import { OPTION_ROWS } from "./optionRows";
import { palettePages, type PalettePage } from "./palettePages";
import { PAGE_TABLE, createPaletteEnv, type PaletteEnvOptions } from "./pageTable";

const t = i18n.global.t as unknown as TranslateFn;
const view = { render: () => null };
const original = { cloud: config.isCloud, enterprise: config.isEnterprise };

const RAIL: [string, string][] = [
  ["home", "menu.home"],
  ["logs", "menu.search"],
  ["ingestion", "menu.ingestion"],
  ["iam", "menu.iam"],
  ["settings", "menu.settings"],
];

const names = new Set<string>([
  ...PAGE_TABLE.map((spec) => spec.route.name),
  ...OPTION_ROWS.map((option) => option.route ?? option.host.split(":")[0]),
  ...RAIL.map(([name]) => name),
]);

function gateContext(over: Partial<NavGateContext> = {}): NavGateContext {
  return {
    isEnterprise: true,
    isCloud: false,
    isMeta: false,
    rbac: true,
    serviceAccount: true,
    orgStorage: false,
    modelPricing: false,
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
    ...over,
  };
}

interface Setup {
  context?: Partial<NavGateContext>;
  zoConfig?: Record<string, any>;
  options?: PaletteEnvOptions;
}

const ENTERPRISE_NON_META: Setup = {};
const ENTERPRISE_META: Setup = { context: { isMeta: true } };
const CLOUD: Setup = { context: { isEnterprise: false, isCloud: true } };
const CLOUD_META: Setup = { context: { isEnterprise: false, isCloud: true, isMeta: true } };

function pagesFor(setup: Setup = {}): PalettePage[] {
  const context = gateContext(setup.context);
  config.isEnterprise = context.isEnterprise ? "true" : "false";
  config.isCloud = context.isCloud ? "true" : "false";
  const zoConfig = {
    meta_org: "acme",
    support_sessions_enabled: true,
    cipher_keys_enabled: true,
    ...setup.zoConfig,
  };
  context.features = zoConfig.features ?? {};
  const featureContext = buildFeatureGateContext(zoConfig);
  const env = createPaletteEnv(
    context,
    featureContext,
    zoConfig,
    { visible: true, locked: false },
    { adminKnown: true, ...setup.options },
  );
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [...names].map((name) => ({
      name,
      path: name === "correlationSettings" ? "/correlation/:tab?" : `/${name}`,
      component: view,
    })),
  });
  const links: NavItem[] = RAIL.map(([name, key]) => ({
    name,
    title: raw(t(key as never) as unknown as string),
    icon: "home",
    link: `/${name}`,
  }));
  return palettePages(links, false, context, featureContext, router, "acme", t, { env });
}

const find = (setup: Setup, typed: string) =>
  rankMatches(pagesFor(setup), typed, fold).slice(0, MATCHED_ROW_CAP);
const labels = (pages: PalettePage[]) => pages.map((page) => String(page.name));
const query = (page: PalettePage | undefined) =>
  (page?.route as { query: Record<string, string> }).query;

beforeEach(() => {
  config.isCloud = "false";
  config.isEnterprise = "true";
});
afterEach(() => {
  config.isCloud = original.cloud;
  config.isEnterprise = original.enterprise;
});

describe("settings field rows", () => {
  it.each(["scrap", "scrape", "scrape interval", "interval"])(
    "finds Scrape interval for %s and opens General on that field",
    (typed) => {
      const hit = find(ENTERPRISE_NON_META, typed).find((page) => page.leaf === "Scrape interval");
      expect(hit?.name).toBe("General Settings › Scrape interval");
      expect(hit?.sub).toBe("Settings");
      expect(hit?.route).toMatchObject({ name: "general" });
      expect(query(hit)).toEqual({
        org_identifier: "acme",
        field: "scrape_interval",
        palette_intent: expect.any(String),
      });
    },
  );

  it("ranks the field's own name ahead of the pages that merely share the word", () => {
    expect(find(ENTERPRISE_NON_META, "scrape interval")[0].leaf).toBe("Scrape interval");
    expect(find(ENTERPRISE_NON_META, "max series")[0].leaf).toBe("Max series per query");
  });

  it("opens an org parameter on its own field", () => {
    const hit = find(ENTERPRISE_NON_META, "trace id").find((p) => p.leaf === "Trace ID field name");
    expect(hit?.name).toBe("Organization Parameters › Trace ID field name");
    expect(hit?.route).toMatchObject({ name: "organizationSettings" });
    expect(query(hit).field).toBe("traceIdFieldName");
  });

  it("lists the _meta-only fields in the _meta org and hides them elsewhere", () => {
    const lockout = (setup: Setup) => labels(find(setup, "lockout"));
    expect(lockout(ENTERPRISE_META)).toContain("Password Policy › Failed attempts before lockout");
    expect(lockout(ENTERPRISE_NON_META)).toEqual([]);
    expect(lockout(CLOUD_META)).toEqual([]);
    const lifetime = (setup: Setup) => labels(find(setup, "session lifetime"));
    expect(lifetime(ENTERPRISE_META)).toEqual(["Password Policy › Session lifetime"]);
    expect(lifetime(CLOUD)).toEqual([]);
    const key = (setup: Setup) => labels(find(setup, "license key"));
    expect(key(ENTERPRISE_META)).toContain("License › License key");
    expect(key(ENTERPRISE_NON_META)).toEqual([]);
  });

  it("opens a _meta field in the meta org for a member who works in another org", () => {
    const hit = find({ options: { metaOrg: "meta1" } }, "session lifetime")[0];
    expect(hit?.name).toBe("Password Policy › Session lifetime");
    expect(hit?.metaOrg).toBe("meta1");
    expect(query(hit).org_identifier).toBe("meta1");
    expect(find({ options: { metaOrg: "meta1" } }, "license key")[0]?.metaOrg).toBe("meta1");
  });

  it("lists no field of a section the org does not have", () => {
    expect(labels(find(CLOUD, "retention"))).not.toContain(
      "Organization Parameters › Data retention defaults",
    );
    expect(labels(find(ENTERPRISE_NON_META, "retention"))).toContain(
      "Organization Parameters › Data retention defaults",
    );
    const red = "Organization Parameters › Automatic RED insights for traces";
    expect(labels(find(CLOUD, "red insights"))).not.toContain(red);
    expect(labels(find(ENTERPRISE_NON_META, "red insights"))).toContain(red);
    expect(labels(find(CLOUD, "ingestion logs"))).not.toContain(
      "Organization Parameters › Ingestion logs",
    );
    expect(labels(find(ENTERPRISE_NON_META, "ingestion logs"))).toContain(
      "Organization Parameters › Ingestion logs",
    );
  });

  it("gates a field on the rule its own row follows", () => {
    expect(labels(find(ENTERPRISE_NON_META, "lock screen"))).not.toContain(
      "General Settings › Lock-screen content",
    );
    const pushOn = { zoConfig: { oncall_enabled: true, oncall_push_on: true } };
    expect(labels(find({ ...ENTERPRISE_NON_META, ...pushOn }, "lock screen"))).toContain(
      "General Settings › Lock-screen content",
    );
    expect(labels(find(ENTERPRISE_NON_META, "custom logo"))).not.toContain(
      "General Settings › Custom logo text",
    );
    expect(labels(find(ENTERPRISE_META, "custom logo"))).toContain(
      "General Settings › Custom logo text",
    );
    expect(labels(find(ENTERPRISE_NON_META, "delete organization"))).not.toContain(
      "General Settings › Delete this organization",
    );
    expect(labels(find(CLOUD, "delete organization"))).toContain(
      "General Settings › Delete this organization",
    );
    expect(labels(find(CLOUD, "cross link"))).not.toContain(
      "Organization Parameters › Cross-Linking Configuration",
    );
    expect(labels(find({ zoConfig: { enable_cross_linking: true } }, "cross link"))).toContain(
      "Organization Parameters › Cross-Linking Configuration",
    );
  });
});

describe("every field row", () => {
  const listed = (setup: Setup) =>
    pagesFor(setup)
      .filter((page) => query(page).field)
      .map((page) => `${(page.route as { name: string }).name}:${query(page).field}`);
  const all = FIELD_ROWS.map((row) => `${row.host.split(":")[0]}:${row.query.field}`);

  it("is listed for some kind of org, so no gate leaves one unreachable", () => {
    const full = {
      zoConfig: { oncall_enabled: true, oncall_push_on: true, enable_cross_linking: true },
    };
    const reached = new Set([
      ...listed({ ...ENTERPRISE_META, ...full }),
      ...listed({ ...CLOUD_META, ...full }),
    ]);
    expect(all.filter((id) => !reached.has(id))).toEqual([]);
  });

  it("opens Nodes on its filters in the meta org only", () => {
    expect(labels(find(ENTERPRISE_META, "memory usage"))).toContain("Nodes › Memory usage (%)");
    expect(labels(find(ENTERPRISE_NON_META, "memory usage"))).not.toContain(
      "Nodes › Memory usage (%)",
    );
  });

  it("opens SSO Management on its claim parser in the meta org only", () => {
    expect(labels(find(ENTERPRISE_META, "claim parser"))).toContain(
      "SSO Management › Claim parser function",
    );
    expect(labels(find(ENTERPRISE_NON_META, "claim parser"))).toEqual([]);
  });
});

describe("IAM field rows", () => {
  it("opens the ingestion token form on its Splunk option", () => {
    const hit = find(ENTERPRISE_NON_META, "splunk")[0];
    expect(hit?.name).toBe("Ingestion Tokens › Also create a Splunk HEC token");
    expect(hit?.sub).toBe("IAM");
    expect(query(hit)).toEqual({
      org_identifier: "acme",
      action: "add",
      field: "splunk_token",
      palette_intent: expect.any(String),
    });
  });

  it("lists the Quotas controls only where Quotas is listed", () => {
    expect(labels(find(ENTERPRISE_META, "per second"))).toContain("Quotas › Per Second");
    expect(labels(find(ENTERPRISE_META, "select organization"))).toContain(
      "Quotas › Select Organization",
    );
    expect(labels(find(ENTERPRISE_NON_META, "per second"))).toEqual([]);
    expect(
      labels(
        find({ ...ENTERPRISE_META, options: { adminKnown: false, orgAdmin: false } }, "per second"),
      ),
    ).toEqual([]);
  });
});

describe("field row data", () => {
  it("opens every row on a field, re-firing on a repeat pick", () => {
    for (const row of FIELD_ROWS) {
      expect(row.intent, row.query.field).toBe(true);
      expect(row.query.field, String(row.host)).toMatch(/^[A-Za-z0-9_.]+$/);
    }
  });

  it("gives no two rows of a host the same field and label", () => {
    const seen = FIELD_ROWS.map((row) => `${row.host}|${row.query.field}|${String(row.label(t))}`);
    expect(seen.filter((key, i) => seen.indexOf(key) !== i)).toEqual([]);
  });

  it("resolves every label key from the en-US catalog", () => {
    const lookup = (key: string) =>
      key.split(".").reduce<any>((node, part) => node?.[part], enUS as any);
    for (const section of FIELD_SECTIONS) {
      for (const { label } of section.fields) expect(typeof lookup(label), label).toBe("string");
    }
  });
});

const WEB = resolve(__dirname, "../../..");
const read = (file: string) => readFileSync(resolve(WEB, "src", file), "utf8");

// The components each host's fields are marked in; a slug missing from them is a row that opens nowhere.
const SOURCES: Record<string, string[]> = {
  "general:": ["components/settings/General.vue"],
  "organizationSettings:": [
    "components/settings/OrganizationSettings.vue",
    "components/settings/DataRetentionDefaults.vue",
  ],
  "passwordPolicy:": ["components/settings/PasswordPolicy.vue"],
  "domainManagement:": ["components/settings/DomainManagement.vue"],
  "supportSessions:": [
    "components/settings/SupportSessions.vue",
    "components/settings/SupportSessionRequestForm.vue",
  ],
  "license:": ["components/settings/License.vue"],
  "nodes:": ["components/settings/Nodes.vue"],
  "ingestionTokens:": ["components/iam/IngestionTokens.vue"],
  "quota:": ["components/iam/quota/Quota.vue"],
};

describe("field markers in the pages", () => {
  it("names a source component for every host that has field rows", () => {
    expect([...new Set(FIELD_SECTIONS.map((section) => section.host))].sort()).toEqual(
      Object.keys(SOURCES).sort(),
    );
  });

  it("marks every row's slug in the page it opens", () => {
    for (const section of FIELD_SECTIONS) {
      const source = SOURCES[section.host].map(read).join("\n");
      for (const { slug } of section.fields) {
        const onSettingRow = new RegExp(`<OSettingRow[^>]*\\bname="${slug}"`).test(source);
        const marked = source.includes(`data-field="${slug}"`) || onSettingRow;
        expect(marked, `${section.host} ${slug}`).toBe(true);
      }
    }
  });

  it("leaves no marker in those pages that no row opens", () => {
    for (const [host, files] of Object.entries(SOURCES)) {
      const slugs = new Set(
        FIELD_SECTIONS.filter((section) => section.host === host).flatMap((section) =>
          section.fields.map((field) => field.slug),
        ),
      );
      for (const file of files) {
        const markers = [...read(file).matchAll(/data-field="([^"]+)"/g)].map((m) => m[1]);
        expect(
          markers.filter((slug) => !slugs.has(slug)),
          file,
        ).toEqual([]);
      }
    }
  });
});

// Rows that render a label but are not searchable fields: read-only status, per-record or
// state-dependent. `file` is skipped whole when the page is a table or a connected-account view.
const SKIPPED_FILES: Record<string, string> = {
  "AnomalyAlerting.vue": "not a Settings or IAM page",
  "SlackConnectEmpty.vue": "lists the workspaces on offer, one row per workspace",
  "SlackInsightsRow.vue": "generic row whose label comes from the caller",
  "SlackLinkingSection.vue": "exists only once a workspace is connected",
  "SlackWorkspaceCard.vue": "exists only once a workspace is connected",
  "GenAiAgentMappingSettings.vue": "AI Observability settings, not a Settings section",
  "ServiceIdentitySetup.vue": "a Correlation tab opened by its route param, not the field query",
  "LicenseOnlineRefreshCard.vue": "state-dependent status card of the License page",
  "LicenseStatusCard.vue": "state-dependent status card of the License page",
};

// A label too generic to name a row ("Status", "Default"), or one that repeats a covered row and
// collides with the History pages ("History retained" beside "Passwords remembered").
const SKIPPED_LABELS = new Set([
  "about.status_lbl",
  "settings.dataRetentionDefaults.defaultLabel",
  "passwordPolicy.historyMaxRetained",
]);

describe("every labelled row of the covered pages is covered or skipped", () => {
  const dir = resolve(WEB, "src/components/settings");
  const covered = new Set(
    FIELD_SECTIONS.flatMap((section) => section.fields.map((field) => field.label)),
  );
  const files = readdirSync(dir).filter((name) => name.endsWith(".vue"));

  it("covers or skips each OSettingRow label", () => {
    const uncovered: string[] = [];
    for (const file of files) {
      if (SKIPPED_FILES[file]) continue;
      const source = readFileSync(resolve(dir, file), "utf8");
      for (const m of source.matchAll(/<OSettingRow\b[^>]*?:label="t\('([^']+)'/gs)) {
        if (!covered.has(m[1] as never) && !SKIPPED_LABELS.has(m[1]))
          uncovered.push(`${file} ${m[1]}`);
      }
    }
    expect(uncovered).toEqual([]);
  });
});
