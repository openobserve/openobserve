import { z } from "zod";
import type { StatusPagePreview } from "@/ts/interfaces/incidentFieldsSurface";
import type { TranslateFn } from "@/types/i18n";

export const statusPageImpacts = ["degraded", "partial_outage", "major_outage"] as const;

export const statusPagePublishSchema = (t: TranslateFn) =>
  z.object({
    component_ids: z.array(z.string()),
    impact: z.enum(["none", ...statusPageImpacts]),
    title: z.string().trim().min(1, t("alerts.incidents.statusPage.titleRequired")),
    body: z.string().trim().min(1, t("alerts.incidents.statusPage.messageRequired")),
  });

export const statusPageMessageSchema = (t: TranslateFn, mode: "updates" | "resolve") =>
  z.object({
    text: z
      .string()
      .trim()
      .min(
        1,
        t(
          mode === "resolve"
            ? "alerts.incidents.statusPage.reasonRequired"
            : "alerts.incidents.statusPage.messageRequired",
        ),
      ),
  });

export type StatusPagePublishValues = z.infer<ReturnType<typeof statusPagePublishSchema>>;
export type StatusPageMessageValues = z.infer<ReturnType<typeof statusPageMessageSchema>>;

export const statusPagePublishDefaults = (preview: StatusPagePreview): StatusPagePublishValues => ({
  component_ids: (preview.components ?? []).map(({ id }) => id),
  impact: preview.impact ?? "none",
  title: preview.title ?? "",
  body: preview.body ?? "",
});

export const statusPageMessageDefaults: StatusPageMessageValues = { text: "" };
