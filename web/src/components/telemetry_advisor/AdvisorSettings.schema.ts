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

/** The only values the server accepts. */
export const FREQUENCY_MINUTES = [360, 720, 1440, 10_080] as const;
export const WINDOW_DAYS = [7, 30, 60, 90] as const;

export type AdvisorSettingsForm = {
  enabled: boolean;
  frequency_minutes: number;
  window_days: number;
};

export const advisorSettingsSchema = z.object({
  enabled: z.boolean(),
  frequency_minutes: z.coerce
    .number()
    .refine((v) => (FREQUENCY_MINUTES as readonly number[]).includes(v)),
  window_days: z.coerce.number().refine((v) => (WINDOW_DAYS as readonly number[]).includes(v)),
});

/** Only the fields that differ, since the server applies a partial update. */
export function changedSettings(base: AdvisorSettingsForm, next: AdvisorSettingsForm) {
  const patch: Partial<AdvisorSettingsForm> = {};
  if (next.enabled !== base.enabled) patch.enabled = next.enabled;
  if (Number(next.frequency_minutes) !== base.frequency_minutes) {
    patch.frequency_minutes = Number(next.frequency_minutes);
  }
  if (Number(next.window_days) !== base.window_days) patch.window_days = Number(next.window_days);
  return patch;
}
