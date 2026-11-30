import type { DateTime } from "luxon";
import type { TranslateFn } from "@/types/i18n";

export function incidentZoneLabel(time: DateTime, t: TranslateFn): string | null {
  return time.zoneName === "Asia/Kolkata" || time.zoneName === "Asia/Calcutta"
    ? t("alerts.incidents.v2.indiaStandardTime")
    : time.offsetNameShort;
}
