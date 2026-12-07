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
  BackendProvider,
  CreateBackendRequest,
  SecretBackend,
  UpdateBackendRequest,
} from "@/services/secrets";
import type { TranslateFn } from "@/types/i18n";

// The server's region check (design §9.3), so a typo is caught at the field.
export const AWS_REGION = /^[a-z0-9-]{1,32}$/;

/** Config and credential keys per provider; the API wants exactly these (ENT `backends::PROVIDERS`). */
export const PROVIDER_KEYS: Record<BackendProvider, { config: string[]; credential: string[] }> = {
  aws: { config: ["region"], credential: ["access_key_id", "secret_access_key"] },
  gcp: { config: [], credential: ["service_account_key"] },
  azure: { config: ["cloud", "tenant_id", "client_id"], credential: ["client_secret"] },
};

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
      region: z.string(),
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
      const keys = PROVIDER_KEYS[v.provider];
      for (const key of keys.config) {
        const value = (v as Record<string, unknown>)[key];
        if (!String(value ?? "").trim()) add(key, t("common.required"));
      }
      if (v.provider === "aws" && v.region.trim() && !AWS_REGION.test(v.region.trim()))
        add("region", t("secrets.backends.drawer.regionInvalid"));
      if (ctx.credentialState() === "unchanged") return;
      for (const key of keys.credential) {
        if (!(v as Record<string, unknown>)[key]) add(key, t("common.required"));
      }
    });

export type BackendForm = z.infer<ReturnType<typeof makeBackendSchema>>;

export const backendDefaults = (backend?: SecretBackend): BackendForm => ({
  name: backend?.name ?? "",
  provider: backend?.provider ?? "aws",
  region: backend?.config.region ?? "",
  cloud: backend?.config.cloud ?? "public",
  tenant_id: backend?.config.tenant_id ?? "",
  client_id: backend?.config.client_id ?? "",
  access_key_id: backend ? null : "",
  secret_access_key: backend ? null : "",
  service_account_key: backend ? null : "",
  client_secret: backend ? null : "",
});

const pick = (v: BackendForm, keys: string[], trim: boolean) =>
  Object.fromEntries(
    keys.map((k) => {
      const value = String((v as Record<string, unknown>)[k] ?? "");
      return [k, trim ? value.trim() : value];
    }),
  );

export const backendCreateBody = (v: BackendForm): CreateBackendRequest => ({
  name: v.name.trim(),
  provider: v.provider,
  auth_mode: "static",
  config: pick(v, PROVIDER_KEYS[v.provider].config, true),
  credential: pick(v, PROVIDER_KEYS[v.provider].credential, false),
});

/** The config when it changed and the whole credential when replaced; nothing else. [pure] */
export const backendUpdateBody = (
  backend: SecretBackend,
  v: BackendForm,
  credentialState: SecretInputState,
): UpdateBackendRequest => {
  const keys = PROVIDER_KEYS[backend.provider];
  const body: UpdateBackendRequest = {};
  const config = pick(v, keys.config, true);
  if (keys.config.some((k) => config[k] !== (backend.config[k] ?? ""))) body.config = config;
  if (credentialState !== "unchanged") body.credential = pick(v, keys.credential, false);
  return body;
};
