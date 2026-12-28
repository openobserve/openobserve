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

/** A secret name as the server stores and matches it: ASCII letters upper-cased. [pure] */
export const foldSecretName = (name: string): string =>
  name.replace(/[a-z]+/g, (s) => s.toUpperCase());

// Product names are the same in every language, so none of these enter the catalogue.
const SHORT: Record<BackendProvider, string> = { aws: "AWS", gcp: "GCP", azure: "Azure" };
const PRODUCT: Record<BackendProvider, string> = {
  aws: "AWS Secrets Manager",
  gcp: "GCP Secret Manager",
  azure: "Azure Key Vault",
};
const VENDOR: Record<BackendProvider, string> = { aws: "AWS", gcp: "Google", azure: "Azure" };

// The product name is not translated, the same way the provider names above are not.
export const STORED_IN_OPENOBSERVE: I18nText = raw("OpenObserve");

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

/** `OpenObserve`, `{provider} · {backend}`, or `External vault` when the backend list is not readable. */
export const sourceLabel = (
  t: TranslateFn,
  s: SecretItem,
  backends: SecretBackend[] | null,
): I18nText => {
  if (s.source === "local") return STORED_IN_OPENOBSERVE;
  const b = backends?.find((x) => x.id === s.backend_id);
  if (!b) return t("secrets.sourceExternal");
  return t("secrets.sourceCell", { provider: providerShort(b.provider), backend: raw(b.name) });
};

export const usedByCount = (s: SecretItem): number =>
  (s.used_by?.names?.length ?? 0) + (s.used_by?.others ?? 0);

/** Case-insensitive substring match over the shown text; a blank query matches every row. [pure] */
export const matchesSearch = (query: string, fields: readonly string[]): boolean => {
  const q = query.trim().toLowerCase();
  return !q || fields.some((f) => f.toLowerCase().includes(q));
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
