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

export const INCIDENT_SEVERITIES = ["P1", "P2", "P3", "P4"] as const;

const isHttpUrl = (value: string) => {
  try {
    return ["http:", "https:"].includes(new URL(value).protocol);
  } catch {
    return false;
  }
};

export const makeNewIncidentSchema = (
  t: (_key: string, _params?: Record<string, unknown>) => string,
) =>
  z.object({
    title: z.string().trim().min(1, t("alerts.incidents.new.titleRequired")),
    severity: z.enum(INCIDENT_SEVERITIES),
    service: z.string().trim().min(1, t("alerts.incidents.new.serviceRequired")),
    where_key: z.string().trim().min(1, t("alerts.incidents.new.placeRequired")),
    summary: z.string(),
    link: z
      .string()
      .trim()
      .refine((value) => value === "" || isHttpUrl(value), t("alerts.incidents.new.linkInvalid")),
  });

export type NewIncidentForm = z.infer<ReturnType<typeof makeNewIncidentSchema>>;

export const newIncidentDefaults = (): NewIncidentForm => ({
  title: "",
  severity: "P2",
  service: "",
  where_key: "default",
  summary: "",
  link: "",
});
