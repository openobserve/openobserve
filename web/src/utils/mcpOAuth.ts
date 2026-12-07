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

import type { OTableColumnDef } from "@/lib/core/Table/OTable.types";
import type { I18nKey, I18nText, TranslateFn } from "@/types/i18n";
import type {
  McpClientView,
  McpConsentView,
  McpGrantRow,
  McpPolicySwitch,
  McpRegionNote,
} from "@/types/mcpOAuth";

/** A refused or failed consent request: its copy, and whether reading it again can help. */
export interface McpOAuthFailure {
  key: I18nKey;
  retry: boolean;
  /** The plural count of a copy that names one, such as the minutes to wait. */
  count?: number;
  /** The account itself is refused, so signing in as another one is the way forward. */
  switchAccount?: boolean;
}

/** One app's connections in the admin list, in the order the API returned them. */
export interface McpAppGroup {
  key: string;
  verified: boolean;
  domain: string;
  name: string;
  rows: McpGrantRow[];
}

/** An admin table row: a connection, or the "Show N more" line of a long group. */
export type McpAdminRow =
  | { kind: "grant"; id: string; group: string; grant: McpGrantRow }
  | { kind: "more"; id: string; group: string; hidden: number };

/** Another region as the note shows it; `href` is null when its address can't be linked. */
export interface McpRegionLink {
  name: string;
  href: string | null;
}

/** A piece of the inline list: a region or a list separator. */
export type McpRegionPart =
  ({ kind: "region" } & McpRegionLink) | { kind: "separator"; text: string };

/** Which Connected apps page an other-region link opens: the person's own or the org admin tab. */
export type McpRegionPage = "mine" | "admin";

/** Few other regions are listed inline; more are counted and listed in a popover. */
export type McpRegionNoteParts =
  | { kind: "inline"; region: string; parts: McpRegionPart[] }
  | { kind: "summary"; region: string; regions: McpRegionLink[] };

const REFUSAL_REASON: Record<string, I18nKey> = {
  local: "mcpOAuth.error.notAllowedLocal",
  web: "mcpOAuth.error.notAllowedWeb",
  blocked: "mcpOAuth.error.notAllowedBlocked",
  no_mcp_access: "mcpOAuth.error.noMcpAccess",
  access_changed: "mcpOAuth.error.accessChanged",
  account_not_allowed: "mcpOAuth.error.accountNotAllowed",
};

// `/oauth/requests` answers 403 with the refusal itself as the code; the error page says `not_allowed`.
const REFUSAL_CODES = new Set([
  "not_allowed",
  "app_not_allowed",
  "no_mcp_access",
  "not_member",
  "mcp_disabled",
  "account_not_allowed",
  "grant_gone",
  "access_changed",
]);

const CODE: Record<string, I18nKey> = {
  client: "mcpOAuth.error.client",
  redirect: "mcpOAuth.error.redirect",
  request: "mcpOAuth.error.request",
  invalid_request: "mcpOAuth.error.request",
  invalid_scope: "mcpOAuth.error.request",
  invalid_target: "mcpOAuth.error.request",
  unsupported_response_type: "mcpOAuth.error.request",
  expired: "mcpOAuth.error.expired",
  session: "mcpOAuth.error.session",
  https_required: "mcpOAuth.error.httpsRequired",
  metadata_document: "mcpOAuth.error.unreadable",
  temporarily_unavailable: "mcpOAuth.error.unavailable",
};

const RETRY_STATUS = new Set([429, 503]);

export const POLICY_SWITCHES: readonly McpPolicySwitch[] = ["mcp", "local_apps", "web_apps"];

export const POLICY_COPY: Record<
  McpPolicySwitch,
  { label: I18nKey; off: I18nKey; isOff: I18nKey }
> = {
  mcp: {
    label: "mcpOAuth.policy.mcpAccess",
    off: "mcpOAuth.policy.mcpAccessOff",
    isOff: "mcpOAuth.policy.mcpAccessIsOff",
  },
  local_apps: {
    label: "mcpOAuth.policy.localApps",
    off: "mcpOAuth.policy.localAppsOff",
    isOff: "mcpOAuth.policy.localAppsIsOff",
  },
  web_apps: {
    label: "mcpOAuth.policy.webApps",
    off: "mcpOAuth.policy.webAppsOff",
    isOff: "mcpOAuth.policy.webAppsIsOff",
  },
};

/** Groups over this many rows show only the first `GROUP_PREVIEW` until expanded. */
export const GROUP_COLLAPSE_OVER = 10;
export const GROUP_PREVIEW = 5;

export const REGION_INLINE_MAX = 3;

const GRANT_ORDER: Record<string, (a: McpGrantRow, b: McpGrantRow) => number> = {
  person: (a, b) => (a.name || a.email).localeCompare(b.name || b.email),
  consented_at: (a, b) => a.consented_at - b.consented_at,
  last_used_at: (a, b) => a.last_used_at - b.last_used_at,
};

/** Whole minutes over 0; anything else reads as 1, since only a hand-edited link lacks them. */
const waitMinutes = (minutes: unknown): number => {
  const n = typeof minutes === "string" && /^\d+$/.test(minutes) ? Number(minutes) : minutes;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 1;
};

/** The copy for an error-page code and reason, or for a failed `/oauth/requests` read. */
export const mcpOAuthFailure = (
  code?: string | null,
  reason?: string | null,
  status?: number,
  minutes?: unknown,
): McpOAuthFailure => {
  if (status === 429) return { key: "mcpOAuth.error.tooMany", retry: true };
  if (status === 503) return { key: "mcpOAuth.error.unavailable", retry: true };
  if (status === 422) return { key: "mcpOAuth.error.unreadable", retry: false };
  if (code && REFUSAL_CODES.has(code)) {
    const why = reason || code;
    if (why === "access_changed") {
      return { key: REFUSAL_REASON[why], retry: false, count: waitMinutes(minutes) };
    }
    if (why === "account_not_allowed") {
      return { key: REFUSAL_REASON[why], retry: false, switchAccount: true };
    }
    return { key: REFUSAL_REASON[why] ?? "mcpOAuth.error.notAllowed", retry: false };
  }
  const key = (code && CODE[code]) || "mcpOAuth.error.unknown";
  return { key, retry: !!status && RETRY_STATUS.has(status) };
};

export const failureText = (t: TranslateFn, failure: McpOAuthFailure): I18nText =>
  failure.count === undefined
    ? t(failure.key)
    : t(failure.key, { count: failure.count }, failure.count);

/** A request that never got an answer (offline, connection reset) is worth reading again. */
export const unreachableFailure = (): McpOAuthFailure => ({
  key: "mcpOAuth.error.unavailable",
  retry: true,
});

/** The selected org's name, or "this organization" until a reload has loaded it; never its id. */
export const selectedOrgName = (
  t: TranslateFn,
  state: {
    selectedOrganization?: { identifier?: string; label?: string };
    organizations?: { identifier: string; name: string }[];
  },
): string => {
  const selected = state.selectedOrganization;
  return (
    selected?.label ||
    state.organizations?.find((o) => o.identifier === selected?.identifier)?.name ||
    t("mcpOAuth.thisOrganization")
  );
};

/** The domain in ASCII (punycode), so a look-alike Unicode name cannot pass for another. */
export const asciiDomain = (domain: string): string => {
  try {
    return new URL(`https://${domain}`).hostname;
  } catch {
    return domain;
  }
};

/** The app's heading: its domain for a metadata-document client, never a "verified" badge. */
export const appTitle = (
  client: Pick<McpClientView, "label" | "domain">,
): { key: I18nKey } | { text: string } =>
  client.label === "domain_verified"
    ? { text: asciiDomain(client.domain) }
    : { key: "mcpOAuth.app.unverifiedLocal" };

/** Names the verified domain, because an app picks its own name. */
export const hostedWarningText = (
  t: TranslateFn,
  view: Pick<McpConsentView, "client" | "redirect">,
): I18nText => {
  const host = asciiDomain(view.redirect.host);
  const domain = view.client.domain ? asciiDomain(view.client.domain) : host;
  return host === domain
    ? t("mcpOAuth.consent.hostedWarning", { domain })
    : t("mcpOAuth.consent.hostedWarningOtherHost", { domain, host });
};

/** The access and why, when there is nothing to choose: a read-only role, or an admin's limit. */
export const fixedAccess = (
  t: TranslateFn,
  view: Pick<McpConsentView, "role_read_only" | "admin_read_only">,
): { label: I18nText; reason?: I18nText } | null => {
  if (view.role_read_only) return { label: t("mcpOAuth.consent.accessRoleReadOnly") };
  if (!view.admin_read_only) return null;
  return {
    label: t("mcpOAuth.consent.accessReadLabel"),
    reason: t("mcpOAuth.consent.accessAdminReadOnly"),
  };
};

export const groupKey = (row: Pick<McpGrantRow, "label" | "client_domain" | "client_name">) =>
  row.label === "domain_verified"
    ? `domain:${asciiDomain(row.client_domain)}`
    : `name:${row.client_name}`;

/** The columns both Connected apps tables share; a phone has room for one of them beside the app. */
export const grantColumns = <T>(t: TranslateFn, accessFirst = false): OTableColumnDef<T>[] => {
  const type = { id: "type", header: t("mcpOAuth.columns.type"), size: 128, minSize: 110 };
  const access = { id: "access", header: t("mcpOAuth.columns.access"), size: 108, minSize: 100 };
  const connected = {
    id: "consented_at",
    header: t("mcpOAuth.columns.connected"),
    sortable: true,
    size: 150,
    minSize: 130,
  };
  const lastUsed = {
    id: "last_used_at",
    header: t("mcpOAuth.columns.lastUsed"),
    sortable: true,
    size: 100,
    minSize: 96,
  };
  const first = accessFirst ? [access, type] : [type, access];
  return [...first, connected, lastUsed].map((column) => ({ resizable: true, ...column }));
};

/** Metadata-document apps group by domain, open-registration apps by the name they gave. */
export const groupRowsByApp = (rows: readonly McpGrantRow[]): McpAppGroup[] => {
  const groups = new Map<string, McpAppGroup>();
  for (const row of rows) {
    const key = groupKey(row);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        verified: row.label === "domain_verified",
        domain: asciiDomain(row.client_domain),
        name: row.client_name,
        rows: [],
      };
      groups.set(key, group);
    }
    group.rows.push(row);
  }
  return [...groups.values()];
};

/** Table rows for the groups, each sorted on its own: a long one shows its first rows and "Show N more". */
export const adminRows = (
  groups: readonly McpAppGroup[],
  expanded: ReadonlySet<string>,
  sortBy = "",
  sortOrder: "asc" | "desc" = "asc",
): McpAdminRow[] =>
  groups.flatMap((group) => {
    const compare = GRANT_ORDER[sortBy];
    const ordered = compare
      ? [...group.rows].sort((a, b) => (sortOrder === "desc" ? compare(b, a) : compare(a, b)))
      : group.rows;
    const collapsed = group.rows.length > GROUP_COLLAPSE_OVER && !expanded.has(group.key);
    const shown = collapsed ? ordered.slice(0, GROUP_PREVIEW) : ordered;
    const rows: McpAdminRow[] = shown.map((grant) => ({
      kind: "grant",
      id: `${grant.user_id}/${grant.id}`,
      group: group.key,
      grant,
    }));
    if (collapsed) {
      rows.push({
        kind: "more",
        id: `more:${group.key}`,
        group: group.key,
        hidden: group.rows.length - GROUP_PREVIEW,
      });
    }
    return rows;
  });

/** The other region's Connected apps page in the same org; null unless its address is absolute http(s). */
export const regionHref = (
  webUrl: string | null,
  org: string,
  page: McpRegionPage,
): string | null => {
  if (!webUrl) return null;
  try {
    const { protocol } = new URL(webUrl);
    if (protocol !== "http:" && protocol !== "https:") return null;
  } catch {
    return null;
  }
  const base = webUrl.replace(/\/+$/, "");
  const id = encodeURIComponent(org);
  return page === "admin"
    ? `${base}/web/iam/mcpServer?org_identifier=${id}&tab=connected`
    : `${base}/web/connected-apps?org_identifier=${id}`;
};

/** The region note for a grant page, or null when there is no other region to point to. */
export const regionNoteParts = (
  region: McpRegionNote | null | undefined,
  org: string,
  locale: string,
  page: McpRegionPage,
): McpRegionNoteParts | null => {
  if (!region?.others.length) return null;
  const regions = region.others.map((other): McpRegionLink => ({
    name: other.name,
    href: regionHref(other.web_url, org, page),
  }));
  if (regions.length > REGION_INLINE_MAX) return { kind: "summary", region: region.name, regions };
  const list = new Intl.ListFormat(locale, { type: "conjunction" });
  let next = 0;
  const parts = list
    .formatToParts(regions.map((other) => other.name))
    .map((part): McpRegionPart =>
      part.type === "literal"
        ? { kind: "separator", text: part.value }
        : { kind: "region", ...regions[next++] },
    );
  return { kind: "inline", region: region.name, parts };
};

/** The consent URL's query as the strings `/oauth/requests` reads; repeated keys keep the first. */
export const requestBody = (
  query: Record<string, unknown>,
  org?: string,
): Record<string, string> => {
  const body: Record<string, string> = {};
  for (const [name, value] of Object.entries(query)) {
    const first = Array.isArray(value) ? value[0] : value;
    if (typeof first === "string") body[name] = first;
  }
  if (org) body.org = org;
  return body;
};

/** True when another site shows this page in a frame, where a click on Allow could be tricked. */
export const isFramed = (): boolean => {
  try {
    return window.top !== window.self;
  } catch {
    return true;
  }
};
