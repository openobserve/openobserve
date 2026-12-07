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
import type { SecretItem, SecretSource, UpdateSecretRequest } from "@/services/secrets";
import type { TranslateFn } from "@/types/i18n";
import { SECRET_NAME, hostLooksValid } from "./secretStore";

export const MIN_VALUE_LENGTH = 4;

export interface SecretFormContext {
  /** The secret being edited; absent on create. */
  secret?: SecretItem;
  /** Read at validation time, since Replace and Keep flip it while the form is open. */
  valueState: () => SecretInputState;
  /** Whether the caller may change a pointer's target and hosts (design §7.4). */
  backendManage: boolean;
}

/** Hosts in `next` that `before` did not allow; adding one to a local secret needs the value again. [pure] */
export const addedHosts = (before: readonly string[], next: readonly string[]): string[] => {
  const known = new Set(before.map((h) => h.trim().toLowerCase()));
  return next.filter((h) => !known.has(h.trim().toLowerCase()));
};

export const makeSecretSchema = (t: TranslateFn, ctx: SecretFormContext) =>
  z
    .object({
      name: z.string(),
      description: z.string(),
      source: z.enum(["local", "pointer"]),
      value: z.string().nullable(),
      backend_id: z.string(),
      locator: z.string(),
      version: z.string(),
      json_key: z.string(),
      allowed_hosts: z.array(z.string()),
    })
    .superRefine((v, issue) => {
      const add = (path: string, message: string) =>
        issue.addIssue({ code: "custom", path: [path], message });
      const creating = !ctx.secret;
      if (creating) {
        const name = v.name.trim();
        if (!name) add("name", t("common.nameRequired"));
        else if (!SECRET_NAME.test(name)) add("name", t("secrets.errors.nameInvalid"));
      }

      const pointerLocked = v.source === "pointer" && !ctx.backendManage;
      if (v.source === "local") {
        const value = v.value ?? "";
        const asked = creating || ctx.valueState() !== "unchanged";
        const hostAdded =
          !creating && addedHosts(ctx.secret!.allowed_hosts, v.allowed_hosts).length;
        if (hostAdded && !value) add("value", t("secrets.errors.valueRequired"));
        else if (creating && !value) add("value", t("common.required"));
        else if (asked && value && value.length < MIN_VALUE_LENGTH)
          add("value", t("secrets.errors.valueTooShort"));
      } else if (!pointerLocked) {
        if (creating && !v.backend_id) add("backend_id", t("secrets.errors.backendRequired"));
        if (!v.locator.trim()) add("locator", t("common.required"));
      }

      if (!pointerLocked) {
        if (!v.allowed_hosts.length) add("allowed_hosts", t("secrets.errors.hostsRequired"));
        else if (!v.allowed_hosts.every((h) => hostLooksValid(h.trim())))
          add("allowed_hosts", t("secrets.errors.hostNotAllowed"));
      }
    });

export type SecretForm = z.infer<ReturnType<typeof makeSecretSchema>>;

export const secretDefaults = (
  secret?: SecretItem,
  source: SecretSource = "local",
): SecretForm => ({
  name: secret?.name ?? "",
  description: secret?.description ?? "",
  source: secret?.source ?? source,
  value: secret ? null : "",
  backend_id: secret?.backend_id ?? "",
  locator: secret?.locator ?? "",
  version: secret?.version ?? "",
  json_key: secret?.json_key ?? "",
  allowed_hosts: [...(secret?.allowed_hosts ?? [])],
});

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/** Only the keys that changed; name, source and backend are immutable and never sent. [pure] */
export const secretUpdateBody = (
  secret: SecretItem,
  v: SecretForm,
  backendManage: boolean,
): UpdateSecretRequest => {
  const body: UpdateSecretRequest = {};
  if (v.description.trim() !== secret.description) body.description = v.description.trim();
  const pointerLocked = secret.source === "pointer" && !backendManage;
  if (pointerLocked) return body;
  const hosts = v.allowed_hosts.map((h) => h.trim()).filter(Boolean);
  if (!sameList(hosts, secret.allowed_hosts)) body.allowed_hosts = hosts;
  if (secret.source === "local") {
    if (v.value) body.value = v.value;
    return body;
  }
  if (v.locator.trim() !== secret.locator) body.locator = v.locator.trim();
  if (v.version.trim() !== secret.version) body.version = v.version.trim();
  if (v.json_key.trim() !== secret.json_key) body.json_key = v.json_key.trim();
  return body;
};
