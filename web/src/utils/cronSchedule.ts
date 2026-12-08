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

import CronExpressionParser from "cron-parser";
import { type TranslateFn } from "@/types/i18n";

// Apart from queryUtils, which the entry imports, so the cron parser loads only with the forms that use it.

export function getCronIntervalDifferenceInSeconds(cronExpression: string) {
  try {
    // `utc` is a cron-parser v4 option; v5 types only accept `tz` — cast keeps runtime unchanged
    const interval = CronExpressionParser.parse(cronExpression, {
      currentDate: new Date(),
      utc: true,
    } as Parameters<typeof CronExpressionParser.parse>[1]);

    const firstExecution = interval.next();
    const secondExecution = interval.next();

    return (secondExecution.getTime() - firstExecution.getTime()) / 1000;
  } catch (err) {
    throw new Error("Invalid cron expression");
  }
}

export const getCronIntervalInMinutes = (cronExpression: string): number => {
  try {
    // `utc` is a cron-parser v4 option; v5 types only accept `tz` — cast keeps runtime unchanged
    const interval = CronExpressionParser.parse(cronExpression, {
      currentDate: new Date(),
      utc: true,
    } as Parameters<typeof CronExpressionParser.parse>[1]);

    const first = interval.next();
    const second = interval.next();

    const diffMs = second.getTime() - first.getTime();
    const diffMinutes = diffMs / (1000 * 60);

    return diffMinutes;
  } catch (err) {
    throw new Error("Invalid cron expression");
  }
};

export const describeCron = (t: TranslateFn, cronExpression: string, timezone?: string): string => {
  if (!cronExpression || !cronExpression.trim()) return "";
  try {
    const parts = cronExpression.trim().split(/\s+/);
    if (parts.length !== 6) return t("common.invalidCronSixFields");

    const [sec, min, hour, dom, month, dow] = parts;
    const tz = timezone || "UTC";
    const tzLabel = tz.replace(/_/g, " ");

    const isEvery = (f: string) => f === "*";
    const getStep = (f: string) => {
      const m = f.match(/^\*\/(\d+)$/);
      return m ? parseInt(m[1]) : null;
    };
    const getFixed = (f: string) => {
      const m = f.match(/^(\d+)$/);
      return m ? parseInt(m[1]) : null;
    };

    const minStep = getStep(min);
    const hourStep = getStep(hour);
    const fixedMin = getFixed(min);
    const fixedHour = getFixed(hour);
    const fixedSec = getFixed(sec);

    if (
      fixedSec === 0 &&
      minStep &&
      isEvery(hour) &&
      isEvery(dom) &&
      isEvery(month) &&
      isEvery(dow)
    ) {
      return t("common.cronEveryNMinutes", { count: minStep }, minStep);
    }

    if (
      fixedSec === 0 &&
      fixedMin === 0 &&
      hourStep &&
      isEvery(dom) &&
      isEvery(month) &&
      isEvery(dow)
    ) {
      return t("common.cronEveryNHours", { count: hourStep }, hourStep);
    }

    if (
      fixedSec === 0 &&
      fixedMin !== null &&
      fixedHour !== null &&
      isEvery(dom) &&
      isEvery(month) &&
      isEvery(dow)
    ) {
      const hh = String(fixedHour).padStart(2, "0");
      const mm = String(fixedMin).padStart(2, "0");
      return t("common.cronDailyAt", { time: `${hh}:${mm}`, timezone: tzLabel });
    }

    if (
      fixedSec === 0 &&
      fixedMin !== null &&
      isEvery(hour) &&
      isEvery(dom) &&
      isEvery(month) &&
      isEvery(dow)
    ) {
      return t("common.cronEveryHourAtMinute", { minute: fixedMin });
    }

    const interval = CronExpressionParser.parse(cronExpression, {
      currentDate: new Date(),
      tz,
    });
    const next = interval.next();
    const nextDate = new Date(next.getTime());
    const nextStr = nextDate.toLocaleString("en-GB", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    return t("common.cronNextCheckAt", { time: nextStr, timezone: tzLabel });
  } catch {
    return t("common.invalidCronExpression");
  }
};
