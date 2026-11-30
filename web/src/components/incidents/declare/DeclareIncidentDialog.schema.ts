import { z } from "zod";
import type { useI18nTyped } from "@/types/i18n";

export function declareIncidentSchema(t: ReturnType<typeof useI18nTyped>["t"]) {
  return z.object({
    title: z.string().trim().min(1, t("alerts.incidents.declare.titleRequired")).max(256),
    service: z.string(),
    note: z
      .string()
      .max(1000)
      .regex(/^[^\r\n]*$/, t("alerts.incidents.declare.oneLine")),
  });
}
