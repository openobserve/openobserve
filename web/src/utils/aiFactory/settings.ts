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

import type {
  AiFactorySettings,
  AiFactorySettingsResponse,
  RateCard,
  SettingsSla,
  SettingsTenant,
  TenantRule,
} from "@/services/ai_factory";

/** "a, b ,,c" → ["a", "b", "c"]. */
export const parseList = (text: string): string[] =>
  text
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);

export const formatList = (values: string[] | null | undefined): string =>
  (values ?? []).join(", ");

/** An empty or non-numeric input is `null`, never 0. */
export const numberOrNull = (value: string | number | null | undefined): number | null => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

export const blankTenant = (): SettingsTenant => ({
  id: "",
  display_name: "",
  reservation: "reserved",
  rules: [],
});

export const blankRule = (): TenantRule => ({ kind: "slurm_account", values: [] });

export const blankRateCard = (): RateCard => ({
  gpu_model: "",
  reservation: "reserved",
  price_per_gpu_hour: null,
});

export const blankSla = (tenantId = ""): SettingsSla => ({
  tenant_id: tenantId,
  kind: "training_tokens_per_s",
  target: null,
  period: "month",
  credit_pct_per_point: null,
  max_credit_pct: null,
});

/** The document the server accepts: the GET response without its read-only help map. */
export const toSettingsDocument = (response: AiFactorySettingsResponse): AiFactorySettings => {
  // JSON round trip: the response can be a reactive proxy, which structuredClone rejects.
  const document: AiFactorySettingsResponse = JSON.parse(JSON.stringify(response));
  delete document.threshold_help;
  return document;
};

/** The message of a rejected PUT, which names the offending field. */
export const settingsErrorMessage = (error: unknown): string => {
  const data = (error as { response?: { data?: { message?: unknown } } })?.response?.data;
  if (typeof data?.message === "string" && data.message) return data.message;
  const message = (error as { message?: unknown })?.message;
  return typeof message === "string" ? message : "";
};
