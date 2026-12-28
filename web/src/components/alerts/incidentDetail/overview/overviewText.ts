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

import { raw, type I18nText } from "@/types/i18n";
import { timezoneAbbr } from "@/utils/formatters";
import { incidentTime } from "@/utils/incidents/incidentUnfold";

/** A zone's short name at a moment, since summer time changes it: "UTC", "EST". */
export const zoneName = (zone: string, us: number): I18nText =>
  raw(timezoneAbbr(zone, new Date(us / 1000)));

/** "2025-12-09 16:03 UTC" */
export const zonedTime = (zone: string, us: number): I18nText =>
  raw(`${incidentTime(zone, us)} ${zoneName(zone, us)}`);

/** "2025-12-09" */
export const dayOf = (zone: string, us: number): I18nText =>
  raw(incidentTime(zone, us).slice(0, 10));
