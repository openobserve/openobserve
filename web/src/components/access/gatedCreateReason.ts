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

import type { I18nKey, I18nText, TranslateFn } from "@/types/i18n";

/** A name from `accessBoundary.resourcesInline`, for mid-sentence use. */
export type InlineResource = I18nKey extends infer K
  ? K extends `accessBoundary.resourcesInline.${infer N}`
    ? N
    : never
  : never;

/** What a create action says when the list it depends on was refused: what is blocked, which read is missing, who to ask. */
export function gatedCreateReason(
  t: TranslateFn,
  resource: InlineResource,
  readResource: InlineResource = resource,
): I18nText {
  return t("accessBoundary.denied.gatedAction", {
    action: t("accessBoundary.denied.create", {
      resource: t(`accessBoundary.resourcesInline.${resource}`),
    }),
    reason: t("accessBoundary.denied.missing", {
      permission: t("iam.list"),
      resource: t(`accessBoundary.resourcesInline.${readResource}`),
    }),
    askAdmin: t("accessBoundary.denied.askAdmin"),
  });
}
