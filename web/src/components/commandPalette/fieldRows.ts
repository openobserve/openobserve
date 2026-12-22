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

import type { I18nKey, TranslateFn } from "@/types/i18n";
import { checkFeatureAccess } from "@/utils/enterpriseFeatures";
import type { SectionAccess } from "@/utils/sectionAccess";
import type { OptionRow } from "./optionRows";
import type { PaletteEnv } from "./pageTable";

type Rule = (_env: PaletteEnv) => SectionAccess;

/** A named setting in a page; `slug` is the page's `data-field` marker the palette scrolls to. */
export interface FieldSpec {
  slug: string;
  label: I18nKey;
  keywords?: string[];
  /** The rule the page itself applies to the field, on top of the section's. */
  when?: Rule;
  /** Query the page needs besides `field`, such as the action that opens the form holding it. */
  extra?: Record<string, string>;
}

export interface FieldSection {
  /** Id of the listed page the fields live in; its own access gate applies to every field. */
  host: string;
  fields: FieldSpec[];
}

const enterprise: Rule = (env) => ({ visible: env.context.isEnterprise });
const selfHosted: Rule = (env) => ({ visible: !env.context.isCloud });
const metaBranding: Rule = (env) => ({
  visible:
    checkFeatureAccess("customBranding", env.featureContext).visible &&
    env.context.isMeta &&
    !!env.zoConfig.meta_org,
});
// Org deletion is a Cloud self-service flow that the page offers only to an admin.
const orgDeletion: Rule = (env) => ({ visible: env.context.isCloud && env.adminKnown });
const mobileApp: Rule = (env) => ({
  visible:
    env.context.isEnterprise &&
    env.zoConfig.oncall_enabled === true &&
    env.zoConfig.oncall_push_on === true,
});
const crossLinking: Rule = (env) => ({ visible: !!env.zoConfig.enable_cross_linking });

const field = (
  slug: string,
  label: I18nKey,
  keywords?: string[],
  when?: Rule,
  extra?: Record<string, string>,
): FieldSpec => ({ slug, label, keywords, when, extra });

const PASSWORD_POLICY: FieldSpec[] = [
  field("complexity", "passwordPolicy.complexity", ["password rules", "strength"]),
  field("min_length", "passwordPolicy.minLength", ["password length", "characters"]),
  field("max_length", "passwordPolicy.maxLength", ["password length", "characters"]),
  field("require_uppercase", "passwordPolicy.requireUppercase", ["capital", "upper case"]),
  field("require_lowercase", "passwordPolicy.requireLowercase", ["lower case"]),
  field("require_digit", "passwordPolicy.requireDigit", ["number", "numeric"]),
  field("require_special", "passwordPolicy.requireSpecial", ["symbol", "punctuation"]),
  field("special_char_set", "passwordPolicy.specialCharSet", ["symbol", "punctuation"]),
  field("rotation", "passwordPolicy.rotation", ["expire", "expiry", "change password"]),
  field("rotation_days", "passwordPolicy.rotationDays", ["expire", "expiry", "days"]),
  field("rotation_warning_days", "passwordPolicy.rotationWarningDays", ["expire", "reminder"]),
  field("reuse", "passwordPolicy.reuse", ["history", "previous passwords"]),
  field("history_count", "passwordPolicy.historyCount", ["reuse", "previous passwords"]),
  field("lockout", "passwordPolicy.lockout", ["lock out", "brute force", "failed login"]),
  field("lockout.threshold", "passwordPolicy.lockoutThreshold", ["lock out", "failed login"]),
  field("lockout.start_secs", "passwordPolicy.lockoutStartSecs", ["lock out", "seconds"]),
  field("lockout.max_secs", "passwordPolicy.lockoutMaxSecs", ["lock out", "seconds"]),
  field("lockout.bucket_size", "passwordPolicy.lockoutBucketSize", ["lock out", "attempts"]),
  field("lockout.backoff", "passwordPolicy.lockoutBackoff", ["lock out", "exponential", "linear"]),
  field("session_enforcement", "passwordPolicy.sessionEnforcement", ["cookie", "login"]),
  field("cookie_max_age_secs", "passwordPolicy.cookieMaxAge", [
    "session timeout",
    "cookie",
    "login expiry",
  ]),
  field("apply_to_root", "passwordPolicy.applyToRoot", ["root user", "admin account"]),
];

/** Every named setting the palette opens: each slug is a `data-field` in the host's page source. */
export const FIELD_SECTIONS: FieldSection[] = [
  {
    host: "general:",
    fields: [
      field("theme", "settings.general.themeTitle", ["dark mode", "light mode", "appearance"]),
      field("accent_color", "settings.general.accentColorLabel", [
        "color",
        "colour",
        "brand color",
        "reset colors",
      ]),
      field("query_defaults", "settings.general.queryDefaultsTitle", ["promql", "metrics"]),
      field("scrape_interval", "settings.general.scrapeIntervalLabel", [
        "metrics collection",
        "seconds",
        "prometheus",
      ]),
      field("max_series_per_query", "settings.general.maxSeriesLabel", [
        "promql",
        "limit",
        "cardinality",
      ]),
      field("mobile_app", "settings.general.mobileAppTitle", ["phone", "pager", "push"], mobileApp),
      field(
        "oncall_lock_screen",
        "settings.general.lockScreenLabel",
        ["phone", "notification", "push"],
        mobileApp,
      ),
      field(
        "oncall_require_unlock",
        "settings.general.requireUnlockLabel",
        ["phone", "acknowledge", "push"],
        mobileApp,
      ),
      field("branding", "settings.general.brandingTitle", ["white label", "rebrand"], metaBranding),
      field("custom_logo_text", "settings.customLogoText", ["logo", "white label"], metaBranding),
      field("logo", "settings.general.logoTitle", ["logo", "image", "white label"], metaBranding),
      field("danger_zone", "settings.dangerZone", ["remove", "destroy"], orgDeletion),
      field(
        "delete_org",
        "settings.deleteOrganizationTitle",
        ["remove organization", "destroy"],
        orgDeletion,
      ),
    ],
  },
  {
    host: "organizationSettings:",
    fields: [
      field("traceIdFieldName", "settings.traceIdFieldName", [
        "trace_id",
        "link logs to traces",
        "correlation",
      ]),
      field("spanIdFieldName", "settings.spanIdFieldName", ["span_id", "correlation"]),
      field(
        "toggleIngestionLogs",
        "settings.toggleIngestionLogsLabel",
        ["toggle ingestion logs", "ingestion errors", "failed ingestion"],
        selfHosted,
      ),
      field("usageStreamEnabled", "settings.usageStreamEnabledLabel", [
        "usage",
        "_usage",
        "billing data",
      ]),
      field(
        "redInsightsEnabled",
        "settings.redInsightsEnabledLabel",
        ["red", "rate error duration", "anomaly"],
        enterprise,
      ),
      field(
        "aiRcaThreadToolOutput",
        "settings.aiRcaThreadToolOutputLabel",
        ["rca", "root cause", "incident", "raw tool output"],
        enterprise,
      ),
      field(
        "data_retention",
        "settings.dataRetentionDefaults.title",
        ["retention", "ttl", "days", "keep forever"],
        enterprise,
      ),
      field(
        "cross_links",
        "crossLinks.orgConfigTitle",
        ["cross link", "crosslink", "links between streams"],
        crossLinking,
      ),
    ],
  },
  { host: "passwordPolicy:", fields: PASSWORD_POLICY },
  {
    host: "domainManagement:",
    fields: [
      field("claim_parser", "settings.domainManagement.claimParserLabel", [
        "claim parser",
        "sso",
        "vrl",
        "function",
      ]),
      field("domain_restrictions", "settings.domainManagement.restrictionsTitle", [
        "allowlist",
        "blocklist",
        "allow",
        "block",
      ]),
      field("new_domain", "settings.domainManagement.domainLabel", ["add domain", "email domain"]),
      field("sign_in_methods", "settings.signInMethods.tab", ["login", "ldap", "saml", "oidc"]),
    ],
  },
  {
    host: "supportSessions:",
    fields: [
      field("request", "supportSessions.request.title", ["root access", "troubleshoot"]),
      field("request_org", "supportSessions.request.org", ["tenant"]),
      field("request_reason", "supportSessions.request.reason", ["justification"]),
      field("open_requests", "supportSessions.open.title", ["approve", "pending"]),
      field("closed_requests", "supportSessions.closed.title", ["audit", "history"]),
    ],
  },
  {
    host: "license:",
    fields: [
      field("installation_id", "about.installation_id", ["install id", "instance id"]),
      field("license_id", "about.license_id"),
      field("license_key", "about.license_key", ["enter license key", "update license", "renew"]),
      field("created_at", "about.create_at_lbl", ["issued"]),
      field("expires_at", "about.expires_at_lbl", ["expiry", "expire", "renewal"]),
      field("company", "about.company", ["customer"]),
      field("contact_name", "about.contact_name"),
      field("contact_email", "about.contact_email"),
      field("environment_type", "about.environment_type", ["production", "development"]),
      field("license_features", "about.features", ["entitlements", "plan"]),
      field("usage_information", "about.usage_information", ["ingestion limit", "gb per day"]),
    ],
  },
  {
    host: "nodes:",
    fields: [
      field("node_type", "nodes.nodetype", ["querier", "ingester", "compactor", "router"]),
      field("cpu_usage", "nodes.cpuusage", ["cpu", "load", "utilization"]),
      field("memory_usage", "nodes.memoryusage", ["memory", "ram", "utilization"]),
    ],
  },
  {
    host: "ingestionTokens:",
    fields: [
      field(
        "splunk_token",
        "ingestion.splunkTokenCreateLabel",
        ["splunk", "hec", "http event collector", "forwarder"],
        undefined,
        { action: "add" },
      ),
    ],
  },
  {
    host: "quota:",
    fields: [
      field("quota_org", "iam.quotaPage.selectOrganization", ["tenant"]),
      field("quota_tabs", "iam.quotaPage.apiLimits", [
        "role limits",
        "rate limit",
        "throttle",
        "requests",
      ]),
      field("quota_time_unit", "iam.quotaPage.perSecond", [
        "per minute",
        "per hour",
        "rate",
        "req/s",
      ]),
      field("edit_quota", "iam.quotaPage.editQuota", ["change limits", "edit limits"]),
    ],
  },
];

const key = (name: I18nKey) => (t: TranslateFn) => t(name);

/** One option row per field; each lists only while its section's host row does. */
export const FIELD_ROWS: OptionRow[] = FIELD_SECTIONS.flatMap((section) =>
  section.fields.map((spec): OptionRow => ({
    host: section.host,
    label: key(spec.label),
    query: { ...spec.extra, field: spec.slug },
    keywords: spec.keywords,
    intent: true,
    when: spec.when,
  })),
);
