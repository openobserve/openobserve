import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";
import config from "@/aws-exports";
import i18n from "@/locales";
import enUS from "@/locales/languages/en-US.json";
import { raw, type TranslateFn } from "@/types/i18n";
import store from "@/stores";
import { RETENTION_STREAM_TYPES } from "@/utils/dataRetention";
import type { NavGateContext, NavItem } from "@/lib/core/Navbar/ONavbar.types";
import { buildFeatureGateContext } from "@/utils/enterpriseFeatures";
import { queryClient } from "@/composables/query/queryClient";
import { licenseKeys } from "@/services/license_server.querykeys";
import { slackKeys } from "@/services/slack.querykeys";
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
  ["alertList", "menu.alerts"],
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
      zoConfig: {
        oncall_enabled: true,
        oncall_push_on: true,
        enable_cross_linking: true,
        slack_enabled: true,
      },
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

const SLACK: Setup = { zoConfig: { slack_enabled: true } };
const PUSH = { zoConfig: { oncall_enabled: true, oncall_push_on: true } };

describe("Quota role limits", () => {
  it("opens the Role Limits tab, on the same terms as the tab", () => {
    const hit = find(ENTERPRISE_META, "role limits")[0];
    expect(hit?.name).toBe("Quotas › Role Limits");
    expect(query(hit)).toEqual({
      org_identifier: "acme",
      field: "quota_tabs",
      quota_tab: "role-limits",
      palette_intent: expect.any(String),
    });
    const hidden = { ...ENTERPRISE_META, zoConfig: { features: { rbac: "hidden" } } };
    expect(labels(find(hidden, "role limits"))).toEqual([]);
    const locked = { ...ENTERPRISE_META, zoConfig: { features: { rbac: "locked" } } };
    expect(labels(find(locked, "role limits"))).toContain("Quotas › Role Limits");
  });

  it("keeps the API Limits row for its own words only", () => {
    const rows = labels(find(ENTERPRISE_META, "role limits"));
    expect(rows).not.toContain("Quotas › API Limits");
    expect(labels(find(ENTERPRISE_META, "api limits"))).toContain("Quotas › API Limits");
  });
});

describe("Slack field rows", () => {
  it("opens the Slack sections and channel defaults", () => {
    const channels = find(SLACK, "channel defaults")[0];
    expect(channels?.name).toBe("Slack › Channel defaults");
    expect(query(channels).field).toBe("slack_channel_defaults");
    expect(labels(find(SLACK, "general"))).toContain("Slack › General");
    expect(labels(find(SLACK, "autoobserve"))).toContain("Slack › AutoObserve");
  });

  it("finds channel defaults in Slack alone, while channels still finds the destinations", () => {
    expect(labels(find(SLACK, "channel defaults"))).toEqual(["Slack › Channel defaults"]);
    expect(labels(find(SLACK, "channels"))).toEqual([
      "Reliability › Notification Destinations",
      "Slack › Channel defaults",
    ]);
  });

  it("opens the AutoObserve settings and linking by their own names", () => {
    const digest = find(SLACK, "daily digest")[0];
    expect(digest?.name).toBe("Slack › Daily digest time");
    expect(query(digest).field).toBe("slack_digest_time");
    expect(labels(find(SLACK, "allow changes"))).toContain("Slack › Allow changes from Slack");
    expect(labels(find(SLACK, "link people"))).toContain("Slack › Linking");
  });

  it("lists nothing where the Slack page is not listed", () => {
    expect(labels(find(ENTERPRISE_NON_META, "channel defaults"))).toEqual([]);
  });
});

describe("Slack field rows follow what the page renders", () => {
  const org = "slack-org";
  const SLACK_ROWS = [
    "Slack › Channel defaults",
    "Slack › Linking",
    "Slack › AutoObserve",
    "Slack › Daily digest time",
    "Slack › Post trial findings as they happen",
    "Slack › Allow changes from Slack",
  ];
  const typed = [
    "channel defaults",
    "link people",
    "autoobserve",
    "daily digest",
    "trial findings",
    "allow changes",
  ];
  const listed = () =>
    typed.map((word) => labels(find(SLACK, word)).filter((n) => n.startsWith("Slack ›")));
  const failWith = (key: readonly unknown[], status: number) =>
    queryClient
      .fetchQuery({
        queryKey: key,
        queryFn: () => Promise.reject({ response: { status } }),
        retry: false,
      })
      .catch(() => undefined);
  let selected: string;

  beforeEach(() => {
    selected = store.state.selectedOrganization?.identifier;
    store.state.selectedOrganization = { ...store.state.selectedOrganization, identifier: org };
  });
  afterEach(() => {
    queryClient.removeQueries({ queryKey: slackKeys.all(org) });
    store.state.selectedOrganization = {
      ...store.state.selectedOrganization,
      identifier: selected,
    };
  });

  it("lists every row while the workspace and insights are unread", () => {
    expect(listed().flat().sort()).toEqual([...SLACK_ROWS].sort());
  });

  it("lists every row for a connected workspace with insights", () => {
    queryClient.setQueryData(slackKeys.installations(org), { installations: [{ id: "i1" }] });
    queryClient.setQueryData(slackKeys.insightsSettings(org), { can_edit: true });
    expect(listed().flat().sort()).toEqual([...SLACK_ROWS].sort());
  });

  it("keeps General but drops the workspace and insight rows when none is connected", () => {
    queryClient.setQueryData(slackKeys.installations(org), { installations: [] });
    expect(listed().flat()).toEqual([]);
    expect(labels(find(SLACK, "general"))).toContain("Slack › General");
  });

  it("drops the workspace and insight rows when the page shows no access", async () => {
    await failWith(slackKeys.installations(org), 403);
    expect(listed().flat()).toEqual([]);
  });

  it("drops only the insight rows where the server has insights off", async () => {
    queryClient.setQueryData(slackKeys.installations(org), { installations: [{ id: "i1" }] });
    await failWith(slackKeys.insightsSettings(org), 404);
    expect(listed().flat().sort()).toEqual(["Slack › Channel defaults", "Slack › Linking"]);
    queryClient.removeQueries({ queryKey: slackKeys.insightsSettings(org) });
    await failWith(slackKeys.insightsSettings(org), 501);
    expect(listed().flat().sort()).toEqual(["Slack › Channel defaults", "Slack › Linking"]);
  });
});

describe("storage editor field rows", () => {
  it.each([
    ["region", "storage_region"],
    ["bucket name", "storage_bucket_name"],
    ["access key", "storage_access_key"],
    ["role arn", "storage_role_arn"],
    ["external id", "storage_external_id"],
  ])("opens the bucket page on %s", (typed, slug) => {
    const hit = find(ENTERPRISE_NON_META, typed).find((page) => query(page).field === slug);
    expect(hit?.route).toMatchObject({ name: "storageSettings" });
    expect(String(hit?.name)).toMatch(/^Bring your own bucket › /);
  });

  it("lists them only where the page is listed", () => {
    expect(labels(find(CLOUD, "external id"))).toEqual([]);
  });
});

describe("telephony field rows", () => {
  it("opens Telephony on its account and its call keys", () => {
    const account = find(ENTERPRISE_NON_META, "phone provider")[0];
    expect(account?.name).toBe("Telephony › Phone provider account");
    expect(query(account).field).toBe("telephony_account");
    const keys = find(ENTERPRISE_NON_META, "press 4")[0];
    expect(keys?.name).toBe("Telephony › Call keys");
    expect(query(keys).field).toBe("telephony_press4");
  });
});

describe("retention days per stream type", () => {
  it.each([
    ["logs", "Logs"],
    ["metrics", "Metrics"],
    ["traces", "Traces"],
    ["profiles", "Profiles"],
  ])("has a row for %s", (type, title) => {
    const hit = find(ENTERPRISE_NON_META, `${type} retention`)[0];
    expect(hit?.name).toBe(`Organization Parameters › ${title} retention (days)`);
    expect(query(hit).field).toBe(`retention_${type}`);
  });

  it("lists none where the data retention defaults are not", () => {
    expect(labels(find(CLOUD, "logs retention"))).not.toContain(
      "Organization Parameters › Logs retention (days)",
    );
  });
});

describe("fields General hides once the trial is over", () => {
  const settings = () => store.state.organizationData?.organizationSettings;
  const expire = (expiry: unknown) => {
    store.state.organizationData = {
      ...store.state.organizationData,
      organizationSettings: { ...settings(), free_trial_expiry: expiry },
    };
  };
  const hidden = ["scrape interval", "accent color", "query defaults", "max series", "theme"];

  afterEach(() => expire(undefined));

  it("lists them while the trial runs and for an org with none", () => {
    for (const typed of hidden) expect(find(CLOUD, typed).length, typed).toBeGreaterThan(0);
    expire((Date.now() + 5 * 86_400_000) * 1000);
    expect(labels(find(CLOUD, "scrape interval"))).toContain("General Settings › Scrape interval");
  });

  it("drops them when the trial has expired, as the page does", () => {
    expire((Date.now() - 86_400_000) * 1000);
    expect(labels(find(CLOUD, "scrape interval"))).not.toContain(
      "General Settings › Scrape interval",
    );
    for (const typed of hidden)
      expect(labels(find(CLOUD, typed)).filter((n) => n.startsWith("General Settings ›"))).toEqual(
        [],
      );
    const mobile = { ...CLOUD, context: { ...CLOUD.context, isEnterprise: true }, ...PUSH };
    expect(labels(find(mobile, "lock screen"))).toEqual([]);
    expect(labels(find(CLOUD_META, "custom logo"))).toEqual([]);
  });

  it("keeps the organization deletion, which the page still offers", () => {
    expire((Date.now() - 86_400_000) * 1000);
    expect(labels(find(CLOUD, "delete organization"))).toContain(
      "General Settings › Delete this organization",
    );
  });
});

describe("branding for a _meta member working in another org", () => {
  afterEach(() => {
    store.state.organizationData = {
      ...store.state.organizationData,
      organizationSettings: {
        ...store.state.organizationData?.organizationSettings,
        free_trial_expiry: undefined,
      },
    };
  });

  it("keeps the rows when the org they work in has a lapsed trial", () => {
    store.state.organizationData = {
      ...store.state.organizationData,
      organizationSettings: {
        ...store.state.organizationData?.organizationSettings,
        free_trial_expiry: (Date.now() - 86_400_000) * 1000,
      },
    };
    const hit = find({ options: { metaOrg: "meta1" } }, "custom logo")[0];
    expect(hit?.name).toBe("General Settings › Custom logo text");
    expect(hit?.metaOrg).toBe("meta1");
  });

  it("marks the branding rows to open in the _meta org, judged by its rules", () => {
    const slugs = ["branding", "custom_logo_text", "logo"];
    const rows = FIELD_ROWS.filter((row) => slugs.includes(row.query.field));
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => row.inMeta)).toBe(true);
    const zoConfig = { meta_org: "acme" };
    const env = createPaletteEnv(
      gateContext({ isMeta: false }),
      buildFeatureGateContext(zoConfig),
      zoConfig,
      { visible: true, locked: false },
      { adminKnown: true, metaOrg: "meta1" },
    );
    for (const row of rows) {
      expect(row.when?.(env, {}).visible, row.query.field).not.toBe(true);
      expect(row.when?.(env.meta!.env, {}).visible, row.query.field).toBe(true);
    }
  });

  it("opens branding in the _meta org for a member who works in another org", () => {
    const hit = find({ options: { metaOrg: "meta1" } }, "custom logo")[0];
    expect(hit?.name).toBe("General Settings › Custom logo text");
    expect(hit?.metaOrg).toBe("meta1");
    expect(query(hit).org_identifier).toBe("meta1");
  });

  it("lists no branding row for a user who is not a _meta member", () => {
    expect(labels(find(ENTERPRISE_NON_META, "custom logo"))).toEqual([]);
  });

  it("marks no other row", () => {
    expect(FIELD_ROWS.filter((row) => row.inMeta).length).toBe(3);
  });
});

describe("Quota controls that wait for an organization", () => {
  it("lets the page stand the org picker in for them", () => {
    const source = read("components/iam/quota/Quota.vue");
    expect(source).toMatch(/data-field-for="[^"]*\bedit_quota\b[^"]*"/);
    expect(source).toMatch(/data-field-for="[^"]*\bquota_time_unit\b[^"]*"/);
  });
});

describe("License fields", () => {
  it("lists the licence's own fields unless the licence is known to be missing", () => {
    expect(labels(find(ENTERPRISE_META, "expires"))).toContain("License › Expires at");
    queryClient.setQueryData(licenseKeys.get(), { license: null, installation_id: "x" });
    try {
      expect(labels(find(ENTERPRISE_META, "expires"))).not.toContain("License › Expires at");
      expect(labels(find(ENTERPRISE_META, "installation id"))).toContain(
        "License › Installation ID",
      );
      expect(labels(find(ENTERPRISE_META, "license key"))).toContain("License › License key");
    } finally {
      queryClient.removeQueries({ queryKey: licenseKeys.get() });
    }
    queryClient.setQueryData(licenseKeys.get(), { license: { license_id: "1" } });
    try {
      expect(labels(find(ENTERPRISE_META, "expires"))).toContain("License › Expires at");
    } finally {
      queryClient.removeQueries({ queryKey: licenseKeys.get() });
    }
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
  "slack:": [
    "components/settings/Slack.vue",
    "components/settings/SlackChannelDefaults.vue",
    "components/settings/SlackInsightsSection.vue",
    "components/settings/SlackLinkingSection.vue",
  ],
  "storageSettings:": ["components/settings/OrgStorageSettings.vue"],
  "telephonySettings:": [
    "components/settings/TelephonySettings.vue",
    "components/settings/TelephonyAccountCard.vue",
    "components/settings/TelephonyPress4Row.vue",
  ],
};

const standInTokens = (source: string) =>
  [...source.matchAll(/data-field-for="([^"]+)"/g)].flatMap((m) => m[1].split(/\s+/));

// Rows rendered from a list name their slug in the script, and count only if the template binds it.
const listMarkers = (source: string) =>
  source.includes(':data-field="field.dataField"')
    ? [...source.matchAll(/\bdataField: "([^"]+)"/g)].map((m) => m[1])
    : [];

// A binding such as `retention_${row.type}` marks one slug per stream type the page can add.
const dynamicMarkers = (source: string) => [
  ...[...source.matchAll(/:data-field="`([^`$]*)\$\{row\.type\}`"/g)].flatMap((m) =>
    RETENTION_STREAM_TYPES.map((type) => `${m[1]}${type}`),
  ),
  ...listMarkers(source),
];

// Slugs with no exact marker, each opened through a stand-in; keep this list to what cannot render.
const STAND_IN_ONLY: Record<string, string> = {};

describe("field markers in the pages", () => {
  it("names a source component for every host that has field rows", () => {
    expect([...new Set(FIELD_SECTIONS.map((section) => section.host))].sort()).toEqual(
      Object.keys(SOURCES).sort(),
    );
  });

  it("marks every row's slug exactly in the page it opens, bar the stand-in-only ones", () => {
    for (const section of FIELD_SECTIONS) {
      const source = SOURCES[section.host].map(read).join("\n");
      for (const { slug } of section.fields) {
        const exact =
          source.includes(`data-field="${slug}"`) ||
          new RegExp(`<OSettingRow[^>]*\\bname="${slug}"`).test(source) ||
          dynamicMarkers(source).includes(slug);
        if (slug in STAND_IN_ONLY) {
          expect(
            exact,
            `${section.host} ${slug} now has a marker: drop it from STAND_IN_ONLY`,
          ).toBe(false);
          expect(standInTokens(source), `${section.host} ${slug}`).toContain(slug);
        } else {
          expect(exact, `${section.host} ${slug}`).toBe(true);
        }
      }
    }
  });

  it("never stands a whole Slack page in for a missing field", () => {
    const source = read("components/settings/Slack.vue");
    const root = source.slice(
      source.indexOf("<template>"),
      source.indexOf('data-test="slack-settings"'),
    );
    expect(root).not.toContain("data-field-for");
    expect(source).toMatch(/<SlackConnectEmpty\s+data-field-for="slack_general"/);
  });

  it("allows a stand-in-only slug only for a row that exists", () => {
    const slugs = FIELD_SECTIONS.flatMap((section) => section.fields.map((field) => field.slug));
    expect(Object.keys(STAND_IN_ONLY).filter((slug) => !slugs.includes(slug))).toEqual([]);
  });

  it("names only fields of the host in a stand-in", () => {
    for (const [host, files] of Object.entries(SOURCES)) {
      const slugs = new Set(
        FIELD_SECTIONS.filter((section) => section.host === host).flatMap((section) =>
          section.fields.map((field) => field.slug),
        ),
      );
      for (const file of files)
        expect(
          standInTokens(read(file)).filter((slug) => !slugs.has(slug)),
          file,
        ).toEqual([]);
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
        const markers = [
          ...[...read(file).matchAll(/(?<!:)data-field="([^"]+)"/g)].map((m) => m[1]),
          ...dynamicMarkers(read(file)),
        ];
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
