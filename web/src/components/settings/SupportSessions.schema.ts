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

type Translate = (_key: string) => string;

// The server checks the same bounds after trimming.
export const REASON_MIN = 10;
export const REASON_MAX = 500;
export const MAX_HOURS = 8;
export const HOUR_PRESETS = ["1", "2", "4", "8"] as const;
export const CUSTOM_HOURS = "custom";

export const makeSupportRequestSchema = (t: Translate) =>
  z.object({
    org: z.string().min(1, t("supportSessions.request.orgRequired")),
    reason: z.string().superRefine((value, ctx) => {
      const length = value.trim().length;
      if (length < REASON_MIN) {
        ctx.addIssue({ code: "custom", message: t("supportSessions.request.reasonShort") });
      } else if (length > REASON_MAX) {
        ctx.addIssue({ code: "custom", message: t("supportSessions.request.reasonLong") });
      }
    }),
  });

export type SupportRequestForm = z.infer<ReturnType<typeof makeSupportRequestSchema>>;

/** The whole hours picked, or null when the pick is not 1 to 8 whole hours. */
export function pickedHours(choice: string, custom: string): number | null {
  const text = choice === CUSTOM_HOURS ? custom.trim() : choice;
  if (!/^\d+$/.test(text)) return null;
  const hours = Number(text);
  return hours >= 1 && hours <= MAX_HOURS ? hours : null;
}

export const makeApproveSchema = (t: Translate) =>
  z.object({ choice: z.string(), custom: z.string() }).superRefine((value, ctx) => {
    if (pickedHours(value.choice, value.custom) === null) {
      const path = value.choice === CUSTOM_HOURS ? ["custom"] : ["choice"];
      ctx.addIssue({
        code: "custom",
        path,
        message: t("supportSessions.approveDialog.hoursInvalid"),
      });
    }
  });

export type ApproveForm = z.infer<ReturnType<typeof makeApproveSchema>>;
