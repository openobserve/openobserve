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

import { z } from "zod";

import type { SecretInputState } from "@/lib/forms/SecretInput/OSecretInput.types";
import type {
  BackendAuthMode,
  BackendProvider,
  CreateBackendRequest,
  SecretBackend,
  UpdateBackendRequest,
} from "@/services/secrets";
import { raw, type TranslateFn } from "@/types/i18n";

// The server's region check (design §9.3), so a typo is caught at the field.
export const AWS_REGION = /^[a-z0-9-]{1,32}$/;
// The server's role check, so a bad ARN is refused before any AWS call.
export const AWS_ROLE_ARN = /^arn:aws:iam::\d{12}:role\/(?!\/)(?:[\x21-\x7e]*\/)?[\w+=,.@-]+$/;
export const ROLE_ARN_EXAMPLE = "arn:aws:iam::123456789012:role/openobserve-secrets";

/** Config and credential keys per provider; the API wants exactly these (ENT `backends::PROVIDERS`). */
export const PROVIDER_KEYS: Record<BackendProvider, { config: string[]; credential: string[] }> = {
  aws: { config: ["region"], credential: ["access_key_id", "secret_access_key"] },
  gcp: { config: [], credential: ["service_account_key"] },
  azure: { config: ["cloud", "tenant_id", "client_id"], credential: ["client_secret"] },
};

// AWS keys never hold whitespace, so a pasted space or newline would only fail sign-in later.
const TRIMMED_CREDENTIAL_KEYS = new Set(["access_key_id", "secret_access_key"]);

export interface BackendFormContext {
  backend?: SecretBackend;
  /** One state for the whole credential: the API replaces every key of it together. */
  credentialState: () => SecretInputState;
}

export const makeBackendSchema = (t: TranslateFn, ctx: BackendFormContext) =>
  z
    .object({
      name: z.string(),
      provider: z.enum(["aws", "gcp", "azure"]),
      auth_mode: z.enum(["static", "mapped"]),
      region: z.string(),
      role_arn: z.string(),
      cloud: z.string(),
      tenant_id: z.string(),
      client_id: z.string(),
      access_key_id: z.string().nullable(),
      secret_access_key: z.string().nullable(),
      service_account_key: z.string().nullable(),
      client_secret: z.string().nullable(),
    })
    .superRefine((v, issue) => {
      const add = (path: string, message: string) =>
        issue.addIssue({ code: "custom", path: [path], message });
      if (!ctx.backend && !v.name.trim()) add("name", t("common.nameRequired"));
      if (isMapped(v)) {
        // Create sends no config, so a hidden leftover static region must not block it.
        if (ctx.backend) refineMapped(t, v, add);
        return;
      }
      const keys = PROVIDER_KEYS[v.provider];
      for (const key of keys.config) {
        const value = (v as Record<string, unknown>)[key];
        if (!String(value ?? "").trim()) add(key, t("common.required"));
      }
      if (v.provider === "aws" && v.region.trim() && !AWS_REGION.test(v.region.trim()))
        add("region", t("secrets.backends.drawer.regionInvalid"));
      if (ctx.credentialState() === "unchanged") return;
      const credential = pickCredential(v, keys.credential);
      for (const key of keys.credential) {
        if (!credential[key]) add(key, t("common.required"));
      }
    });

export type BackendForm = z.infer<ReturnType<typeof makeBackendSchema>>;

const isMapped = (v: Pick<BackendForm, "provider" | "auth_mode">) =>
  v.provider === "aws" && v.auth_mode === "mapped";

/** Region and role are optional until the role is attached, and a role needs a region. */
function refineMapped(
  t: TranslateFn,
  v: Pick<BackendForm, "region" | "role_arn">,
  add: (path: string, message: string) => void,
) {
  const region = v.region.trim();
  const role = v.role_arn.trim();
  if (region && !AWS_REGION.test(region)) add("region", t("secrets.backends.drawer.regionInvalid"));
  if (role && !AWS_ROLE_ARN.test(role))
    add(
      "role_arn",
      t("secrets.backends.drawer.roleArnInvalid", { example: raw(ROLE_ARN_EXAMPLE) }),
    );
  if (role && !region) add("region", t("secrets.backends.drawer.roleNeedsRegion"));
}

/** The config keys a mapped backend sends: only the ones it has. [pure] */
const mappedConfig = (v: BackendForm): Record<string, string> =>
  Object.fromEntries(
    (["region", "role_arn"] as const)
      .map((k) => [k, v[k].trim()] as const)
      .filter(([, value]) => value),
  );

export const backendDefaults = (backend?: SecretBackend): BackendForm => ({
  name: backend?.name ?? "",
  provider: backend?.provider ?? "aws",
  auth_mode: backend?.auth_mode ?? "static",
  region: backend?.config.region ?? "",
  role_arn: backend?.config.role_arn ?? "",
  cloud: backend?.config.cloud ?? "public",
  tenant_id: backend?.config.tenant_id ?? "",
  client_id: backend?.config.client_id ?? "",
  access_key_id: backend ? null : "",
  secret_access_key: backend ? null : "",
  service_account_key: backend ? null : "",
  client_secret: backend ? null : "",
});

const pick = (v: BackendForm, keys: string[]) =>
  Object.fromEntries(keys.map((k) => [k, String((v as Record<string, unknown>)[k] ?? "").trim()]));

const pickCredential = (v: BackendForm, keys: string[]) =>
  Object.fromEntries(
    keys.map((k) => {
      const value = String((v as Record<string, unknown>)[k] ?? "");
      return [k, TRIMMED_CREDENTIAL_KEYS.has(k) ? value.trim() : value];
    }),
  );

export const backendCreateBody = (v: BackendForm): CreateBackendRequest => {
  const authMode: BackendAuthMode = isMapped(v) ? "mapped" : "static";
  if (authMode === "mapped")
    return {
      name: v.name.trim(),
      provider: "aws",
      auth_mode: authMode,
      config: {},
      credential: {},
    };
  return {
    name: v.name.trim(),
    provider: v.provider,
    auth_mode: authMode,
    config: pick(v, PROVIDER_KEYS[v.provider].config),
    credential: pickCredential(v, PROVIDER_KEYS[v.provider].credential),
  };
};

/** The config when it changed and the whole credential when replaced; nothing else. [pure] */
export const backendUpdateBody = (
  backend: SecretBackend,
  v: BackendForm,
  credentialState: SecretInputState,
): UpdateBackendRequest => {
  if (backend.auth_mode === "mapped") {
    const config = mappedConfig(v);
    const changed = ["region", "role_arn"].some(
      (k) => (config[k] ?? "") !== (backend.config[k] ?? ""),
    );
    return changed ? { config } : {};
  }
  const keys = PROVIDER_KEYS[backend.provider];
  const body: UpdateBackendRequest = {};
  const config = pick(v, keys.config);
  if (keys.config.some((k) => config[k] !== (backend.config[k] ?? ""))) body.config = config;
  if (credentialState !== "unchanged") body.credential = pickCredential(v, keys.credential);
  return body;
};
