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

// Validation for the cadence and silence-settings dialogs, within the bounds the server enforces.

import { z } from "zod";
import {
  MAX_GAP_MINUTES,
  MAX_SETTLE_MINUTES,
  MIN_GAP_MINUTES,
  MIN_SETTLE_MINUTES,
  validGap,
} from "@/utils/security/silence";

type Translate = (key: string, named?: Record<string, unknown>) => string;

export const CADENCE_LEARNED = "learned";
export const CADENCE_OVERRIDE = "override";

export const makeCadenceSchema = (t: Translate) =>
  z
    .object({
      mode: z.enum([CADENCE_LEARNED, CADENCE_OVERRIDE]),
      minutes: z.union([z.string(), z.number()]),
    })
    .refine((v) => v.mode === CADENCE_LEARNED || validGap(Number(v.minutes)), {
      path: ["minutes"],
      message: t("siem.sources.silence.range", { min: MIN_GAP_MINUTES, max: MAX_GAP_MINUTES }),
    });

export type CadenceValues = { mode: string; minutes: number | string };

/** The request value: null learns, whole minutes override. */
export function cadenceMinutes(v: CadenceValues): number | null {
  return v.mode === CADENCE_OVERRIDE ? Number(v.minutes) : null;
}

export const makeSilenceSettingsSchema = (t: Translate) =>
  z.object({
    enabled: z.boolean(),
    destinations: z.array(z.string()),
    settle_minutes: z.preprocess(
      (v) => (v === "" || v === null ? undefined : v),
      z.coerce
        .number({ message: t("siem.sources.silence.settleRange") })
        .int(t("siem.sources.silence.settleRange"))
        .min(MIN_SETTLE_MINUTES, t("siem.sources.silence.settleRange"))
        .max(MAX_SETTLE_MINUTES, t("siem.sources.silence.settleRange")),
    ),
  });

export type SilenceSettingsValues = {
  enabled: boolean;
  destinations: string[];
  settle_minutes: number | string;
};
