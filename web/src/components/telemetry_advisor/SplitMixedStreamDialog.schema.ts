// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { z } from "zod";
import { raw, type TranslateFn } from "@/types/i18n";
import { normalizeStreamName, STREAM_NAME_PATTERN } from "./advisorSplitPipeline";

export type SplitStreamForm = {
  targetStream: string;
};

export function makeSplitStreamSchema(opts: {
  t: TranslateFn;
  sourceStream: () => string;
  nonTracesStreamType: (name: string) => string | null;
}) {
  const { t, sourceStream, nonTracesStreamType } = opts;
  return z
    .object({
      targetStream: z.string(),
    })
    .superRefine((values, ctx) => {
      const rawTarget = values.targetStream.trim();
      if (!rawTarget || !STREAM_NAME_PATTERN.test(rawTarget)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["targetStream"],
          message: t("telemetryAdvisor.split.targetInvalidError"),
        });
        return;
      }
      const target = normalizeStreamName(rawTarget);
      if (target.startsWith("_o2_")) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["targetStream"],
          message: t("telemetryAdvisor.split.targetReservedError"),
        });
        return;
      }
      if (target === normalizeStreamName(sourceStream())) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["targetStream"],
          message: t("telemetryAdvisor.split.targetSameError"),
        });
        return;
      }
      const collisionType = nonTracesStreamType(target);
      if (collisionType) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["targetStream"],
          message: t("telemetryAdvisor.split.targetNonTracesError", {
            target: raw(target),
            type: raw(collisionType),
          }),
        });
      }
    });
}
