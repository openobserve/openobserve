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

import type { TranslateFn } from "@/types/i18n";
import { MIN_VALUE_LENGTH } from "@/views/Secrets/SecretDrawer.schema";
import { SECRET_NAME } from "@/views/Secrets/secretStore";

/** A secret made from a form field in the picker. */
export const makeQuickSecretSchema = (t: TranslateFn) =>
  z
    .object({
      name: z.string(),
      description: z.string(),
      value: z.string(),
    })
    .superRefine((v, issue) => {
      const add = (path: string, message: string) =>
        issue.addIssue({ code: "custom", path: [path], message });
      const name = v.name.trim();
      if (!name) add("name", t("common.nameRequired"));
      else if (!SECRET_NAME.test(name)) add("name", t("secrets.errors.nameInvalid"));
      if (!v.value) add("value", t("common.required"));
      else if (v.value.length < MIN_VALUE_LENGTH) add("value", t("secrets.errors.valueTooShort"));
    });

export type QuickSecretForm = z.infer<ReturnType<typeof makeQuickSecretSchema>>;

/** A name the server accepts, upper-cased as it stores it, derived from the field it is made for. [pure] */
export const suggestSecretName = (...parts: string[]): string => {
  const name = parts
    .join("_")
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_")
    .slice(0, 120);
  return /^[A-Z_]/.test(name) ? name : `S_${name}`;
};
