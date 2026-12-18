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

import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { isOrgAdmin } from "@/utils/orgAdmin";
import type {
  AzureCloud,
  BackendProvider,
  SecretBackend,
  SecretErrorBody,
  SecretItem,
} from "@/services/secrets";

export const PROVIDERS: readonly BackendProvider[] = ["aws", "gcp", "azure"];
export const AZURE_CLOUDS: readonly AzureCloud[] = ["public", "usgov", "china"];

// Lifted from the server grammar `[A-Za-z_][A-Za-z0-9_]{0,127}` (design §6).
export const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

// Product names are the same in every language, so none of these enter the catalogue.
const SHORT: Record<BackendProvider, string> = { aws: "AWS", gcp: "GCP", azure: "Azure" };
const PRODUCT: Record<BackendProvider, string> = {
  aws: "AWS Secrets Manager",
  gcp: "GCP Secret Manager",
  azure: "Azure Key Vault",
};
const VENDOR: Record<BackendProvider, string> = { aws: "AWS", gcp: "Google", azure: "Azure" };

export const providerShort = (p: BackendProvider): I18nText => raw(SHORT[p] ?? p);
export const providerProduct = (p: BackendProvider): I18nText => raw(PRODUCT[p] ?? p);
export const providerVendor = (p: BackendProvider): I18nText => raw(VENDOR[p] ?? p);

export const cloudLabel = (t: TranslateFn, cloud: string): I18nText =>
  cloud === "usgov"
    ? t("secrets.backends.cloudUsgov")
    : cloud === "china"
      ? t("secrets.backends.cloudChina")
      : t("secrets.backends.cloudPublic");

/** Whether a mapped backend has the role and region it needs before it can read. */
export const roleAttached = (b: SecretBackend): boolean =>
  b.auth_mode !== "mapped" || (!!b.config.role_arn && !!b.config.region);

// Shown in the trust policy when the server could not read its own AWS identity.
const PRINCIPAL_PLACEHOLDER = "<openobserve-aws-principal-arn>";

/** The trust policy a mapped backend's role needs, as JSON the admin pastes into AWS. [pure] */
export const trustPolicy = (b: Pick<SecretBackend, "external_id" | "principal_arn">): string =>
  JSON.stringify(
    {
      Version: "2012-10-17",
      Statement: [
        {
          Effect: "Allow",
          Principal: { AWS: b.principal_arn || PRINCIPAL_PLACEHOLDER },
          Action: "sts:AssumeRole",
          Condition: { StringEquals: { "sts:ExternalId": b.external_id } },
        },
      ],
    },
    null,
    2,
  );

/** One line of a backend's non-secret settings, or `—` when it has none (GCP). */
export const backendConfiguration = (t: TranslateFn, b: SecretBackend): I18nText => {
  if (b.auth_mode === "mapped") {
    if (!roleAttached(b)) return t("secrets.backends.roleNotAttached");
    return t("secrets.backends.mappedConfig", {
      region: raw(b.config.region),
      role: raw(b.config.role_arn),
    });
  }
  if (b.provider === "aws") return raw(b.config.region || "—");
  if (b.provider === "azure")
    return t("secrets.backends.azureConfig", {
      cloud: cloudLabel(t, b.config.cloud),
      tenant: raw(b.config.tenant_id),
    });
  return raw("—");
};

/** `Local`, `{provider} · {backend}`, or `Cloud secret` when the backend list is not readable. */
export const sourceLabel = (
  t: TranslateFn,
  s: SecretItem,
  backends: SecretBackend[] | null,
): I18nText => {
  if (s.source === "local") return t("secrets.sourceLocal");
  const b = backends?.find((x) => x.id === s.backend_id);
  if (!b) return t("secrets.sourceCloud");
  return t("secrets.sourceCell", { provider: providerShort(b.provider), backend: raw(b.name) });
};

export const usedByCount = (s: SecretItem): number =>
  (s.used_by?.names?.length ?? 0) + (s.used_by?.others ?? 0);

/** Case-insensitive substring match over the shown text; a blank query matches every row. [pure] */
export const matchesSearch = (query: string, fields: readonly string[]): boolean => {
  const q = query.trim().toLowerCase();
  return !q || fields.some((f) => f.toLowerCase().includes(q));
};

// As the server pin parser: older rows carry `https://` and a trailing `/`; any other scheme,
// path, query or whitespace is refused, and the server owns the rest.
export const hostLooksValid = (host: string): boolean => {
  const h = /^https:\/\//i.test(host) ? host.slice(8).replace(/\/$/, "") : host;
  return h.length > 0 && !/[\s/?#@]/.test(h) && !h.includes("://");
};

interface Pin {
  name: string;
  wildcard: boolean;
  port: number;
}

// Mirrors the server's `PinPattern::parse`; null where the server refuses the entry.
const parsePin = (entry: string): Pin | null => {
  let authority = entry.trim();
  const scheme = authority.indexOf("://");
  if (scheme >= 0) {
    if (authority.slice(0, scheme).toLowerCase() !== "https") return null;
    authority = authority.slice(scheme + 3).replace(/\/$/, "");
  }
  let host = authority;
  let port = 443;
  const colon = authority.lastIndexOf(":");
  if (colon >= 0 && !authority.endsWith("]")) {
    const digits = authority.slice(colon + 1);
    port = Number(digits);
    if (!/^\d+$/.test(digits) || port < 1 || port > 65535) return null;
    host = authority.slice(0, colon);
  }
  const wildcard = host.startsWith("*.");
  const name = (wildcard ? host.slice(2) : host).toLowerCase().replace(/\.$/, "");
  if (!name || name.includes("*") || name.split(".").some((label) => !label)) return null;
  return { name, wildcard, port };
};

const pinCovers = (pin: Pin, other: Pin): boolean =>
  pin.port === other.port &&
  ((pin.name === other.name && pin.wildcard === other.wildcard) ||
    (pin.wildcard && other.name.endsWith(`.${pin.name}`)));

/** Entries of `next` that no entry of `before` covers, as the server's `adds_host` decides. [pure] */
export const uncoveredHosts = (before: readonly string[], next: readonly string[]): string[] => {
  const known = before.map(parsePin).filter((p): p is Pin => p !== null);
  return next.filter((entry) => {
    const pin = parsePin(entry);
    return pin !== null && !known.some((k) => pinCovers(k, pin));
  });
};

/** Whether some pin of `entries` admits `host:port`, as the server's pin match decides. [pure] */
export const hostAllowed = (entries: readonly string[], host: string, port: number): boolean => {
  const target: Pin = { name: host.toLowerCase().replace(/\.$/, ""), wildcard: false, port };
  return entries.map(parsePin).some((pin) => pin !== null && pinCovers(pin, target));
};

export interface StoreFailure {
  status: number;
  code: string;
  message: string;
  usedBy?: SecretErrorBody["used_by"];
}

export const storeFailure = (err: unknown): StoreFailure => {
  const response = (err as { response?: { status?: number; data?: unknown } })?.response;
  const data = response?.data;
  const body = data && typeof data === "object" ? (data as Partial<SecretErrorBody>) : undefined;
  return {
    status: response?.status ?? 0,
    code: body?.code ?? "",
    message: typeof data === "string" ? data : (body?.message ?? ""),
    usedBy: body?.used_by,
  };
};

export const isStoreDisabled = (err: unknown): boolean => {
  const f = storeFailure(err);
  return f.status === 403 && f.code === "store_disabled";
};

export const isForbidden = (err: unknown): boolean => {
  const f = storeFailure(err);
  return f.status === 403 && f.code !== "store_disabled";
};

/** Built-in non-admin roles never create secrets; a custom role that may is not visible to the client. */
export const mayCreateSecrets = (state: {
  zoConfig?: { rbac_enabled?: boolean } | null;
}): boolean => state?.zoConfig?.rbac_enabled === false || isOrgAdmin(state);

export interface ProviderRefusal {
  lead: I18nText;
  detail?: I18nText;
}

/** The store code for a role that admits a wrong ExternalId or none. */
export const TRUST_POLICY_MISSING_EXTERNAL_ID = "trust_policy_missing_external_id";

/** Copy for a provider failure class (`denied`, `missing`, …); provider bodies are never shown. */
export const providerRefusal = (
  t: TranslateFn,
  provider: BackendProvider,
  failureClass: string,
  authMode: SecretBackend["auth_mode"] = "static",
): ProviderRefusal => {
  const vendor = providerVendor(provider);
  switch (failureClass) {
    case "denied":
      return {
        lead: t("secrets.backends.fetch.denied", { provider: vendor }),
        detail: t("secrets.backends.fetch.deniedDetail", {
          credential:
            authMode === "mapped"
              ? t("secrets.backends.credentialNoun.awsRole")
              : t(`secrets.backends.credentialNoun.${provider}`),
        }),
      };
    case TRUST_POLICY_MISSING_EXTERNAL_ID:
      return {
        lead: t("secrets.backends.fetch.trustPolicyMissingExternalId"),
        detail: t("secrets.backends.fetch.trustPolicyMissingExternalIdDetail", {
          condition: raw("sts:ExternalId"),
        }),
      };
    case "missing":
      return { lead: t("secrets.backends.fetch.missing", { provider: vendor }) };
    case "throttled":
      return {
        lead: t("secrets.backends.fetch.throttled", { provider: vendor }),
        detail: t("secrets.backends.fetch.throttledDetail"),
      };
    case "unavailable":
      return {
        lead: t("secrets.backends.fetch.unavailable", { provider: vendor }),
        detail: t("secrets.backends.fetch.unavailableDetail"),
      };
    default:
      return { lead: t("secrets.backends.fetch.failed", { provider: vendor }) };
  }
};

/** The failure class of a `fetch_failed:{class}` code, else null. */
export const fetchFailureClass = (code: string): string | null =>
  code.startsWith("fetch_failed:") ? code.slice("fetch_failed:".length) : null;
