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

import { raw, type I18nKey, type I18nText, type TranslateFn } from "@/types/i18n";
import { formatCount } from "@/utils/formatters";

/** A limit the org is over while its contract's overage buffer bills it, as `/config` sends it. */
export interface ContractBufferOverage {
  meter: string;
  unit: string;
  /** USD per `divide_by` units of `unit` */
  unit_amount: string;
  divide_by: number;
  until: number;
}

const METER_KEYS: Record<string, I18nKey> = {
  ingestion: "featureLock.meters.ingestion",
  query: "featureLock.meters.query",
  pipeline: "featureLock.meters.pipeline",
  remote_pipeline: "featureLock.meters.remotePipeline",
  data_retention: "featureLock.meters.dataRetention",
  ai_credits: "featureLock.meters.aiCredits",
  synthetics_browser_steps: "featureLock.meters.syntheticsBrowserSteps",
  synthetics_protocol_steps: "featureLock.meters.syntheticsProtocolSteps",
};

/** A contract meter as people name it; a meter this build doesn't know shows its key. */
export function meterLabel(meter: string, t: TranslateFn): I18nText {
  const key = METER_KEYS[meter];
  return key ? t(key) : raw(meter);
}

/** Every meter of a block, named and joined. */
export function meterLabels(meters: readonly string[], t: TranslateFn): I18nText {
  return raw(meters.map((meter) => meterLabel(meter, t)).join(", "));
}

// Sizes are stored in MB, so a price per 1024 MB is a price per GB.
const SIZE_SCALES: Record<number, "mb" | "gb" | "tb"> = { 1: "mb", 1024: "gb", 1_048_576: "tb" };

/** What one price unit buys: "GB", "GB-hour", "credit", "10 steps". */
export function priceUnit(unit: string, divideBy: number, t: TranslateFn): I18nText {
  const scale = SIZE_SCALES[divideBy];
  if (unit === "mb") {
    return scale
      ? t(`featureLock.priceUnits.${scale}` as I18nKey)
      : t("featureLock.priceUnits.mbCount", { count: divideBy });
  }
  if (unit === "mb_hours") {
    return scale
      ? t(`featureLock.priceUnits.${scale}Hour` as I18nKey)
      : t("featureLock.priceUnits.mbHoursCount", { count: divideBy });
  }
  if (unit === "credits") return t("featureLock.priceUnits.credits", { count: divideBy }, divideBy);
  if (unit === "steps") return t("featureLock.priceUnits.steps", { count: divideBy }, divideBy);
  return raw(`${divideBy} ${unit}`);
}

const QUANTITY_KEYS: Record<string, I18nKey> = {
  mb: "featureLock.quantities.mb",
  mb_hours: "featureLock.quantities.mbHours",
  credits: "featureLock.quantities.credits",
  steps: "featureLock.quantities.steps",
};

/** An amount of a meter's unit: "512,000 MB", "1 credit". */
export function quantity(unit: string, count: number, t: TranslateFn): I18nText {
  const key = QUANTITY_KEYS[unit];
  const n = formatCount(count);
  return key ? t(key, { count: n }, count) : raw(`${n} ${unit}`);
}

/** "$0.50 per GB" */
export function overagePrice(overage: ContractBufferOverage, t: TranslateFn): I18nText {
  return t("featureLock.bufferPrice", {
    amount: raw(overage.unit_amount),
    unit: priceUnit(overage.unit, overage.divide_by, t),
  });
}
