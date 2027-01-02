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

import type { RcaRunItem } from "@/services/incidents";
import { raw, type I18nText, type TranslateFn } from "@/types/i18n";
import { formatTimestampInTimezone } from "@/utils/date";
import { timezoneAbbr } from "@/utils/formatters";

/** "Oct 9, 08:53 UTC" */
export const rcaRunTime = (us: number, zone: string): string =>
  `${formatTimestampInTimezone(us, "MMM D, HH:mm", zone)} ${timezoneAbbr(zone, new Date(us / 1000))}`;

/** "Run 2 · <time>". Only the server's own number counts; a run without one goes by its time. */
export function rcaRunLabel(
  t: TranslateFn,
  run: Pick<RcaRunItem, "run_number">,
  time: string,
  live = false,
): I18nText {
  const number = run.run_number;
  if (live) {
    return number
      ? t("alerts.incidents.rcaRun.runLive", { number })
      : t("alerts.incidents.v8.analysis.runLiveAt", { time });
  }
  return number ? t("alerts.incidents.rcaLight.runAt", { number, time }) : raw(time);
}
