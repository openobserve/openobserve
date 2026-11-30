import { isAxiosError } from "axios";
import { DateTime } from "luxon";
import type { IncidentCapture } from "@/utils/incidents/declare/capture";
import { raw, type useI18nTyped } from "@/types/i18n";

type Translate = ReturnType<typeof useI18nTyped>["t"];

export function captureOptions(captures: IncidentCapture[], t: Translate) {
  return captures.map(({ source }, index) => ({
    value: index,
    label: t("alerts.incidents.declare.queryChoice", {
      index: index + 1,
      stream: source.target.streams.join(", ") || source.title,
    }),
  }));
}

export function incidentTime(us: number, timezone: string): DateTime {
  return DateTime.fromMillis(us / 1000, { zone: timezone });
}

export function declareAccessError(error: unknown, t: Translate) {
  if (!isAxiosError<{ message?: string }>(error)) return undefined;
  const message = error.response?.data?.message;
  if (error.response?.status === 403) {
    return message ? raw(message) : t("alerts.incidents.declare.readDenied");
  }
  if (error.response?.status === 409 && message === "Incidents v2 is off on this deployment") {
    return raw(message);
  }
  return undefined;
}

export function incidentWriteError(error: unknown, t: Translate) {
  const response = isAxiosError<{ message?: string }>(error) ? error.response : undefined;
  if (response?.status === 403) return t("alerts.incidents.declare.readDenied");
  if (response?.status === 409 && response.data?.message === "Attachment limit reached") {
    return t("alerts.incidents.declare.attachmentLimit");
  }
  return response?.data?.message
    ? raw(response.data.message)
    : t("alerts.incidents.declare.writeFailed");
}
