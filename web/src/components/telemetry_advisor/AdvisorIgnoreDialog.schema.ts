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

/** The server refuses a reason past this many characters. */
export const REASON_MAX_CHARS = 1000;

export type IgnoreForm = {
  reason: string;
};

export const makeIgnoreSchema = (t: TranslateFn) =>
  z.object({
    reason: z.string().max(REASON_MAX_CHARS, t("telemetryAdvisor.ignore.reasonTooLong")),
  });
